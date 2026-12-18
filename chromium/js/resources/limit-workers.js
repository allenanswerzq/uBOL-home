/*******************************************************************************

    uBlock Origin - a comprehensive, efficient content blocker
    Copyright (C) 2026-present Raymond Hill

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with this program.  If not, see {http://www.gnu.org/licenses/}.

    Home: https://github.com/gorhill/uBlock

*/

import { proxyToStringFn } from './proxy-apply.js';
import { registerScriptlet } from './base.js';
import { safeSelf } from './safe-self.js';

/**
 * @scriptlet limit-workers
 *
 * @description
 * Bound the number of concurrent dedicated Web `Worker` instances on matching
 * frames, optionally clamping `navigator.hardwareConcurrency` and terminating
 * active workers when the document becomes hidden or unloads.
 *
 * @param [maxWorkers]
 * Optional. Non-negative integer maximum concurrent `Worker` instances
 * (default `1`). `0` prevents real workers from being spawned.
 *
 * @param [urlPattern]
 * Optional. Substring or `/regex/flags` matched against `location.href`.
 * When provided and `location.href` does not match, the scriptlet exits
 * without modifying any globals or prototypes.
 *
 * @param [varargs...]
 * Optional key-value pairs:
 * - `maxLifetime`: positive integer milliseconds before each spawned worker is
 *   automatically terminated (default `0`, unlimited).
 * - `maxTotal`: positive integer total real workers allowed over the lifetime
 *   of the frame (default `0`, unlimited). Subsequent spawns follow `overflow`
 *   (falling back to `'drop'` for `'replace'`).
 * - `clampConcurrency`: `'1'` (default) clamps `navigator.hardwareConcurrency`
 *   to `Math.max(1, maxWorkers)`; `'0'` leaves it untouched.
 * - `terminateOnHidden`: `'1'` (default) terminates active workers when
 *   `document.hidden` becomes `true` (and avoids spawning new real workers
 *   while hidden); `'0'` keeps workers running while hidden. Active workers
 *   are always terminated on `pagehide`.
 * - `overflow`: action when the active worker limit is reached:
 *   - `'drop'` (default): return an inert `EventTarget`-based worker stub.
 *   - `'replace'`: terminate the oldest active worker and spawn the new one
 *     (falls back to `'drop'` when `maxWorkers` is `0` or document is hidden).
 *   - `'throw'`: throw a `DOMException` (`QuotaExceededError`).
 *
 * @usage
 * example.com##+js(limit-workers, 1, /challenge\/pow/i, terminateOnHidden, 1, maxLifetime, 3000)
 *
 * */

