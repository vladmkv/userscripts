// ==UserScript==
// @name         Sync Chrome Checks (throwaway)
// @namespace    sync-chrome-checks
// @version      0.3
// @updateURL    https://raw.githubusercontent.com/vladmkv/userscripts/main/tools/chrome-checks/Sync-Chrome-Checks.user.js
// @downloadURL  https://raw.githubusercontent.com/vladmkv/userscripts/main/tools/chrome-checks/Sync-Chrome-Checks.user.js
// @description  Measures Tampermonkey storage, tab list, timers, page events, and requests for the sync design (checks C1-C11). Remove after use.
// @match        *://*.buyee.jp/*
// @match        *://zenmarket.jp/*
// @match        *://neokyo.com/*
// @match        *://www.ebay.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_addValueChangeListener
// @grant        GM_getTab
// @grant        GM_saveTab
// @grant        GM_getTabs
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @noframes
// @run-at       document-idle
// ==/UserScript==

(() => {
    'use strict';
    const SERVER = 'http://127.0.0.1:8787';
    const site = location.hostname;
    const instance = Math.random().toString(36).slice(2, 8);
    let tabId = '?';
    const lines = [];

    function post(check, data = {}) {
        GM_xmlhttpRequest({
            method: 'POST', url: `${SERVER}/log`, headers: { 'Content-Type': 'application/json' }, timeout: 10000,
            data: JSON.stringify({ check, site, tabId, instance, sentAt: Date.now(), visibility: document.visibilityState, ...data })
        });
    }
    function log(text) {
        lines.push(`${new Date().toISOString().slice(11, 19)} ${text}`);
        while (lines.length > 14) lines.shift();
        if (ui) ui.out.textContent = lines.join('\n');
    }
    function stats(arr) {
        if (!arr.length) return { n: 0 };
        const s = [...arr].sort((a, b) => a - b);
        return { n: s.length, median: s[Math.floor(s.length / 2)], p95: s[Math.floor(s.length * 0.95)], max: s.at(-1) };
    }

    // ---------- panel ----------
    let ui = null;
    function buildUi() {
        const host = document.createElement('div');
        host.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;';
        const root = host.attachShadow({ mode: 'open' });
        root.innerHTML = `<style>
            div.box { width: 300px; background: #fffbe6; border: 1px solid #886; padding: 6px; font: 11px/1.3 monospace; color: #222; }
            button { font: 11px monospace; margin: 2px; padding: 2px 4px; }
            pre { margin: 4px 0 0; white-space: pre-wrap; max-height: 180px; overflow: auto; }
            details > summary { cursor: pointer; }
        </style>
        <div class="box"><details open><summary>Sync checks <span id="id"></span></summary>
            <div id="buttons"></div><pre id="out"></pre></details></div>`;
        document.body.append(host);
        ui = { root, out: root.getElementById('out'), id: root.getElementById('id'), buttons: root.getElementById('buttons') };
        const add = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; ui.buttons.append(b); };
        add('C1 write 30s', c1Write);
        add('C2 keys', c2Write);
        add('C4 arm leave', c4Toggle);
        add('C6 timers 15min', c6Start);
        add('C7 requests', c7Run);
        add('C9 storage size', c9Run);
        add('C10 writers 60s', c10Start);
        add('C11 hidden reply 12min', c11Start);
        add('Clear test keys', clearKeys);
    }

    // ---------- C3: tab identity and list ----------
    function startTabs() {
        GM_getTab(tab => {
            const reusedId = Boolean(tab.id);
            if (!tab.id) tab.id = 't' + Math.random().toString(36).slice(2, 7);
            tab.site = site; tab.started = Date.now(); tab.instance = instance;
            GM_saveTab(tab);
            tabId = tab.id;
            if (ui) ui.id.textContent = `${tabId} @${site}`;
            post('C3-start', { reusedId });
            log(`tab ${tabId} instance ${instance}`);
            reportLeftovers();
            let last = '';
            setInterval(() => GM_getTabs(tabs => {
                const list = Object.values(tabs).map(t => `${t.id}@${t.site}`).sort();
                const key = list.join(',');
                if (key !== last) { last = key; log(`tabs: ${list.length} ${list.join(' ')}`); post('C3-tabs', { tabs: list, keys: Object.keys(tabs) }); }
            }), 1000);
        });
    }

    // ---------- C5 / C8: page events and whether close-time work survives ----------
    function startEvents() {
        for (const ev of ['pagehide', 'beforeunload', 'visibilitychange', 'pageshow', 'freeze', 'resume']) {
            const target = ev === 'visibilitychange' || ev === 'freeze' || ev === 'resume' ? document : window;
            target.addEventListener(ev, e => {
                post('C5-event', { event: ev, persisted: e.persisted ?? null });
                if (ev === 'pagehide') GM_setValue(`c5_last_${tabId}`, { event: ev, t: Date.now(), site });
            });
        }
    }
    function reportLeftovers() {
        for (const k of GM_listValues().filter(k => k.startsWith('c5_last_'))) {
            post('C5-storage-on-close', { key: k, value: GM_getValue(k) });
            GM_deleteValue(k);
        }
    }

    // ---------- C1: value visibility delay between tabs ----------
    function c1Write() {
        let n = 0;
        log('C1 writing every 200 ms for 30 s');
        const timer = setInterval(() => {
            GM_setValue('c1', { n: ++n, t: Date.now(), from: tabId });
            if (n >= 150) { clearInterval(timer); post('C1-writer', { writes: n }); log('C1 done, 150 writes'); }
        }, 200);
    }
    function startC1Readers() {
        const viaListener = [], viaPoll = [];
        let lastPolled = 0, received = 0;
        GM_addValueChangeListener('c1', (key, oldValue, value, remote) => {
            if (remote && value) { viaListener.push(Date.now() - value.t); received++; }
        });
        setInterval(() => {
            const v = GM_getValue('c1');
            if (v && v.n !== lastPolled && v.from !== tabId) { lastPolled = v.n; viaPoll.push(Date.now() - v.t); }
        }, 50);
        setInterval(() => {
            if (!viaListener.length && !viaPoll.length) return;
            post('C1-reader', { listenerMs: stats(viaListener), pollMs: stats(viaPoll), listenerEvents: received });
            log(`C1 listener ${JSON.stringify(stats(viaListener))}`);
            viaListener.length = 0; viaPoll.length = 0; received = 0;
        }, 5000);
    }

    // ---------- C2: new keys visible to GM_listValues in other tabs ----------
    function c2Write() {
        let i = 0;
        log('C2 creating 20 keys');
        const timer = setInterval(() => {
            GM_setValue(`c2_${tabId}_${i}`, { t: Date.now() });
            if (++i >= 20) { clearInterval(timer); log('C2 done'); }
        }, 500);
    }
    function startC2Readers() {
        const seen = new Set(GM_listValues()), delays = [];
        setInterval(() => {
            for (const k of GM_listValues()) {
                if (seen.has(k)) continue;
                seen.add(k);
                if (k.startsWith('c2_') && !k.startsWith(`c2_${tabId}_`)) { const v = GM_getValue(k); if (v) delays.push(Date.now() - v.t); }
            }
        }, 50);
        setInterval(() => {
            if (!delays.length) return;
            post('C2-reader', { listDelayMs: stats(delays) }); log(`C2 ${JSON.stringify(stats(delays))}`); delays.length = 0;
        }, 5000);
    }

    // ---------- C4: leave prompt ----------
    let armed = null;
    function c4Toggle() {
        if (armed) { window.removeEventListener('beforeunload', armed); armed = null; log('C4 disarmed'); return; }
        armed = e => { post('C4-beforeunload', {}); e.preventDefault(); e.returnValue = ''; };
        window.addEventListener('beforeunload', armed);
        log('C4 armed: click the page once, then try close tab / window / reload / navigate');
        post('C4-armed', {});
    }

    // ---------- C6: timers while hidden ----------
    function c6Start() {
        const started = Date.now();
        let last3 = Date.now(), last60 = Date.now();
        const gaps3 = [], gaps60 = [];
        log('C6 running 15 min; switch tab or minimize now');
        post('C6-start', {});
        const t3 = setInterval(() => { const n = Date.now(); gaps3.push(n - last3); last3 = n; }, 3000);
        const t60 = setInterval(() => {
            const n = Date.now(); gaps60.push(n - last60); last60 = n;
            post('C6-tick', { gaps3Ms: stats(gaps3), lastGap60Ms: gaps60.at(-1), minutes: Math.round((n - started) / 60000) });
            gaps3.length = 0;
            if (n - started > 15 * 60000) { clearInterval(t3); clearInterval(t60); post('C6-done', { gaps60Ms: gaps60 }); log('C6 done'); }
        }, 60000);
    }

    // ---------- C7: response details through Tampermonkey ----------
    function c7Run() {
        log('C7 running (slow request takes 30 s)');
        GM_xmlhttpRequest({
            method: 'GET', url: `${SERVER}/date`, timeout: 10000,
            onload: r => {
                const date = /^date:\s*(.*)$/im.exec(r.responseHeaders)?.[1] ?? null;
                post('C7-date', { status: r.status, dateHeader: date, parsedMs: date ? Date.parse(date) : null, localMs: Date.now() });
                log(`C7 Date header: ${date}`);
            },
            onerror: () => post('C7-date', { error: true })
        });
        GM_xmlhttpRequest({
            method: 'GET', url: `${SERVER}/null`, timeout: 10000,
            onload: r => { let parsed; try { parsed = JSON.parse(r.responseText); } catch (e) { parsed = `error ${e}`; }
                post('C7-null', { text: r.responseText, parsedIsNull: parsed === null }); log(`C7 null body parsed: ${parsed === null}`); }
        });
        const t0 = Date.now();
        GM_xmlhttpRequest({
            method: 'GET', url: `${SERVER}/slow`, timeout: 30000,
            ontimeout: () => { post('C7-timeout', { afterMs: Date.now() - t0 }); log(`C7 timeout after ${Date.now() - t0} ms`); },
            onload: () => { post('C7-timeout', { error: 'loaded instead of timing out', afterMs: Date.now() - t0 }); }
        });
    }

    // ---------- C9: storage speed at real size ----------
    function c9Run() {
        const results = {};
        for (const size of [7000, 35000]) {
            const items = {};
            for (let i = 0; i < size; i++) items[`/x${1000000000 + i}`] = { s: 29459000 + i, m: i % 50 ? null : 'hide', c: i };
            const value = { cursor: size, items };
            let t = performance.now(); GM_setValue(`c9_${size}`, value); const setMs = performance.now() - t;
            t = performance.now(); const back = GM_getValue(`c9_${size}`); const getMs = performance.now() - t;
            results[size] = { jsonKB: Math.round(JSON.stringify(value).length / 1024), setMs: Math.round(setMs), getMs: Math.round(getMs), roundTripOk: Object.keys(back.items).length === size };
            GM_deleteValue(`c9_${size}`);
        }
        post('C9', results); log(`C9 ${JSON.stringify(results)}`);
    }

    function clearKeys() {
        const keys = GM_listValues().filter(k => /^(c1|c2_|c5_last_|c9_|c10_|c11_)/.test(k));
        keys.forEach(k => GM_deleteValue(k));
        log(`cleared ${keys.length} keys`);
    }

    // ---------- C10: concurrent writers ----------
    // One tab presses the button; every open tab starts at the same moment and for 60 s:
    // (1) writes its own key c10_k_<tab> with a rising counter and watches every c10_k_* key for a value going
    //     backwards, which would mean that writes to different keys overwrite each other;
    // (2) read-modify-writes the shared key c10_shared, appending its own entries (missing entries = lost updates);
    // (3) on every c10_ping (sent every 3 s by the starting tab, like the highlighter's "please send") merges 10
    //     entries into the 1 MB shared key c10_cache, like the highlighter's cache merge after a send.
    const C10_RUN_MS = 60000;
    let c10 = null;

    function c10Start() {
        const cache = {};
        for (let i = 0; i < 20000; i++) cache[`/base${i}`] = { s: 29459000 + i };
        GM_setValue('c10_cache', cache);
        GM_setValue('c10_shared', []);
        GM_listValues().filter(k => /^c10_(k_|result_)/.test(k)).forEach(k => GM_deleteValue(k));
        const run = { id: Math.random().toString(36).slice(2, 8), at: Date.now() + 2000, starter: tabId };
        GM_setValue('c10_start', run);
        c10Begin(run, true);
    }

    function c10Merge() {
        const cache = GM_getValue('c10_cache', {});
        for (let i = 0; i < 10; i++) cache[`/${tabId}_${c10.merges}_${i}`] = { s: 29459000 };
        c10.merges++;
        GM_setValue('c10_cache', cache);
    }

    function c10Begin(run, isStarter) {
        if (c10 && c10.run.id === run.id) return;
        const state = c10 = { run, isStarter, writes: 0, appends: 0, merges: 0, reverts: 0, ownReverts: 0, seen: {}, end: run.at + C10_RUN_MS };
        const ownKey = `c10_k_${tabId}`;
        log(`C10 ${run.id}: starts in ${Math.max(0, run.at - Date.now())} ms, runs 60 s`);
        const loop = (fn, min, max) => {
            const step = () => {
                if (Date.now() >= state.end) return;
                fn();
                setTimeout(step, min + Math.random() * (max - min));
            };
            setTimeout(step, Math.max(0, run.at - Date.now()));
        };
        loop(() => {
            state.writes++;
            GM_setValue(ownKey, state.writes);
            if (GM_getValue(ownKey) !== state.writes) state.ownReverts++;
        }, 5, 30);
        loop(() => {
            GM_listValues().filter(k => k.startsWith('c10_k_')).forEach(k => {
                const value = GM_getValue(k, 0);
                if (k === ownKey && value < state.writes) state.ownReverts++;
                if (value < (state.seen[k] ?? 0)) state.reverts++;
                state.seen[k] = Math.max(state.seen[k] ?? 0, value);
            });
        }, 150, 250);
        loop(() => {
            const list = GM_getValue('c10_shared', []);
            list.push(`${tabId}:${++state.appends}`);
            GM_setValue('c10_shared', list);
        }, 20, 80);
        if (isStarter) loop(() => { GM_setValue('c10_ping', `${run.id}:${Date.now()}`); c10Merge(); }, 3000, 3000);
        setTimeout(() => c10Finish(state), state.end - Date.now() + 3000);
    }

    function c10Finish(state) {
        const ownKey = `c10_k_${tabId}`;
        const result = {
            run: state.run.id, writes: state.writes, finalOwnValue: GM_getValue(ownKey), appends: state.appends,
            merges: state.merges, reverts: state.reverts, ownReverts: state.ownReverts, visibility: document.visibilityState
        };
        GM_setValue(`c10_result_${tabId}`, result);
        post('C10-tab', result);
        log(`C10 tab: ${state.writes} own writes, ${state.appends} appends, ${state.merges} merges, ${state.reverts} reverts seen, ${state.ownReverts} own reverts`);
        if (!state.isStarter) return;
        setTimeout(() => {
            const results = GM_listValues().filter(k => k.startsWith('c10_result_')).map(k => GM_getValue(k))
                .filter(r => r && r.run === state.run.id);
            const shared = GM_getValue('c10_shared', []);
            const cacheKeys = Object.keys(GM_getValue('c10_cache', {}));
            const expectedAppends = results.reduce((sum, r) => sum + r.appends, 0);
            const expectedMerged = results.reduce((sum, r) => sum + r.merges, 0) * 10;
            const merged = cacheKeys.filter(k => !k.startsWith('/base')).length;
            const summary = {
                run: state.run.id, tabs: results.length,
                differentKeys: { writes: results.reduce((sum, r) => sum + r.writes, 0), reverts: results.reduce((sum, r) => sum + r.reverts + r.ownReverts, 0) },
                sharedKey: { appends: expectedAppends, stored: shared.length, lost: expectedAppends - shared.length },
                cacheMerges: { merges: expectedMerged / 10, entries: expectedMerged, stored: merged, lost: expectedMerged - merged, baseKept: cacheKeys.length - merged }
            };
            post('C10-summary', summary);
            log(`C10 summary: ${JSON.stringify(summary)}`);
        }, 5000);
    }

    // ---------- C11: does a hidden tab answer requests, and do its heartbeats keep time? ----------
    // For the highlighter's single cache writer (D60). The starting tab stays visible and writes a request every
    // 20 s; every other tab answers it after a real request to the log server (like a pull) by writing its own
    // answer key. Every tab writes a heartbeat every 10 s, both to its own key and to its tab object, to compare
    // how fast each reaches another tab (the cache writer rank lives in the tab object). Runs 12 min, so hidden
    // tabs pass Chrome's 5-minute mark for heavy timer throttling. At the end the starter also lists tabs that
    // GM_getTabs still shows but that stopped answering (frozen or discarded).
    const C11_RUN_MS = 12 * 60000, C11_ASK_MS = 20000, C11_BEAT_MS = 10000, C11_LONG_HIDDEN_MS = 5 * 60000;
    let c11 = null;
    let hiddenSince = document.visibilityState === 'hidden' ? Date.now() : null;
    document.addEventListener('visibilitychange', () => {
        hiddenSince = document.visibilityState === 'hidden' ? (hiddenSince ?? Date.now()) : null;
    });
    const hiddenMs = () => (hiddenSince === null ? 0 : Date.now() - hiddenSince);

    function c11Start() {
        GM_listValues().filter(k => k.startsWith('c11_')).forEach(k => GM_deleteValue(k));
        const run = { id: Math.random().toString(36).slice(2, 8), at: Date.now() + 2000, starter: tabId };
        GM_setValue('c11_start', run);
        c11Begin(run, true);
    }

    function c11Begin(run, isStarter) {
        if (c11 && c11.run.id === run.id) return;
        const state = c11 = { run, isStarter, end: run.at + C11_RUN_MS, asked: 0, tabs: {} };
        log(`C11 ${run.id}: runs 12 min${isStarter ? '; keep this tab visible, leave the others hidden' : ''}`);
        setTimeout(() => {
            const beat = setInterval(() => {
                if (Date.now() >= state.end) { clearInterval(beat); return; }
                const t = Date.now();
                GM_setValue(`c11_hb_${tabId}`, { run: run.id, t, hiddenMs: hiddenMs() });
                GM_getTab(tab => { tab.c11Beat = { run: run.id, t }; GM_saveTab(tab); });
            }, C11_BEAT_MS);
            if (!isStarter) return;
            const ask = setInterval(() => {
                if (Date.now() >= state.end) { clearInterval(ask); return; }
                GM_setValue('c11_req', { run: run.id, n: ++state.asked, t: Date.now() });
            }, C11_ASK_MS);
            const watch = setInterval(() => {
                c11Watch(state);
                if (Date.now() >= state.end + 15000) { clearInterval(watch); c11Finish(state); }
            }, 500);
        }, Math.max(0, run.at - Date.now()));
    }

    function c11Tab(state, tab) {
        return state.tabs[tab] ??= { answers: 0, lastN: 0, receive: [], receiveLongHidden: [], total: [], net: {}, maxHiddenMs: 0, lastBeat: 0, gaps: [], gapsLongHidden: [], keyDelay: [], lastObjBeat: 0, objDelay: [] };
    }

    function c11Watch(state) {
        GM_getTabs(tabs => Object.values(tabs).forEach(tab => {
            if (!tab.id || tab.c11Beat?.run !== state.run.id) return;
            const t = c11Tab(state, tab.id);
            if (tab.c11Beat.t === t.lastObjBeat) return;
            t.lastObjBeat = tab.c11Beat.t;
            t.objDelay.push(Date.now() - tab.c11Beat.t);
        }));
        for (const key of GM_listValues()) {
            const value = GM_getValue(key);
            if (!value || value.run !== state.run.id) continue;
            if (key.startsWith('c11_ans_')) {
                const t = c11Tab(state, key.slice('c11_ans_'.length));
                if (value.n === t.lastN) continue;
                t.lastN = value.n; t.answers++;
                t.receive.push(value.gotAt - value.askedAt);
                if (value.hiddenMs >= C11_LONG_HIDDEN_MS) t.receiveLongHidden.push(value.gotAt - value.askedAt);
                t.total.push(value.doneAt - value.askedAt);
                t.net[value.net] = (t.net[value.net] ?? 0) + 1;
                t.maxHiddenMs = Math.max(t.maxHiddenMs, value.hiddenMs);
            } else if (key.startsWith('c11_hb_')) {
                const t = c11Tab(state, key.slice('c11_hb_'.length));
                if (value.t === t.lastBeat) continue;
                t.keyDelay.push(Date.now() - value.t);
                if (t.lastBeat) {
                    t.gaps.push(value.t - t.lastBeat);
                    if (value.hiddenMs >= C11_LONG_HIDDEN_MS) t.gapsLongHidden.push(value.t - t.lastBeat);
                }
                t.lastBeat = value.t;
                t.maxHiddenMs = Math.max(t.maxHiddenMs, value.hiddenMs);
            }
        }
    }

    function c11Finish(state) {
        GM_getTabs(tabs => {
            const listed = Object.values(tabs).map(t => t.id).filter(Boolean);
            const perTab = Object.fromEntries(Object.entries(state.tabs).map(([tab, t]) => [tab, {
                answered: tab === tabId ? 'starter' : `${t.answers}/${state.asked}`, lastAnswered: t.lastN, maxHiddenMin: Math.round(t.maxHiddenMs / 6000) / 10,
                receiveMs: stats(t.receive), receiveLongHiddenMs: stats(t.receiveLongHidden), totalMs: stats(t.total), net: t.net,
                heartbeatGapMs: stats(t.gaps), heartbeatGapLongHiddenMs: stats(t.gapsLongHidden),
                seenDelayKeyMs: stats(t.keyDelay), seenDelayTabObjectMs: stats(t.objDelay)
            }]));
            const silent = listed.filter(id => id !== tabId && (state.tabs[id]?.lastN ?? 0) < state.asked - 2);
            const summary = { run: state.run.id, asked: state.asked, listedTabs: listed, listedButSilent: silent, perTab };
            post('C11-summary', summary);
            log(`C11 summary: ${JSON.stringify(summary)}`);
        });
    }

    GM_addValueChangeListener('c11_start', (key, oldValue, run, remote) => { if (remote && run) c11Begin(run, false); });
    GM_addValueChangeListener('c11_req', (key, oldValue, req, remote) => {
        if (!remote || !req || !c11 || c11.run.id !== req.run) return;
        const gotAt = Date.now(), hidden = hiddenMs();
        const reply = net => GM_setValue(`c11_ans_${tabId}`, {
            run: req.run, n: req.n, askedAt: req.t, gotAt, doneAt: Date.now(), net, hiddenMs: hidden, visibility: document.visibilityState
        });
        GM_xmlhttpRequest({
            method: 'GET', url: `${SERVER}/date`, timeout: 10000,
            onload: () => reply('ok'), onerror: () => reply('error'), ontimeout: () => reply('timeout')
        });
    });

    GM_addValueChangeListener('c10_start', (key, oldValue, run, remote) => { if (remote && run) c10Begin(run, false); });
    GM_addValueChangeListener('c10_ping', (key, oldValue, value, remote) => {
        if (remote && c10 && Date.now() < c10.end) c10Merge();
    });

    buildUi();
    startEvents();
    startTabs();
    startC1Readers();
    startC2Readers();
})();
