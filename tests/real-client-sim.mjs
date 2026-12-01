// Task 39, second part: the hard cases of the model simulation (tools/batch-model-sim/sim.mjs) run against the
// real highlighter. Several script instances (tabs) in two browsers, each browser with its own Tampermonkey
// storage, one fake Supabase (supabase/schema.sql in PGlite). A seeded user scans, clicks the eye (also on items
// both browsers show), switches tabs and apps, opens, closes and reloads tabs, presses Send all; browsers restart
// with leftover batch keys and go offline; the server is down, slow, loses answers, times out, answers 5xx and
// 429. A virtual clock runs every timer of every tab in time order. A quiet phase follows, then the final checks.
// Checked during the run, from storage writes and the verbose log (debug_log_<tab>, kept to its last 20 lines here):
// I1 (cache parts only in a round), I2 (no batch key or cache part written twice), I3 (a round starts only in a
// tab that leads by the rule as that tab sees it; keys are deleted only in a round), I4 (no item leaves a
// browser's storage), I7 (no warning line), I9 (a scan records no item its storage view holds), no console.error,
// no exception. Final checks as in the model: no batch key left, every item on the server with its earliest seen
// time and the mark of its latest click (by click time), each browser's cache parts equal to the server rows.
// Faithful: the script code, storage keys and values, per-tab storage copies updated 2-75 ms after a write (C1),
// tab lists 0.3-1 s late, hidden tabs whose timers run once a minute (C6), browser clocks up to 1.5 s apart, requests
// applied by the server half way through their latency, so an answer can be lost after the server applied it.
// Not faithful (limitations): GM_getValue, GM_getTab and GM_getTabs answer synchronously from the tab's copy; the
// server runs one request at a time, in one step between two events (PGlite has one connection); the page is a
// Neokyo Mercari search page only (no item pages, no Buyee recommendations) and its cards never move; Sign in only
// as the answer to "Sign in again" (a lost refresh answer, runs over 1 h; the fake has no refresh-token reuse
// interval); no Reset local data, Restore, sign-out, 401 or clock-off cases; the update check always fails (no
// network); a closed page gets no answer to its requests; the 30 s timeout is the request's own.
// Run: node tests/real-client-sim.mjs [--seeds 5] [--minutes 10] [--first 1] [--mutation name]
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createFakeSupabase } from './supabase-fake.mjs';

const SCRIPT = readFileSync(new URL('../Cross-Market-Seen-Item-Highlighter.user.js', import.meta.url), 'utf8');
const VERSION = /@version\s+(\S+)/.exec(SCRIPT)[1];
const SECOND = 1000;
const MINUTE = 60 * SECOND;
// A fixed start keeps runs repeatable; it must lie before the real time, which the server checks seen and click times against.
const START = Date.UTC(2025, 0, 6, 8);
const PAGE_URL = 'https://neokyo.com/en/search/mercari';
const CARD_HEIGHT = 300;
const CARDS_TOP = 200;
const WINDOW_HEIGHT = 900;
const ITEM_POOL = 3000;
const HOT_ITEMS = 12;

// Source patches that break one rule of the real code; the simulation must catch each.
export const MUTATIONS = {
    'delete-before-confirm': ['await pushEntries(target, entries);', 'store.deleteKeys(keys); await pushEntries(target, entries);'],
    'max-seen-merge': ['s: Math.min(current.s, entry.s)', 's: Math.max(current.s, entry.s)'],
    'tick-without-leader': ['if (!isLeader || roundInFlight) return;', 'if (roundInFlight) return;'],
    're-record-known': ['if (store.has(key)) return;', ''],
    'queued-round-anywhere': ['if (isLeader) runRound(nextReason, options);', 'if (true) runRound(nextReason, options);']
};

export const STAT_KEYS = ['itemsRecorded', 'sharedItems', 'clicks', 'sharedClicks', 'sendAll', 'rounds', 'failedRounds',
    'twoLeaderRounds', 'notLeaderRounds', 'queuedRounds', 'batchFolds', 'cacheFolds', 'focusSwitches', 'appSwitches',
    'newTabs', 'closedTabs', 'closedLeaders', 'reloads', 'autoReloads', 'crashes', 'restartsWithBatchKeys',
    'offlinePeriods', 'cutRequests', 'lostResponses', 'timeouts', 'serverErrors', 'tooManyRequests', 'serverOutages',
    'slowResponses', 'requests', 'signIns', 'hiddenTimerDelays', 'maxBatchKeys', 'maxCacheKeys'];