export function limitWorkers(
    maxWorkersArg = '1',
    urlPattern = '',
    ...varargs
) {
    if ( typeof self.Worker !== 'function' ) { return; }
    const safe = safeSelf();
    const logPrefix = safe.makeLogPrefix('limit-workers', maxWorkersArg, urlPattern, ...varargs);

    if ( typeof urlPattern === 'string' && urlPattern !== '' ) {
        let urlDetails;
        try {
            urlDetails = safe.initPattern(urlPattern, { canNegate: true });
        } catch {
            return;
        }
        const href = self.location ? self.location.href : '';
        if ( urlDetails.re ) {
            urlDetails.re.lastIndex = 0;
        }
        if ( safe.testPattern(urlDetails, href) === false ) {
            return;
        }
    }

    const parsedMax = parseInt(maxWorkersArg, 10);
    const maxWorkers = Number.isFinite(parsedMax) && parsedMax >= 0
        ? parsedMax
        : 1;

    const extraArgs = safe.parseVarargs(varargs);
    const parseBool = (value, fallback) => {
        if ( value === undefined ) { return fallback; }
        if ( value === true || value === 1 || value === '1' || value === 'true' ) {
            return true;
        }
        if ( value === false || value === 0 || value === '0' || value === 'false' ) {
            return false;
        }
        return fallback;
    };
    const parseNonNegInt = (value, fallback) => {
        if ( value === undefined ) { return fallback; }
        const n = typeof value === 'number' ? value : parseInt(value, 10);
        return Number.isFinite(n) && n >= 0 ? safe.Math_floor(n) : fallback;
    };
    const clampConcurrency = parseBool(extraArgs.clampConcurrency, true);
    const terminateOnHidden = parseBool(extraArgs.terminateOnHidden, true);
    const maxLifetime = parseNonNegInt(extraArgs.maxLifetime, 0);
    const maxTotal = parseNonNegInt(extraArgs.maxTotal, 0);
    const overflow = extraArgs.overflow === 'replace' || extraArgs.overflow === 'throw'
        ? extraArgs.overflow
        : 'drop';

    if ( clampConcurrency ) {
        const cap = safe.Math_max(1, maxWorkers);
        const targetObj = self.Navigator && self.Navigator.prototype &&
            safe.Object_getOwnPropertyDescriptor(self.Navigator.prototype, 'hardwareConcurrency')
            ? self.Navigator.prototype
            : self.navigator;
        if ( targetObj ) {
            const desc = safe.Object_getOwnPropertyDescriptor(targetObj, 'hardwareConcurrency');
            if ( desc && desc.configurable ) {
                if ( typeof desc.get === 'function' ) {
                    const nativeGet = desc.get;
                    const proxiedGet = new Proxy(nativeGet, {
                        apply(target, thisArg, args) {
                            const value = Reflect.apply(target, thisArg, args);
                            return typeof value === 'number' && Number.isFinite(value)
                                ? safe.Math_min(value, cap)
                                : cap;
                        },
                    });
                    proxyToStringFn(proxiedGet, nativeGet);
                    safe.Object_defineProperty(targetObj, 'hardwareConcurrency', {
                        configurable: true,
                        enumerable: desc.enumerable,
                        get: proxiedGet,
                        set: desc.set,
                    });
                } else if ( typeof desc.value === 'number' ) {
                    safe.Object_defineProperty(targetObj, 'hardwareConcurrency', {
                        configurable: true,
                        enumerable: desc.enumerable,
                        writable: desc.writable,
                        value: safe.Math_min(desc.value, cap),
                    });
                }
            }
        }
    }

    const NativeWorker = self.Worker;
    const NativeEventTarget = self.EventTarget;
    const NativeWeakRef = typeof self.WeakRef === 'function' ? self.WeakRef : null;
    const inertWorkers = typeof self.WeakSet === 'function' ? new self.WeakSet() : null;
    const nativePostMessage = NativeWorker.prototype.postMessage;
    const nativeTerminate = NativeWorker.prototype.terminate;
    const active = new Map();
    let spawnedTotal = 0;

    const clearEntryTimer = entry => {
        if ( entry && entry.timer !== undefined ) {
            self.clearTimeout(entry.timer);
            entry.timer = undefined;
        }
    };

    const pruneDead = ( ) => {
        if ( NativeWeakRef === null ) { return; }
        for ( const [ id, entry ] of safe.Array_from(active.entries()) ) {
            if ( entry.ref.deref() === undefined ) {
                clearEntryTimer(entry);
                active.delete(id);
            }
        }
    };

    const untrackWorker = worker => {
        for ( const [ id, entry ] of safe.Array_from(active.entries()) ) {
            const target = NativeWeakRef ? entry.ref.deref() : entry.ref;
            if ( target === undefined || target === worker ) {
                clearEntryTimer(entry);
                active.delete(id);
            }
        }
    };

    const terminateAll = reason => {
        if ( active.size === 0 ) { return; }
        let count = 0;
        for ( const [ id, entry ] of safe.Array_from(active.entries()) ) {
            clearEntryTimer(entry);
            active.delete(id);
            const worker = NativeWeakRef ? entry.ref.deref() : entry.ref;
            if ( worker === undefined ) { continue; }
            try {
                Reflect.apply(nativeTerminate, worker, []);
                count += 1;
            } catch {
            }
        }
        if ( count !== 0 ) {
            safe.uboLog(logPrefix, `Terminated ${count} worker(s) (${reason})`);
        }
    };

    const createLimitError = ( ) => typeof self.DOMException === 'function'
        ? new self.DOMException('Worker limit exceeded', 'QuotaExceededError')
        : new safe.Error('Worker limit exceeded');

    const createInertWorker = ( ) => {
        const stub = typeof NativeEventTarget === 'function'
            ? new NativeEventTarget()
            : {
                addEventListener() {},
                removeEventListener() {},
                dispatchEvent() { return false; },
            };
        stub.onmessage = null;
        stub.onmessageerror = null;
        stub.onerror = null;
        stub.postMessage = function postMessage() {};
        stub.terminate = function terminate() {};
        if ( inertWorkers !== null ) {
            inertWorkers.add(stub);
        }
        return stub;
    };

    if ( typeof nativePostMessage === 'function' && inertWorkers !== null ) {
        const proxiedPostMessage = new Proxy(nativePostMessage, {
            apply(target, thisArg, args) {
                if ( inertWorkers.has(thisArg) ) { return; }
                return Reflect.apply(target, thisArg, args);
            },
        });
        proxyToStringFn(proxiedPostMessage, nativePostMessage);
        NativeWorker.prototype.postMessage = proxiedPostMessage;
    }

    if ( typeof nativeTerminate === 'function' ) {
        const proxiedTerminate = new Proxy(nativeTerminate, {
            apply(target, thisArg, args) {
                if ( inertWorkers !== null && inertWorkers.has(thisArg) ) { return; }
                untrackWorker(thisArg);
                return Reflect.apply(target, thisArg, args);
            },
        });
        proxyToStringFn(proxiedTerminate, nativeTerminate);
        NativeWorker.prototype.terminate = proxiedTerminate;
    }

    let nextId = 0;
    const proxiedWorker = new Proxy(NativeWorker, {
        construct(target, args, newTarget) {
            pruneDead();
            const hiddenBlocked = terminateOnHidden &&
                typeof document !== 'undefined' &&
                document.hidden === true;
            const totalBlocked = maxTotal > 0 && spawnedTotal >= maxTotal;

            if ( hiddenBlocked || maxWorkers === 0 || totalBlocked ) {
                safe.uboLog(logPrefix, hiddenBlocked
                    ? 'Dropped worker while document is hidden'
                    : maxWorkers === 0
                        ? 'Dropped worker (maxWorkers=0)'
                        : `Dropped worker (maxTotal ${maxTotal} reached)`
                );
                if ( overflow === 'throw' ) {
                    throw createLimitError();
                }
                return createInertWorker();
            }

            if ( active.size >= maxWorkers ) {
                if ( overflow === 'replace' ) {
                    const oldest = active.entries().next();
                    if ( oldest.done === false ) {
                        const [ oldId, oldEntry ] = oldest.value;
                        clearEntryTimer(oldEntry);
                        active.delete(oldId);
                        const oldWorker = NativeWeakRef ? oldEntry.ref.deref() : oldEntry.ref;
                        if ( oldWorker ) {
                            try {
                                Reflect.apply(nativeTerminate, oldWorker, []);
                            } catch {
                            }
                        }
                        safe.uboLog(logPrefix, 'Replaced oldest worker');
                    }
                } else {
                    safe.uboLog(logPrefix, `Dropped worker (limit ${maxWorkers})`);
                    if ( overflow === 'throw' ) {
                        throw createLimitError();
                    }
                    return createInertWorker();
                }
            }

            const worker = Reflect.construct(
                target,
                args,
                newTarget === proxiedWorker ? target : newTarget
            );
            const id = ++nextId;
            spawnedTotal += 1;
            const entry = {
                ref: NativeWeakRef ? new NativeWeakRef(worker) : worker,
                timer: undefined,
            };
            if ( maxLifetime > 0 ) {
                entry.timer = self.setTimeout(( ) => {
                    const current = active.get(id);
                    if ( current === undefined ) { return; }
                    active.delete(id);
                    const liveWorker = NativeWeakRef ? current.ref.deref() : current.ref;
                    if ( liveWorker === undefined ) { return; }
                    try {
                        Reflect.apply(nativeTerminate, liveWorker, []);
                        safe.uboLog(logPrefix, `Terminated worker after ${maxLifetime}ms`);
                    } catch {
                    }
                }, maxLifetime);
            }
            active.set(id, entry);
            safe.uboLog(logPrefix, `Allowed worker (${active.size}/${maxWorkers})`);
            return worker;
        },
    });
    proxyToStringFn(proxiedWorker, NativeWorker);
    self.Worker = proxiedWorker;

    if ( terminateOnHidden && typeof document !== 'undefined' ) {
        safe.addEventListener.call(document, 'visibilitychange', ( ) => {
            if ( document.hidden ) {
                terminateAll('hidden');
            }
        }, { capture: true, passive: true });
    }
    safe.addEventListener.call(self, 'pagehide', ( ) => {
        terminateAll('pagehide');
    }, { capture: true, passive: true });
}
registerScriptlet(limitWorkers, {
    name: 'limit-workers.js',
    dependencies: [
        proxyToStringFn,
        safeSelf,
    ],
    world: 'MAIN',
});
