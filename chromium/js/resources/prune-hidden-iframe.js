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

import { registerScriptlet } from './base.js';
import { safeSelf } from './safe-self.js';

/**
 * @scriptlet prune-hidden-iframe
 *
 * @description
 * Neutralize hidden, zero-size, duplicate, or backgrounded `<iframe>` elements
 * whose `src` matches a pattern while keeping genuinely visible frames intact.
 *
 * @param srcPattern
 * Required. A substring or `/regex/flags` matched against the iframe's URL.
 *
 * @param [varargs...]
 * Optional key-value pairs:
 * - `grace`: milliseconds a matching iframe must remain hidden before pruning
 *   (default `400`). Allows modals that are inserted hidden and shown shortly
 *   afterwards to stay untouched.
 * - `action`: `'blank'` (default, sets `src` to `'about:blank'` and clears
 *   `srcdoc` to tear down the subframe without breaking cached DOM references)
 *   or `'remove'` (removes the iframe, or `closest(container)` if provided).
 *   When pruning a visible `duplicate` under `action: 'blank'`, the iframe
 *   (or its `closest(container)`) is also hidden with `display: none`.
 * - `container`: CSS selector of an ancestor element to remove (under
 *   `action: 'remove'`) or hide on duplicate pruning (under `action: 'blank'`).
 * - `selector`: CSS selector narrowing candidate iframe elements (default
 *   `'iframe'`).
 * - `minSize`: minimum width and height in CSS pixels for an iframe to count
 *   as visible (default `4`).
 * - `dedupe`: `'1'` to prune older duplicate matching iframes whenever more
 *   than one visible matching iframe exists at the same time.
 * - `background`: `'1'` to also treat matching iframes as hidden while
 *   `document.hidden` is `true`.
 *
 * @usage
 * example.com##+js(prune-hidden-iframe, /challenge\/iframe/i, grace, 400, action, blank, dedupe, 1)
 *
 * */