const compiled = new Map();
function compiledScript(mutation) {
    if (!compiled.has(mutation)) {
        let source = SCRIPT;
        if (mutation) {
            const [from, to] = MUTATIONS[mutation];
            if (source.split(from).length !== 2) throw new Error(`mutation ${mutation}: the patched text is not unique`);
            source = source.replace(from, to);
        }
        compiled.set(mutation, new vm.Script(source, { filename: 'Cross-Market-Seen-Item-Highlighter.user.js' }));
    }
    return compiled.get(mutation);
}

function createRandom(seed) {
    let state = (seed >>> 0) || 1;
    const next = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        next,
        between: (low, high) => low + Math.floor(next() * (high - low + 1)),
        chance: p => next() < p,
        pick: list => list[Math.floor(next() * list.length)]
    };
}

// Events in virtual time; equal times run in scheduling order.
function createClock() {
    const queue = [];
    let sequence = 0;
    const clock = { now: START };
    clock.at = (time, fn) => {
        const event = { t: Math.max(time, clock.now), s: sequence++, fn, cancelled: false };
        let low = 0;
        let high = queue.length;
        while (low < high) {
            const middle = (low + high) >> 1;
            const other = queue[middle];
            if (other.t < event.t || (other.t === event.t && other.s < event.s)) low = middle + 1;
            else high = middle;
        }
        queue.splice(low, 0, event);
        return event;
    };
    clock.after = (delay, fn) => clock.at(clock.now + delay, fn);
    clock.runUntil = async end => {
        while (queue.length > 0 && queue[0].t <= end) {
            const event = queue.shift();
            clock.now = event.t;
            if (event.cancelled) continue;
            await event.fn();
            await new Promise(resolve => setImmediate(resolve));
        }
        clock.now = Math.max(clock.now, end);
    };
    return clock;
}

function fakeElement(tag) {
    return {
        tag, style: {}, attributes: {}, children: [], listeners: {}, textContent: '',
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(type, listener) { this.listeners[type] = listener; },
        append(...nodes) { this.children.push(...nodes); },
        remove() {},
        click() {},
        attachShadow() { this.shadowRoot = fakeElement('#shadow'); return this.shadowRoot; }
    };
}

function findByAction(root, action) {
    if (!root) return undefined;
    if (root.attributes?.['data-action'] === action) return root;
    for (const child of [...(root.children || []), root.shadowRoot].filter(Boolean)) {
        const found = findByAction(child, action);
        if (found) return found;
    }
    return undefined;
}

const isBatchKey = key => key.startsWith('batch_') || key.startsWith('outbox_');
const isCachePart = key => key === 'cache' || key.startsWith('cache_');
const markName = m => (m === 'none' || m === undefined ? null : m);

// The earlier seen time and the mark of the later click, like the script's mergeEntry.
function mergeItems(values) {
    const items = {};
    for (const value of values) {
        for (const [key, entry] of Object.entries(value.items)) {
            const current = items[key];
            if (!current) {
                items[key] = { ...entry };
                continue;
            }
            current.s = Math.min(current.s, entry.s);
            if (entry.m !== undefined && (current.m === undefined || (entry.mt ?? 0) > (current.mt ?? 0))) {
                current.m = entry.m;
                current.mt = entry.mt;
            }
        }
    }
    return items;
}

