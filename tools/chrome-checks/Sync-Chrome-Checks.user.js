// ==UserScript==
// @name         Sync Chrome Checks (throwaway)
// @namespace    sync-chrome-checks
// @version      0.1
// @updateURL    https://raw.githubusercontent.com/vladmkv/userscripts/main/tools/chrome-checks/Sync-Chrome-Checks.user.js
// @downloadURL  https://raw.githubusercontent.com/vladmkv/userscripts/main/tools/chrome-checks/Sync-Chrome-Checks.user.js
// @description  Measures Tampermonkey storage, tab list, timers, page events, and requests for the sync design (checks C1-C9). Remove after use.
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
        const keys = GM_listValues().filter(k => /^(c1|c2_|c5_last_|c9_)/.test(k));
        keys.forEach(k => GM_deleteValue(k));
        log(`cleared ${keys.length} keys`);
    }

    buildUi();
    startEvents();
    startTabs();
    startC1Readers();
    startC2Readers();
})();