export function pruneHiddenIframe(
    srcPattern = '',
    ...varargs
) {
    if ( typeof srcPattern !== 'string' || srcPattern === '' ) { return; }
    const safe = safeSelf();
    const logPrefix = safe.makeLogPrefix('prune-hidden-iframe', srcPattern, ...varargs);
    let urlDetails;
    try {
        urlDetails = safe.initPattern(srcPattern, { canNegate: true });
    } catch {
        return;
    }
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
    const parseNumber = (value, fallback) => {
        if ( value === undefined ) { return fallback; }
        const n = typeof value === 'number' ? value : parseFloat(value);
        return Number.isFinite(n) && n >= 0 ? n : fallback;
    };
    const graceMs = parseNumber(extraArgs.grace, 400);
    const action = extraArgs.action === 'remove' ? 'remove' : 'blank';
    const containerSelector = typeof extraArgs.container === 'string'
        ? extraArgs.container
        : '';
    const selector = typeof extraArgs.selector === 'string' && extraArgs.selector !== ''
        ? extraArgs.selector
        : 'iframe';
    const minSize = parseNumber(extraArgs.minSize, 4);
    const dedupe = parseBool(extraArgs.dedupe, false);
    const pruneInBackground = parseBool(extraArgs.background, false);

    if ( selector !== 'iframe' ) {
        try {
            document.querySelector(selector);
        } catch {
            return;
        }
    }

    const liveIframes = selector === 'iframe'
        ? document.getElementsByTagName('iframe')
        : null;
    const tracked = new Set();
    const pending = new Map();
    let scanTimer;

    const getCandidateUrl = iframe => {
        const attr = iframe.getAttribute('src');
        if ( attr === null ) { return ''; }
        const trimmed = attr.trim();
        if ( trimmed === '' || trimmed === 'about:blank' ) { return ''; }
        const resolved = typeof iframe.src === 'string' ? iframe.src : '';
        return resolved && resolved !== 'about:blank' ? resolved : trimmed;
    };

    const matchesIframe = iframe => {
        if ( iframe.nodeName !== 'IFRAME' ) { return false; }
        const candidate = getCandidateUrl(iframe);
        if ( candidate === '' ) { return false; }
        if ( urlDetails.re ) {
            urlDetails.re.lastIndex = 0;
        }
        return safe.testPattern(urlDetails, candidate);
    };

    const isVisible = iframe => {
        if ( iframe.isConnected === false ) { return false; }
        if ( pruneInBackground && document.hidden ) { return false; }
        for ( let el = iframe; el && el.nodeType === 1; ) {
            if ( el.hidden ) { return false; }
            const style = self.getComputedStyle(el);
            if ( style ) {
                if ( style.display === 'none' ) { return false; }
                if ( style.visibility === 'hidden' || style.visibility === 'collapse' ) {
                    return false;
                }
                if ( parseFloat(style.opacity) === 0 ) { return false; }
            }
            if ( el.parentElement ) {
                el = el.parentElement;
            } else {
                const root = el.getRootNode && el.getRootNode();
                el = root && root.host ? root.host : null;
            }
        }
        const rect = iframe.getBoundingClientRect();
        return rect.width >= minSize && rect.height >= minSize;
    };

    const cancelPending = iframe => {
        const timer = pending.get(iframe);
        if ( timer === undefined ) { return; }
        self.clearTimeout(timer);
        pending.delete(iframe);
    };

    const resolveTarget = iframe => {
        if ( containerSelector !== '' ) {
            try {
                const ancestor = iframe.closest(containerSelector);
                if ( ancestor ) { return ancestor; }
            } catch {
            }
        }
        return iframe;
    };

    const pruneNow = (iframe, reason) => {
        cancelPending(iframe);
        tracked.delete(iframe);
        if ( iframe.isConnected === false || matchesIframe(iframe) === false ) {
            return;
        }
        const url = getCandidateUrl(iframe);
        if ( action === 'remove' ) {
            resolveTarget(iframe).remove();
            safe.uboLog(logPrefix, `Removed (${reason}): ${url}`);
            return;
        }
        if ( iframe.hasAttribute('srcdoc') ) {
            iframe.removeAttribute('srcdoc');
        }
        iframe.src = 'about:blank';
        if ( reason === 'duplicate' ) {
            const target = resolveTarget(iframe);
            if ( target && target.style ) {
                target.style.display = 'none';
            }
        }
        safe.uboLog(logPrefix, `Blanked (${reason}): ${url}`);
    };

    const getCandidates = ( ) => {
        if ( liveIframes !== null ) { return liveIframes; }
        try {
            return document.querySelectorAll(selector);
        } catch {
            return [];
        }
    };

    const shouldPrune = (iframe, keepVisible) => {
        if ( isVisible(iframe) === false ) {
            return pruneInBackground && document.hidden ? 'background' : 'hidden';
        }
        if ( dedupe && keepVisible !== null && iframe !== keepVisible ) {
            return 'duplicate';
        }
        return '';
    };

    const scan = ( ) => {
        scanTimer = undefined;
        const matched = [];
        const candidates = getCandidates();
        for ( let i = 0; i < candidates.length; i++ ) {
            const iframe = candidates[i];
            if ( matchesIframe(iframe) ) {
                matched.push(iframe);
            }
        }
        const matchedSet = new Set(matched);
        for ( const iframe of safe.Array_from(tracked) ) {
            if ( iframe.isConnected === false || matchedSet.has(iframe) === false ) {
                cancelPending(iframe);
                tracked.delete(iframe);
            }
        }
        if ( matched.length === 0 ) { return; }

        let keepVisible = null;
        if ( dedupe ) {
            for ( let i = matched.length - 1; i >= 0; i-- ) {
                if ( isVisible(matched[i]) ) {
                    keepVisible = matched[i];
                    break;
                }
            }
        }

        for ( const iframe of matched ) {
            tracked.add(iframe);
            const reason = shouldPrune(iframe, keepVisible);
            if ( reason === '' ) {
                cancelPending(iframe);
                continue;
            }
            if ( graceMs === 0 ) {
                pruneNow(iframe, reason);
                continue;
            }
            if ( pending.has(iframe) ) { continue; }
            const timer = self.setTimeout(( ) => {
                pending.delete(iframe);
                if ( iframe.isConnected === false || matchesIframe(iframe) === false ) {
                    tracked.delete(iframe);
                    return;
                }
                let latestKeep = null;
                if ( dedupe ) {
                    const current = getCandidates();
                    for ( let i = current.length - 1; i >= 0; i-- ) {
                        const cand = current[i];
                        if ( matchesIframe(cand) && isVisible(cand) ) {
                            latestKeep = cand;
                            break;
                        }
                    }
                }
                const currentReason = shouldPrune(iframe, latestKeep);
                if ( currentReason !== '' ) {
                    pruneNow(iframe, currentReason);
                }
            }, graceMs);
            pending.set(iframe, timer);
        }
    };

    const scheduleScan = ( ) => {
        if ( scanTimer !== undefined ) { return; }
        scanTimer = self.setTimeout(scan, 50);
    };

    const observer = new MutationObserver(mutations => {
        if ( liveIframes !== null && liveIframes.length === 0 && tracked.size === 0 ) {
            return;
        }
        let relevant = false;
        for ( let i = 0; i < mutations.length; i++ ) {
            const m = mutations[i];
            if ( m.type === 'childList' ) {
                if ( m.addedNodes.length !== 0 ) {
                    for ( let j = 0; j < m.addedNodes.length; j++ ) {
                        if ( m.addedNodes[j].nodeType === 1 ) {
                            relevant = true;
                            break;
                        }
                    }
                } else if ( tracked.size !== 0 && m.removedNodes.length !== 0 ) {
                    relevant = true;
                }
            } else if ( m.type === 'attributes' ) {
                if ( m.attributeName === 'src' || m.attributeName === 'srcdoc' ) {
                    if ( m.target.nodeName === 'IFRAME' ) {
                        relevant = true;
                    }
                } else if ( tracked.size !== 0 ) {
                    relevant = true;
                }
            }
            if ( relevant ) { break; }
        }
        if ( relevant ) {
            scheduleScan();
        }
    });

    observer.observe(document, {
        attributes: true,
        attributeFilter: [ 'src', 'srcdoc', 'style', 'class', 'hidden', 'width', 'height' ],
        childList: true,
        subtree: true,
    });

    if ( pruneInBackground ) {
        safe.addEventListener.call(document, 'visibilitychange', scheduleScan, {
            capture: true,
            passive: true,
        });
    }

    scan();
}
registerScriptlet(pruneHiddenIframe, {
    name: 'prune-hidden-iframe.js',
    dependencies: [
        safeSelf,
    ],
    world: 'ISOLATED',
});