export async function runRealClientSim({ seed = 1, minutes = 3, mutation = null, browserCount = 2, onTrace = null } = {}) {
    const random = createRandom(seed);
    const clock = createClock();
    const script = compiledScript(mutation);
    const stats = Object.fromEntries(STAT_KEYS.map(key => [key, 0]));
    const violations = [];
    const violate = text => { if (violations.length < 50) violations.push(`${((clock.now - START) / SECOND).toFixed(1)} s: ${text}`); };
    const server = await createFakeSupabase({ now: () => clock.now });
    const truth = { seen: new Map(), clicks: new Map(), seenBy: new Map(), clickedBy: new Map() };
    let active = true;
    let reliable = false;
    let serverDownUntil = 0;
    let tabSequence = 0;

    const browsers = Array.from({ length: browserCount }, (_, index) => ({
        index, name: `pc${index + 1}`, offset: index === 0 ? 0 : random.between(-1500, 1500), alive: false,
        storage: {
            seen_storage_migrated_at: 1, sync_url: server.url, sync_publishable_key: server.key,
            sync_session: server.session(), debug_verbose: true
        },
        version: 0, tabListVersion: 0, tabs: [], focused: null, windowFocused: true, offlineUntil: 0,
        writtenKeys: new Set(), refs: new Map(), tracked: new Set()
    }));

    // ---- storage: the browser's truth plus a copy per page that sees other pages' writes 2-75 ms later (C1)
    function changeRefs(b, key, oldValue, newValue) {
        for (const item of Object.keys(newValue?.items || {})) {
            b.refs.set(item, (b.refs.get(item) || 0) + 1);
            b.tracked.add(item);
        }
        for (const item of Object.keys(oldValue?.items || {})) {
            const left = (b.refs.get(item) || 0) - 1;
            if (left > 0) {
                b.refs.set(item, left);
                continue;
            }
            b.refs.delete(item);
            if (b.tracked.has(item)) violate(`I4: ${b.name} lost ${item} from storage (${key} deleted)`);
        }
    }

    function noteTruth(b, page, key, value) {
        if (!key.startsWith('batch_')) return;
        for (const [item, entry] of Object.entries(value.items || {})) {
            if (Number.isInteger(entry.s)) truth.seen.set(item, Math.min(truth.seen.get(item) ?? Infinity, entry.s));
            if (!truth.seenBy.has(item)) truth.seenBy.set(item, new Set());
            truth.seenBy.get(item).add(b.index);
            if (entry.mt === undefined) continue;
            const latest = truth.clicks.get(item);
            if (!latest || entry.mt > latest.mt) truth.clicks.set(item, { m: entry.m, mt: entry.mt, tie: false });
            else if (entry.mt === latest.mt && markName(entry.m) !== markName(latest.m)) latest.tie = true;
        }
    }

    function store(page, key, value) {
        const b = page.browser;
        const oldValue = b.storage[key];
        if (value === undefined) delete b.storage[key];
        else b.storage[key] = value;
        const version = ++b.version;
        if (isBatchKey(key) || isCachePart(key)) {
            changeRefs(b, key, oldValue, value);
            const keys = Object.keys(b.storage);
            stats.maxBatchKeys = Math.max(stats.maxBatchKeys, keys.filter(isBatchKey).length);
            stats.maxCacheKeys = Math.max(stats.maxCacheKeys, keys.filter(isCachePart).length);
        }
        page.copy.set(key, { value, version });
        for (const tab of b.tabs) {
            const other = tab.page;
            if (!other || other === page) continue;
            clock.after(random.between(2, 75), () => {
                if (!other.alive) return;
                const current = other.copy.get(key);
                if (!current || current.version < version) other.copy.set(key, { value, version });
            });
        }
    }

    function setValue(page, key, input) {
        const b = page.browser;
        let value = structuredClone(input);
        if (key.startsWith('debug_log_')) {
            const before = page.copy.get(key)?.value?.length ?? 0;
            value.slice(before).forEach(([, text]) => traceLine(page, text));
            value = value.slice(-20);
        }
        if (isCachePart(key) && !page.roundBusy) violate(`I1: ${b.name} tab ${page.tab.object.seenTabId} wrote ${key} outside a round`);
        if ((key.startsWith('batch_') || key.startsWith('cache_')) && b.writtenKeys.has(key)) violate(`I2: ${b.name} ${key} written twice`);
        if (key.startsWith('batch_') || key.startsWith('cache_')) b.writtenKeys.add(key);
        noteTruth(b, page, key, value);
        store(page, key, value);
    }

    // ---- tabs and the leader rule (D68)
    const visible = tab => tab.browser.focused === tab || tab.tiled;
    const hasFocus = tab => tab.browser.focused === tab && tab.browser.windowFocused;

    function leaderIn(ownId, ownAt, list) {
        let best = { id: ownId, at: ownAt };
        for (const object of Object.values(list)) {
            const id = object?.seenTabId;
            if (!id || id === ownId) continue;
            const at = Number.isFinite(object.focusedAt) ? object.focusedAt : 0;
            if (at > best.at || (at === best.at && id < best.id)) best = { id, at };
        }
        return best.id === ownId;
    }
    const focusedAtOf = tab => (Number.isFinite(tab.object.focusedAt) ? tab.object.focusedAt : 0);
    const leadsByOwnView = page => hasFocus(page.tab) || leaderIn(page.tab.object.seenTabId, focusedAtOf(page.tab), page.tabList);
    const leadsInTruth = tab => (tab.browser.tabs.some(hasFocus) ? hasFocus(tab)
        : leaderIn(tab.object.seenTabId, focusedAtOf(tab), Object.fromEntries(tab.browser.tabs.map(other => [other.id, other.object]))));

    // The tab list each page sees follows changes 0.3-1 s late.
    function tabListChanged(b) {
        const snapshot = Object.fromEntries(b.tabs.map(tab => [tab.id, structuredClone(tab.object)]));
        const version = ++b.tabListVersion;
        for (const tab of b.tabs) {
            const page = tab.page;
            clock.after(random.between(300, 1000), () => {
                if (!page.alive || page.tabListVersion > version) return;
                page.tabList = snapshot;
                page.tabListVersion = version;
            });
        }
    }

    // ---- what the verbose log tells: round starts and ends, folds, recorded items
    function traceLine(page, text) {
        const b = page.browser;
        onTrace?.(`${((clock.now - START) / SECOND).toFixed(3)} ${b.name} ${page.tab.object.seenTabId}: ${text}`);
        let match;
        if ((match = /^round \(([^)]+)\): /.exec(text))) {
            stats.rounds++;
            if (!leadsByOwnView(page)) violate(`I3: ${b.name} tab ${page.tab.object.seenTabId} ran a round (${match[1]}) without leading by its own view`);
            if (!leadsInTruth(page.tab)) stats.notLeaderRounds++;
            if (b.tabs.some(tab => tab.page !== page && tab.page.roundBusy)) stats.twoLeaderRounds++;
            page.roundBusy = true;
        } else if (/^round ok/.test(text)) {
            page.roundBusy = false;
        } else if (/^round failed/.test(text)) {
            page.roundBusy = false;
            stats.failedRounds++;
        } else if (/^round \([^)]+\) waits/.test(text)) {
            stats.queuedRounds++;
        } else if (/^warning: round/.test(text)) {
            violate(`I7: ${b.name}: ${text}`);
        } else if ((match = /^scan: wrote (\S+) with (\d+) entr/.exec(text))) {
            stats.itemsRecorded += Number(match[2]);
            const known = Object.keys(b.storage[match[1]]?.items || {})
                .filter(item => [...page.copy].some(([key, entry]) => key !== match[1] && (isBatchKey(key) || isCachePart(key)) && entry.value?.items?.[item]));
            if (known.length > 0) violate(`I9: ${b.name} recorded ${known[0]} again although its storage view holds it`);
        } else if (/^click: wrote/.test(text)) {
            stats.clicks++;
        } else if (/^fold of /.test(text)) {
            stats.batchFolds++;
        } else if (/^cache fold: wrote/.test(text)) {
            stats.cacheFolds++;
        }
    }

    // ---- requests: applied by the server half way through the latency; offline, lost, timed out, 5xx and 429
    function request(page, details) {
        const b = page.browser;
        const answer = (delay, fn) => clock.after(delay, () => { if (page.alive) fn(); });
        if (details.method === 'GET') {
            answer(10, () => details.onerror?.({ error: 'no network in tests' }));
            return { abort() {} };
        }
        stats.requests++;
        if (clock.now < b.offlineUntil) {
            answer(random.between(5, 50), () => details.onerror?.({ error: 'offline' }));
            return { abort() {} };
        }
        const slow = !reliable && random.chance(0.1);
        if (slow) stats.slowResponses++;
        const latency = slow ? random.between(2000, 8000) : random.between(80, 600);
        const roll = reliable ? 1 : random.next();
        const fate = roll < 0.03 ? 'lost' : roll < 0.05 ? 'timeout' : 'answer';
        const status = reliable ? 0 : roll < 0.08 ? 503 : roll < 0.095 ? 429 : 0;
        let response = null;
        let failure = null;
        clock.after(Math.floor(latency / 2), async () => {
            if (clock.now < b.offlineUntil) {
                failure = 'offline before the server';
                stats.cutRequests++;
                return;
            }
            server.failStatus = status || (clock.now < serverDownUntil ? 503 : 0);
            if (server.failStatus === 503) stats.serverErrors++;
            if (server.failStatus === 429) stats.tooManyRequests++;
            server.request({
                ...details,
                onload: result => { response = result; },
                onerror: error => { failure = error?.error || 'error'; },
                ontimeout: () => { failure = 'timeout'; }
            });
            await server.idle();
            onTrace?.(`${((clock.now - START) / SECOND).toFixed(3)} ${b.name} ${page.tab.object.seenTabId}: server ${new URL(details.url).pathname}${new URL(details.url).search} -> ${response?.status ?? failure}, ${fate}`);
            server.failStatus = 0;
        });
        if (fate === 'timeout') {
            stats.timeouts++;
            answer(details.timeout || 30 * SECOND, () => details.ontimeout?.({}));
        } else {
            answer(latency, () => {
                if (failure) return details.onerror?.({ error: failure });
                if (clock.now < b.offlineUntil) {
                    stats.cutRequests++;
                    return details.onerror?.({ error: 'offline after the server' });
                }
                if (fate === 'lost') {
                    stats.lostResponses++;
                    return details.onerror?.({ error: 'response lost' });
                }
                details.onload?.(response);
            });
        }
        return { abort() {} };
    }

    // ---- pages: one script instance each; hidden pages run their timers once a minute (C6)
    function nextWake(page) {
        const steps = Math.ceil((clock.now - page.wakePhase) / MINUTE);
        return page.wakePhase + steps * MINUTE;
    }

    function schedule(page, id, timer, time) {
        timer.event = clock.at(time, () => fireTimer(page, id));
    }

    function fireTimer(page, id) {
        const timer = page.timers.get(id);
        if (!page.alive || !timer) return;
        if (!visible(page.tab) && nextWake(page) !== clock.now) {
            stats.hiddenTimerDelays++;
            schedule(page, id, timer, nextWake(page));
            return;
        }
        if (timer.interval) {
            timer.due = clock.now + timer.ms;
            schedule(page, id, timer, timer.due);
        } else {
            page.timers.delete(id);
        }
        guard(page, 'timer', timer.callback);
    }

    function guard(page, what, fn) {
        try {
            fn();
        } catch (error) {
            violate(`${page.browser.name}: exception in ${what}: ${error?.stack || error}`);
        }
    }

    // Timers held back while the page was hidden run when it becomes visible.
    function becameVisible(page) {
        for (const [id, timer] of page.timers) {
            if (timer.event.t > Math.max(clock.now, timer.due)) {
                timer.event.cancelled = true;
                schedule(page, id, timer, Math.max(clock.now, timer.due));
            }
        }
    }

    function fire(page, target, type) {
        const listeners = (target === 'window' ? page.windowListeners : page.documentListeners)[type] || [];
        listeners.forEach(listener => guard(page, `${type} listener`, () => listener({ type })));
    }

    function pickItem(b) {
        if (random.chance(0.15)) return `h${random.between(1, HOT_ITEMS)}`;
        return `m${random.between(1, ITEM_POOL)}`;
    }

    function loadPage(tab) {
        const b = tab.browser;
        const page = {
            tab, browser: b, alive: true, timers: new Map(), timerSequence: 0, windowListeners: {}, documentListeners: {},
            scrollY: 0, cards: [], roundBusy: false, wakePhase: clock.now + random.between(0, MINUTE - 1),
            copy: new Map(Object.entries(b.storage).map(([key, value]) => [key, { value, version: b.version }])),
            tabList: Object.fromEntries(b.tabs.map(other => [other.id, structuredClone(other.object)])), tabListVersion: b.tabListVersion
        };
        tab.page = page;
        const ids = new Set();
        const count = random.between(12, 30);
        while (ids.size < count) ids.add(pickItem(b));
        const window = {
            innerHeight: WINDOW_HEIGHT, pageYOffset: 0,
            get scrollY() { return page.scrollY; },
            addEventListener(type, listener) { (page.windowListeners[type] ||= []).push(listener); },
            dispatchEvent() {}
        };
        page.cards = [...ids].map((id, index) => {
            const top = CARDS_TOP + index * CARD_HEIGHT;
            const wrapper = { style: {} };
            const card = {
                id, tagName: 'DIV', style: {}, children: [],
                append(...nodes) { this.children.push(...nodes); },
                closest: () => wrapper,
                getBoundingClientRect: () => ({ top: top - page.scrollY, bottom: top + CARD_HEIGHT - 20 - page.scrollY })
            };
            const link = { href: `https://neokyo.com/en/product/mercari/${id}`, closest: () => card };
            card.querySelector = () => link;
            card.link = link;
            return card;
        });
        page.height = CARDS_TOP + page.cards.length * CARD_HEIGHT + 200;
        const links = page.cards.map(card => card.link);
        const location = new URL(PAGE_URL);
        location.reload = () => {
            stats.autoReloads++;
            clock.after(0, () => { if (page.alive) reloadTab(tab); });
        };
        const body = fakeElement('body');
        page.body = body;
        const pageRandom = createRandom(random.between(1, 2 ** 31));
        const offset = b.offset;
        const document = {
            title: 'Neokyo search', body,
            get visibilityState() { return visible(tab) ? 'visible' : 'hidden'; },
            hasFocus: () => hasFocus(tab),
            addEventListener(type, listener) { (page.documentListeners[type] ||= []).push(listener); },
            createElement: tag => fakeElement(tag),
            createElementNS: (namespace, tag) => fakeElement(tag),
            documentElement: { get scrollHeight() { return page.height; } },
            querySelectorAll: query => (query.startsWith('a[href*=') ? links : [])
        };
        const context = {
            URL, Blob, location, document, window, history: { scrollRestoration: 'auto' },
            console: {
                info() {}, log() {}, warn() {},
                error(...args) { violate(`${b.name}: console.error ${args.map(String).join(' ').slice(0, 200)}`); }
            },
            CustomEvent: class {},
            Date: class extends Date { static now() { return clock.now + offset; } },
            Math: Object.assign(Object.create(Math), { random: pageRandom.next }),
            unsafeWindow: { localStorage: { removeItem() {} } },
            setTimeout: (callback, ms) => addTimer(page, callback, ms, false),
            setInterval: (callback, ms) => addTimer(page, callback, ms, true),
            clearTimeout: id => cancelTimer(page, id),
            clearInterval: id => cancelTimer(page, id),
            GM_getValue: (key, fallback) => {
                const entry = page.copy.get(key);
                return entry && entry.value !== undefined ? structuredClone(entry.value) : fallback;
            },
            GM_setValue: (key, value) => setValue(page, key, value),
            GM_deleteValue: key => {
                if ((isBatchKey(key) || isCachePart(key)) && !page.roundBusy) violate(`I3: ${b.name} tab ${page.tab.object.seenTabId} deleted ${key} outside a round`);
                store(page, key, undefined);
            },
            GM_listValues: () => [...page.copy].filter(([, entry]) => entry.value !== undefined).map(([key]) => key),
            GM_getTab: callback => callback(structuredClone(tab.object)),
            GM_saveTab: object => {
                tab.object = structuredClone(object);
                tabListChanged(b);
            },
            GM_getTabs: callback => callback(structuredClone(page.tabList)),
            GM_setClipboard() {},
            GM_info: { script: { version: VERSION } },
            GM_xmlhttpRequest: details => request(page, details)
        };
        guard(page, 'script start', () => script.runInNewContext(context));
        return page;
    }

    function addTimer(page, callback, ms, interval) {
        const id = ++page.timerSequence;
        const timer = { callback, ms: Math.max(0, Number(ms) || 0), interval, due: 0 };
        timer.due = clock.now + timer.ms;
        page.timers.set(id, timer);
        schedule(page, id, timer, timer.due);
        return id;
    }

    function cancelTimer(page, id) {
        const timer = page.timers.get(id);
        if (!timer) return;
        timer.event.cancelled = true;
        page.timers.delete(id);
    }

    function killPage(page) {
        page.alive = false;
        page.roundBusy = false;
        for (const timer of page.timers.values()) timer.event.cancelled = true;
        page.timers.clear();
    }

    function setFocus(b, tab) {
        const old = b.focused;
        if (old === tab) return;
        b.focused = tab;
        if (old?.page?.alive) fire(old.page, 'document', 'visibilitychange');
        if (!tab) return tabListChanged(b);
        becameVisible(tab.page);
        fire(tab.page, 'document', 'visibilitychange');
        if (b.windowFocused) fire(tab.page, 'window', 'focus');
        stats.focusSwitches++;
    }

    function openTab(b, focus) {
        const tab = { id: `tab${++tabSequence}`, browser: b, object: {}, tiled: false, page: null };
        b.tabs.push(tab);
        stats.newTabs++;
        if (focus) {
            const old = b.focused;
            b.focused = tab;
            if (old?.page?.alive) fire(old.page, 'document', 'visibilitychange');
        }
        loadPage(tab);
        tabListChanged(b);
        return tab;
    }

    function reloadTab(tab) {
        killPage(tab.page);
        loadPage(tab);
    }

    function closeTab(tab) {
        const b = tab.browser;
        if (leadsInTruth(tab)) stats.closedLeaders++;
        killPage(tab.page);
        b.tabs = b.tabs.filter(other => other !== tab);
        stats.closedTabs++;
        if (b.focused !== tab) return tabListChanged(b);
        b.focused = null;
        if (b.tabs.length > 0 && random.chance(0.7)) setFocus(b, random.pick(b.tabs));
        else tabListChanged(b);
    }

    function restart(b) {
        b.alive = true;
        b.windowFocused = true;
        if (Object.keys(b.storage).some(key => key.startsWith('batch_'))) stats.restartsWithBatchKeys++;
        const count = random.between(1, 4);
        for (let index = 0; index < count; index++) openTab(b, index === 0);
        // The user keeps one search tab open until the browser closes, so its auto reload (5-10 min) comes.
        b.tabs[0].pinned = true;
    }

    // ---- the user
    function scroll(page, pixels) {
        const bottom = Math.max(0, page.height - WINDOW_HEIGHT);
        page.scrollY = Math.min(bottom, page.scrollY + pixels);
        fire(page, 'window', 'scroll');
    }

    function clickEye(b, page) {
        const hot = page.cards.filter(card => card.id.startsWith('h'));
        const card = hot.length > 0 && random.chance(0.6) ? random.pick(hot) : random.pick(page.cards);
        const button = card.children.find(node => node.attributes?.['data-action'] === 'hide-forever');
        if (!button) return;
        if (!truth.clickedBy.has(card.id)) truth.clickedBy.set(card.id, new Set());
        truth.clickedBy.get(card.id).add(b.index);
        guard(page, 'eye click', () => button.listeners.click({ preventDefault() {}, stopPropagation() {} }));
    }

    // The user answers a red "Sign in again" line by signing in through the panel (a lost refresh answer used up the
    // single-use refresh token; happens only in runs longer than the 1 h session).
    function signInAgain(b) {
        const page = b.focused?.page;
        if (!page || !String(b.storage.sync_last_error || '').startsWith('Sign in again')) return;
        const values = { url: server.url, key: server.key, email: server.email, password: server.password };
        for (const [name, value] of Object.entries(values)) {
            const field = findByAction(page.body, `setup-${name}`);
            if (field) field.value = value;
        }
        const button = findByAction(page.body, 'sign-in');
        if (!button) return;
        stats.signIns++;
        guard(page, 'Sign in', () => button.listeners.click());
    }

    function userStep(b) {
        clock.after(random.between(300, 2500), () => {
            if (!active) return;
            const page = b.alive && b.windowFocused ? b.focused?.page : null;
            if (page) {
                if (random.chance(0.6)) scroll(page, random.between(150, 900));
                if (random.chance(0.15)) clickEye(b, page);
                if (random.chance(0.05)) signInAgain(b);
                if (random.chance(0.02)) {
                    const button = findByAction(page.body, 'send-all');
                    if (button) {
                        stats.sendAll++;
                        guard(page, 'Send all', () => button.listeners.click());
                    }
                }
                for (const tab of b.tabs) if (tab.tiled && tab !== b.focused && random.chance(0.1)) scroll(tab.page, random.between(150, 900));
            }
            userStep(b);
        });
    }

    function lifeStep(b) {
        clock.after(random.between(2, 20) * SECOND, () => {
            if (!active) return;
            if (b.alive) {
                const roll = random.next();
                const others = b.tabs.filter(tab => tab !== b.focused);
                const closable = b.tabs.filter(tab => !tab.pinned);
                if (roll < 0.35 && others.length > 0) {
                    setFocus(b, random.pick(others));
                } else if (roll < 0.47) {
                    stats.appSwitches++;
                    b.windowFocused = !b.windowFocused;
                    if (b.windowFocused && b.focused) fire(b.focused.page, 'window', 'focus');
                } else if (roll < 0.6) {
                    openTab(b, random.chance(0.7));
                } else if (roll < 0.72 && closable.length > 0) {
                    closeTab(b.focused && !b.focused.pinned && random.chance(0.5) ? b.focused : random.pick(closable));
                } else if (roll < 0.86 && closable.length > 0) {
                    stats.reloads++;
                    reloadTab(b.focused && !b.focused.pinned && random.chance(0.6) ? b.focused : random.pick(closable));
                } else if (others.length > 0) {
                    const tab = random.pick(others);
                    tab.tiled = !tab.tiled;
                    if (tab.tiled) becameVisible(tab.page);
                }
                if (b.tabs.length === 0) openTab(b, true);
            }
            lifeStep(b);
        });
    }

    function crashStep(b) {
        clock.after(random.between(4, 10) * MINUTE, () => {
            if (!active) return;
            if (b.alive) {
                stats.crashes++;
                for (const tab of b.tabs) killPage(tab.page);
                b.tabs = [];
                b.focused = null;
                b.alive = false;
                clock.after(random.between(2, 30) * SECOND, () => { if (!b.alive) restart(b); });
            }
            crashStep(b);
        });
    }

    function goOnline(b) {
        b.offlineUntil = 0;
        for (const tab of b.tabs) fire(tab.page, 'window', 'online');
    }

    function offlineStep(b) {
        clock.after(random.between(1, 3) * MINUTE, () => {
            if (!active) return;
            const until = clock.now + (random.chance(0.2) ? random.between(2, 4) * MINUTE : random.between(5, 60) * SECOND);
            b.offlineUntil = until;
            stats.offlinePeriods++;
            clock.at(until, () => { if (b.offlineUntil === until) goOnline(b); });
            offlineStep(b);
        });
    }

    function serverOutageStep() {
        clock.after(random.between(1, 4) * MINUTE, () => {
            if (!active) return;
            serverDownUntil = clock.now + random.between(20, 120) * SECOND;
            stats.serverOutages++;
            serverOutageStep();
        });
    }

    const batchKeysLeft = () => browsers.some(b => Object.keys(b.storage).some(isBatchKey));

    try {
        for (const b of browsers) {
            restart(b);
            userStep(b);
            lifeStep(b);
            crashStep(b);
            offlineStep(b);
        }
        serverOutageStep();
        await clock.runUntil(START + minutes * MINUTE);

        // Quiet phase: a reliable server, every browser online with one focused tab, until no batch key is left;
        // then a focus in every browser pulls what the others sent last.
        active = false;
        reliable = true;
        serverDownUntil = 0;
        for (const b of browsers) {
            if (!b.alive) restart(b);
            if (b.tabs.length === 0) openTab(b, true);
            if (b.offlineUntil) goOnline(b);
            if (!b.windowFocused) {
                b.windowFocused = true;
                if (b.focused) fire(b.focused.page, 'window', 'focus');
            }
            if (!b.focused) setFocus(b, b.tabs[0]);
        }
        for (let pass = 0; pass < 3; pass++) {
            browsers.forEach(signInAgain);
            const quietEnd = clock.now + 5 * MINUTE;
            while (batchKeysLeft() && clock.now < quietEnd) await clock.runUntil(clock.now + 3 * SECOND);
            await clock.runUntil(clock.now + 10 * SECOND);
            for (const b of browsers) fire(b.focused.page, 'window', 'focus');
            await clock.runUntil(clock.now + 30 * SECOND);
            if (!batchKeysLeft()) break;
        }
        await server.idle();

        // ---- final checks
        for (const b of browsers) {
            const left = Object.keys(b.storage).filter(isBatchKey);
            if (left.length > 0) violate(`${b.name}: ${left.length} batch keys still unsent after the quiet phase`);
        }
        const rows = new Map((await server.db.query('select key, seen_at, mark, mark_time from public.sync_item order by key')).rows
            .map(row => [row.key, { s: row.seen_at, m: row.mark, mt: Number(row.mark_time) }]));
        for (const [item, s] of truth.seen) {
            const row = rows.get(item);
            if (!row) violate(`server lost ${item}`);
            else if (row.s !== s) violate(`server seen time of ${item} is ${row.s}, first seen ${s}`);
        }
        let ties = 0;
        for (const [item, latest] of truth.clicks) {
            if (latest.tie) {
                ties++;
                continue;
            }
            const row = rows.get(item);
            if (markName(row?.m ?? undefined) !== markName(latest.m)) violate(`server mark of ${item} is ${row?.m}, latest click ${latest.m}`);
        }
        for (const b of browsers) {
            const local = mergeItems(Object.keys(b.storage).filter(isCachePart).map(key => b.storage[key]));
            const wrong = [...rows].filter(([item, row]) => !local[item] || local[item].s !== row.s || markName(local[item].m) !== markName(row.m ?? undefined));
            const extra = Object.keys(local).filter(item => !rows.has(item));
            if (wrong.length > 0) violate(`${b.name}: cache differs from the server for ${wrong.length} items (first ${wrong[0][0]})`);
            if (extra.length > 0) violate(`${b.name}: cache holds ${extra.length} items the server lacks (first ${extra[0]})`);
        }
        stats.sharedItems = [...truth.seenBy.values()].filter(set => set.size > 1).length;
        stats.sharedClicks = [...truth.clickedBy.values()].filter(set => set.size > 1).length;
        const fingerprint = [...rows].map(([item, row]) => `${item}:${row.s}:${row.m}:${row.mt}`).join(',');
        return { violations, stats, fingerprint, serverItems: rows.size, ties };
    } finally {
        for (const b of browsers) for (const tab of b.tabs) killPage(tab.page);
        await server.close();
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const option = (name, fallback) => {
        const index = process.argv.indexOf(`--${name}`);
        return index > 0 ? process.argv[index + 1] : fallback;
    };
    const seeds = Number(option('seeds', 5));
    const first = Number(option('first', 1));
    const minutes = Number(option('minutes', 10));
    const mutation = option('mutation', null);
    const totals = Object.fromEntries(STAT_KEYS.map(key => [key, 0]));
    let failing = 0;
    const started = Date.now();
    for (let seed = first; seed < first + seeds; seed++) {
        const { violations, stats } = await runRealClientSim({ seed, minutes, mutation });
        for (const key of STAT_KEYS) totals[key] = key.startsWith('max') ? Math.max(totals[key], stats[key]) : totals[key] + stats[key];
        if (violations.length > 0) {
            failing++;
            console.log(`seed ${seed}: ${violations.slice(0, 3).join(' | ')}`);
        }
    }
    console.log(`${seeds} seeds x ${minutes} min${mutation ? `, mutation ${mutation}` : ''}: ${failing} with violations, ${((Date.now() - started) / 1000).toFixed(1)} s`);
    for (const key of STAT_KEYS) console.log(`  ${key}: ${totals[key]}`);
}
