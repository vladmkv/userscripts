// Model simulation of design B (plan "Current design: batch keys and leader", D66-D68, task 39).
// Not the highlighter code: a small, deterministic model of Tampermonkey storage (per-tab copies updated with
// a delay), tabs on two PCs, the leader rule, rounds, folds, and a server with the target rules (the earlier
// seen time wins, the later click time wins). It counts the hard cases and checks the invariants.
// Run: node tools/batch-model-sim/sim.mjs [--seeds 50] [--minutes 30] [--profile normal|stress] [--browsers 2] [--mutation name]
import { pathToFileURL } from 'node:url';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const T = {
    tickVisible: 3 * SECOND,
    deliveryMin: 2,
    deliveryMax: 75,
    tabListLagMin: 300,
    tabListLagMax: 1000,
    requestTimeout: 30 * SECOND,
    retryMin: 10 * SECOND,
    retryMax: 20 * SECOND,
    cacheFoldAt: 8,
    itemPool: 6000,
    firstMinute: 29000000
};
const STAT_KEYS = ['itemsRecorded', 'clicks', 'rounds', 'failedRounds', 'twoLeaderRounds', 'notLeaderRounds',
    'abortedRounds', 'unchangedEntries', 'batchFolds', 'cacheFolds', 'crashes', 'reloads', 'closedTabs',
    'lostResponses', 'offlinePeriods', 'cutRequests', 'longOutages', 'serverOutages', 'requests', 'storageWrites',
    'maxBatchKeys', 'maxCacheKeys'];

// Normal pace, and a stress profile that makes rare timing cases common: a busy PC (slow storage delivery and
// tab list), many slow server answers, frequent tab switches, and clicks on a few items both PCs share.
const PROFILES = {
    normal: { deliveryMax: 75, tabListLagMax: 1000, slowChance: 0.08, lifeMin: 5, lifeMax: 60, clickChance: 0.08, hotItems: 0 },
    stress: { deliveryMax: 400, tabListLagMax: 2000, slowChance: 0.3, lifeMin: 1, lifeMax: 8, clickChance: 0.3, hotItems: 20 }
};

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

// Discrete events in virtual time; equal times run in scheduling order.
function createClock() {
    const heap = [];
    let sequence = 0;
    const less = (a, b) => a.t < b.t || (a.t === b.t && a.s < b.s);
    const swap = (i, j) => { [heap[i], heap[j]] = [heap[j], heap[i]]; };
    const clock = { now: 0 };
    clock.at = (delay, fn) => {
        heap.push({ t: clock.now + Math.max(0, delay), s: sequence++, fn });
        let i = heap.length - 1;
        while (i > 0 && less(heap[i], heap[(i - 1) >> 1])) { swap(i, (i - 1) >> 1); i = (i - 1) >> 1; }
    };
    clock.runUntil = end => {
        while (heap.length > 0 && heap[0].t <= end) {
            const top = heap[0];
            const last = heap.pop();
            if (heap.length > 0) {
                heap[0] = last;
                let i = 0;
                for (;;) {
                    const left = 2 * i + 1;
                    let smallest = i;
                    if (left < heap.length && less(heap[left], heap[smallest])) smallest = left;
                    if (left + 1 < heap.length && less(heap[left + 1], heap[smallest])) smallest = left + 1;
                    if (smallest === i) break;
                    swap(i, smallest);
                    i = smallest;
                }
            }
            clock.now = top.t;
            top.fn();
        }
        clock.now = Math.max(clock.now, end);
    };
    return clock;
}

// Target server rules. Both writes are repeat-safe and order-independent (I8); the mutations break that.
function createServer(mutation, stats) {
    const rows = new Map();
    let last = 0;
    return {
        rows,
        pushSeen(entries) {
            for (const [key, s] of entries) {
                const row = rows.get(key);
                if (!row) {
                    rows.set(key, { s, m: null, mt: 0, c: ++last });
                    continue;
                }
                if (mutation === 'last-seen-time' ? s > row.s : s < row.s) {
                    row.s = s;
                    row.c = ++last;
                } else {
                    stats.unchangedEntries++;
                }
            }
        },
        setMark(key, m, mt, s) {
            let row = rows.get(key);
            if (!row) {
                row = { s, m: null, mt: 0, c: 0 };
                rows.set(key, row);
            }
            if (mutation === 'no-click-time' || mt > row.mt) {
                row.m = m;
                row.mt = mt;
                row.c = ++last;
            } else {
                stats.unchangedEntries++;
            }
        },
        pull(since) {
            const out = {};
            for (const [key, row] of rows) if (row.c > since) out[key] = { ...row };
            return { cursor: last, rows: out };
        }
    };
}

const itemsOf = (key, value) => {
    if (value === undefined) return [];
    return Object.keys(key.startsWith('batch_') ? value.items : value.rows);
};
const markName = m => (m === 'none' || m === undefined ? null : m);

function mergeEntries(values) {
    const items = {};
    for (const value of values) {
        for (const [key, entry] of Object.entries(value.items)) {
            const current = items[key];
            if (!current) {
                items[key] = { ...entry };
                continue;
            }
            current.s = Math.min(current.s, entry.s);
            if (entry.mt !== undefined && (current.mt === undefined || entry.mt > current.mt)) {
                current.m = entry.m;
                current.mt = entry.mt;
            }
        }
    }
    return items;
}

function mergeRows(values) {
    const rows = {};
    for (const value of values) {
        for (const [key, row] of Object.entries(value.rows)) if (!rows[key] || row.c > rows[key].c) rows[key] = row;
    }
    return rows;
}

export function runSimulation({ seed = 1, minutes = 20, mutation = null, browserCount = 2, focusCheck = false, profile = 'normal' } = {}) {
    const P = PROFILES[profile];
    const random = createRandom(seed);
    const clock = createClock();
    const stats = Object.fromEntries(STAT_KEYS.map(key => [key, 0]));
    const violations = [];
    const violate = text => { if (violations.length < 50) violations.push(`${(clock.now / SECOND).toFixed(1)} s: ${text}`); };
    const server = createServer(mutation, stats);
    const truth = { seen: new Map(), clicks: new Map() };
    const single = mutation === 'single-cache-key';
    let active = true;
    let reliable = false;
    let serverDownUntil = 0;
    let tabSequence = 0;
    let keySequence = 0;

    const browsers = Array.from({ length: browserCount }, (_, index) => ({
        index, name: `pc${index + 1}`, offset: index === 0 ? 0 : random.between(-1500, 1500), alive: false,
        global: new Map(), version: 0, tabs: new Map(), tabObjects: new Map(), tabListVersion: 0, focused: null,
        offlineUntil: 0, retryAt: 0, refs: new Map(), tracked: new Set(), recentClicks: []
    }));

    // ---- storage: one truth per browser, a copy per tab, other tabs see a write after 2-75 ms (C1)
    function changeRefs(b, key, oldValue, newValue) {
        for (const item of itemsOf(key, newValue)) b.refs.set(item, (b.refs.get(item) || 0) + 1);
        for (const item of itemsOf(key, oldValue)) {
            const left = (b.refs.get(item) || 0) - 1;
            if (left > 0) {
                b.refs.set(item, left);
                continue;
            }
            b.refs.delete(item);
            if (b.tracked.has(item)) violate(`I4: ${b.name} lost ${item} from storage (${key})`);
        }
    }

    function write(tab, key, value) {
        const b = tab.b;
        const old = b.global.get(key);
        if (value !== undefined && old !== undefined && key !== 'cache') violate(`I2: ${key} written twice`);
        const version = ++b.version;
        if (value === undefined) b.global.delete(key);
        else b.global.set(key, value);
        changeRefs(b, key, old, value);
        tab.copy.set(key, { v: value, version });
        for (const other of b.tabs.values()) if (other !== tab) deliver(other, key, value, version);
        stats.storageWrites++;
        const keys = [...b.global.keys()];
        stats.maxBatchKeys = Math.max(stats.maxBatchKeys, keys.filter(k => k.startsWith('batch_')).length);
        stats.maxCacheKeys = Math.max(stats.maxCacheKeys, keys.filter(k => k.startsWith('cache')).length);
    }

    function deliver(tab, key, value, version) {
        const generation = tab.generation;
        clock.at(random.between(T.deliveryMin, P.deliveryMax), () => {
            if (!tab.alive || tab.generation !== generation) return;
            const current = tab.copy.get(key);
            if (!current || current.version < version) tab.copy.set(key, { v: value, version });
        });
    }

    const keysIn = (tab, prefix) => [...tab.copy].filter(([key, e]) => e.v !== undefined && key.startsWith(prefix)).map(([key]) => key);
    const valueIn = (tab, key) => tab.copy.get(key)?.v;
    const cacheKeys = tab => (single ? keysIn(tab, 'cache').filter(key => key === 'cache') : keysIn(tab, 'cache_'));
    const cursorOf = tab => Math.max(0, ...cacheKeys(tab).map(key => valueIn(tab, key).cursor));
    const newBatchKey = () => `batch_${clock.now}_${++keySequence}`;

    function knownTo(tab) {
        const known = new Set(tab.memory.keys());
        for (const key of cacheKeys(tab)) Object.keys(valueIn(tab, key).rows).forEach(item => known.add(item));
        for (const key of keysIn(tab, 'batch_')) Object.keys(valueIn(tab, key).items).forEach(item => known.add(item));
        return known;
    }

    function viewMark(tab, item) {
        let best = { mt: -1, m: null };
        const consider = entry => { if (entry && entry.mt !== undefined && entry.mt > best.mt) best = entry; };
        for (const key of cacheKeys(tab)) consider(valueIn(tab, key).rows[item]);
        for (const key of keysIn(tab, 'batch_')) consider(valueIn(tab, key).items[item]);
        consider(tab.memory.get(item));
        return markName(best.m);
    }

    // ---- leader rule (D68): the focused tab; when no script tab has focus, the most recently focused one
    const visible = tab => tab.b.focused === tab.id || tab.tiled;
    function leadsByOwnView(tab) {
        if (tab.b.focused === tab.id) return true;
        let best = { at: tab.focusedAt, id: tab.id };
        for (const [id, at] of tab.tabList) {
            if (id !== tab.id && (at > best.at || (at === best.at && id < best.id))) best = { at, id };
        }
        return best.id === tab.id;
    }
    function leadsInTruth(tab) {
        const b = tab.b;
        if (b.focused !== null) return b.focused === tab.id;
        let best = null;
        for (const other of b.tabs.values()) {
            if (!best || other.focusedAt > best.focusedAt || (other.focusedAt === best.focusedAt && other.id < best.id)) best = other;
        }
        return best === tab;
    }

    function tabListChanged(b) {
        const snapshot = new Map(b.tabObjects);
        const version = ++b.tabListVersion;
        for (const tab of b.tabs.values()) {
            clock.at(random.between(T.tabListLagMin, P.tabListLagMax), () => {
                if (!tab.alive || tab.tabListVersion > version) return;
                tab.tabList = snapshot;
                tab.tabListVersion = version;
            });
        }
    }

    // ---- server requests: the server applies at half the latency; slow, failing and lost answers; the
    // browser can go offline (or the server down) while a request is on its way, before or after it applied
    function request(tab, apply, done) {
        const b = tab.b;
        const generation = tab.generation;
        stats.requests++;
        const answer = (delay, error) => clock.at(delay, () => {
            if (tab.alive && tab.generation === generation) done(error);
        });
        if (clock.now < b.offlineUntil) return answer(random.between(5, 50), 'offline');
        const latency = !reliable && random.chance(P.slowChance) ? random.between(2000, 8000) : random.between(80, 600);
        if (!reliable && random.chance(0.04)) return answer(latency, 'server error');
        let result;
        let failure = null;
        clock.at(Math.floor(latency / 2), () => {
            if (clock.now < b.offlineUntil) {
                failure = 'offline before the server';
                stats.cutRequests++;
            } else if (clock.now < serverDownUntil) {
                failure = 'server down';
            } else {
                result = apply();
            }
        });
        if (!reliable && random.chance(0.03)) {
            stats.lostResponses++;
            return answer(T.requestTimeout, 'timeout');
        }
        clock.at(latency, () => {
            if (!tab.alive || tab.generation !== generation) return;
            if (failure) return done(failure);
            if (clock.now < b.offlineUntil) {
                stats.cutRequests++;
                return done('offline after the server');
            }
            done(null, result);
        });
    }

    function storeRows(tab, { cursor, rows }) {
        const b = tab.b;
        const items = Object.keys(rows);
        items.forEach(item => b.tracked.add(item));
        if (single) {
            const current = valueIn(tab, 'cache') || { cursor: 0, rows: {} };
            write(tab, 'cache', { cursor: Math.max(current.cursor, cursor), rows: mergeRows([current, { rows }]) });
            return;
        }
        if (items.length === 0 && cursor <= cursorOf(tab)) return;
        write(tab, `cache_${String(cursor).padStart(9, '0')}_${++keySequence}`, { cursor, rows });
    }

    // Write the union first, then delete only the keys it contains.
    function foldCache(tab) {
        if (single) return;
        const keys = cacheKeys(tab);
        if (keys.length <= T.cacheFoldAt) return;
        const values = keys.map(key => valueIn(tab, key));
        const cursor = Math.max(...values.map(value => value.cursor));
        write(tab, `cache_${String(cursor).padStart(9, '0')}_${++keySequence}`, { cursor, rows: mergeRows(values) });
        keys.forEach(key => write(tab, key, undefined));
        stats.cacheFolds++;
    }

    // ---- a round (D67): read batch keys, send, pull, write a cache key, delete exactly the keys read
    function startRound(tab, pullAlways) {
        const b = tab.b;
        if (tab.roundBusy) return;
        const keys = keysIn(tab, 'batch_');
        if (keys.length === 0 && !pullAlways) return;
        stats.rounds++;
        if ([...b.tabs.values()].some(other => other !== tab && other.roundBusy)) stats.twoLeaderRounds++;
        if (!leadsInTruth(tab)) stats.notLeaderRounds++;
        tab.roundBusy = true;
        const items = mergeEntries(keys.map(key => valueIn(tab, key)));
        const since = cursorOf(tab);
        if (mutation === 'delete-before-confirm') keys.forEach(key => write(tab, key, undefined));
        const calls = [];
        const seen = Object.entries(items).map(([key, entry]) => [key, entry.s]);
        if (seen.length > 0) calls.push(() => server.pushSeen(seen));
        for (const [key, entry] of Object.entries(items)) {
            if (entry.mt !== undefined) calls.push(() => server.setMark(key, entry.m, entry.mt, entry.s));
        }
        // focusCheck (dropped 2026-12-01, kept for comparison runs): a round that lost leadership writes nothing.
        const stillLeader = () => !focusCheck || leadsByOwnView(tab);
        const fail = () => {
            stats.failedRounds++;
            b.retryAt = clock.now + random.between(T.retryMin, T.retryMax);
            if (keys.length > 1 && mutation !== 'delete-before-confirm' && stillLeader()) {
                write(tab, newBatchKey(), { items });
                keys.forEach(key => write(tab, key, undefined));
                stats.batchFolds++;
            }
            tab.roundBusy = false;
        };
        const finish = answer => {
            if (!stillLeader()) {
                stats.abortedRounds++;
                tab.roundBusy = false;
                return;
            }
            storeRows(tab, answer);
            if (mutation !== 'delete-before-confirm') keys.forEach(key => write(tab, key, undefined));
            foldCache(tab);
            b.retryAt = 0;
            tab.roundBusy = false;
        };
        const next = index => {
            if (index < calls.length) return request(tab, calls[index], error => (error ? fail() : next(index + 1)));
            request(tab, () => server.pull(since), (error, answer) => (error ? fail() : finish(answer)));
        };
        next(0);
    }

    // ---- tabs and pages
    function scheduleTick(tab) {
        const generation = tab.generation;
        clock.at(visible(tab) ? T.tickVisible : random.between(45, 75) * SECOND, () => {
            if (!tab.alive || tab.generation !== generation) return;
            if (leadsByOwnView(tab) && clock.now >= tab.b.retryAt && keysIn(tab, 'batch_').length > 0) startRound(tab, false);
            scheduleTick(tab);
        });
    }

    function scheduleReload(tab) {
        const generation = tab.generation;
        clock.at(random.between(5, 10) * MINUTE, () => {
            if (!tab.alive || tab.generation !== generation) return;
            stats.reloads++;
            loadPage(tab);
        });
    }

    // O-h: every page pulls at its load; only the leader writes what it pulled.
    function loadPull(tab) {
        const since = cursorOf(tab);
        request(tab, () => server.pull(since), (error, answer) => {
            if (error) return;
            if (!leadsByOwnView(tab)) {
                for (const [key, row] of Object.entries(answer.rows)) tab.memory.set(key, row);
                return;
            }
            storeRows(tab, answer);
            foldCache(tab);
        });
    }

    function loadPage(tab) {
        tab.generation++;
        tab.roundBusy = false;
        tab.memory = new Map();
        tab.copy = new Map([...tab.b.global].map(([key, v]) => [key, { v, version: tab.b.version }]));
        scheduleTick(tab);
        if (tab.kind === 'search') scheduleReload(tab);
        loadPull(tab);
    }

    function focusTab(b, tab) {
        b.focused = tab ? tab.id : null;
        if (tab) {
            tab.focusedAt = clock.now;
            b.tabObjects.set(tab.id, clock.now);
        }
        tabListChanged(b);
        if (tab) startRound(tab, true);
    }

    function openTab(b, { kind, focus }) {
        const tab = {
            id: `t${String(++tabSequence).padStart(5, '0')}`, b, kind, alive: true, generation: 0, copy: new Map(),
            focusedAt: 0, tiled: false, tabList: new Map(b.tabObjects), tabListVersion: b.tabListVersion,
            roundBusy: false, memory: new Map()
        };
        b.tabs.set(tab.id, tab);
        b.tabObjects.set(tab.id, 0);
        loadPage(tab);
        if (focus) focusTab(b, tab);
        else tabListChanged(b);
        return tab;
    }

    function closeTab(tab) {
        const b = tab.b;
        tab.alive = false;
        b.tabs.delete(tab.id);
        b.tabObjects.delete(tab.id);
        stats.closedTabs++;
        if (b.focused !== tab.id) return tabListChanged(b);
        const rest = [...b.tabs.values()];
        if (rest.length > 0 && random.chance(0.8)) return focusTab(b, random.pick(rest));
        focusTab(b, null);
    }

    function restart(b) {
        b.alive = true;
        const count = random.between(1, 4);
        for (let i = 0; i < count; i++) openTab(b, { kind: i === 0 || random.chance(0.7) ? 'search' : 'item', focus: i === 0 });
    }

    // ---- the user
    const minuteOf = b => T.firstMinute + Math.floor((clock.now + b.offset) / MINUTE);

    function scan(tab, count) {
        const b = tab.b;
        const known = knownTo(tab);
        const s = minuteOf(b);
        const items = {};
        for (let i = 0; i < count; i++) {
            const item = `/i${random.between(1, T.itemPool)}`;
            if (!known.has(item)) items[item] = { s };
        }
        const keys = Object.keys(items);
        if (keys.length === 0) return;
        for (const item of keys) {
            b.tracked.add(item);
            truth.seen.set(item, Math.min(truth.seen.get(item) ?? Infinity, s));
        }
        stats.itemsRecorded += keys.length;
        write(tab, newBatchKey(), { items });
    }

    function click(tab) {
        const b = tab.b;
        const known = [...knownTo(tab)];
        const hot = P.hotItems > 0 ? known.filter(item => Number(item.slice(2)) <= P.hotItems) : [];
        const item = hot.length > 0 && random.chance(0.8) ? random.pick(hot)
            : b.recentClicks.length > 0 && random.chance(0.4) ? random.pick(b.recentClicks)
                : known.length > 0 ? random.pick(known) : null;
        if (!item) return;
        const m = viewMark(tab, item) === 'hide' ? 'none' : 'hide';
        const mt = (clock.now + b.offset) * 10 + b.index;
        const s = minuteOf(b);
        b.tracked.add(item);
        truth.seen.set(item, Math.min(truth.seen.get(item) ?? Infinity, s));
        const latest = truth.clicks.get(item);
        if (!latest || mt > latest.mt) truth.clicks.set(item, { m, mt });
        b.recentClicks = [item, ...b.recentClicks.filter(other => other !== item)].slice(0, 5);
        stats.clicks++;
        write(tab, newBatchKey(), { items: { [item]: { s, m, mt } } });
    }

    function userStep(b) {
        clock.at(random.between(300, 2500), () => {
            if (!active) return;
            if (b.alive) {
                const focused = b.tabs.get(b.focused);
                if (focused && random.chance(0.7)) scan(focused, random.between(1, 6));
                if (focused && random.chance(P.clickChance)) click(focused);
                for (const tab of b.tabs.values()) if (tab.tiled && tab.id !== b.focused && random.chance(0.1)) scan(tab, random.between(1, 3));
            }
            userStep(b);
        });
    }

    function lifeStep(b) {
        clock.at(random.between(P.lifeMin, P.lifeMax) * SECOND, () => {
            if (!active) return;
            if (b.alive) {
                const tabs = [...b.tabs.values()];
                const roll = random.next();
                if (roll < 0.5 && tabs.length > 1) focusTab(b, random.pick(tabs.filter(tab => tab.id !== b.focused)));
                else if (roll < 0.6) focusTab(b, null);
                else if (roll < 0.75) openTab(b, { kind: random.chance(0.3) ? 'item' : 'search', focus: random.chance(0.7) });
                else if (roll < 0.9 && tabs.length > 0) closeTab(b.tabs.get(b.focused) || random.pick(tabs));
                else if (tabs.length > 0) {
                    const tab = random.pick(tabs);
                    tab.tiled = !tab.tiled;
                }
                if (b.tabs.size === 0) openTab(b, { kind: 'search', focus: true });
            }
            lifeStep(b);
        });
    }

    function crashStep(b) {
        clock.at(random.between(4, 10) * MINUTE, () => {
            if (!active) return;
            if (b.alive) {
                stats.crashes++;
                for (const tab of b.tabs.values()) tab.alive = false;
                b.tabs.clear();
                b.tabObjects.clear();
                b.focused = null;
                b.alive = false;
                clock.at(random.between(2, 30) * SECOND, () => { if (!b.alive) restart(b); });
            }
            crashStep(b);
        });
    }

    // Short outages (5-60 s) and, one time in five, long ones (5-30 min) that pile up batch keys and folds.
    function offlineStep(b) {
        clock.at(random.between(3, 8) * MINUTE, () => {
            if (!active) return;
            const long = random.chance(0.2);
            b.offlineUntil = clock.now + (long ? random.between(5, 30) * MINUTE : random.between(5, 60) * SECOND);
            stats.offlinePeriods++;
            if (long) stats.longOutages++;
            offlineStep(b);
        });
    }

    // The server is down for everyone for 1-15 min now and then.
    function serverOutageStep() {
        clock.at(random.between(8, 20) * MINUTE, () => {
            if (!active) return;
            serverDownUntil = clock.now + random.between(1, 15) * MINUTE;
            stats.serverOutages++;
            serverOutageStep();
        });
    }

    // ---- run, then a quiet phase in which everything must settle
    for (const b of browsers) {
        restart(b);
        userStep(b);
        lifeStep(b);
        crashStep(b);
        offlineStep(b);
    }
    serverOutageStep();
    clock.runUntil(minutes * MINUTE);
    active = false;
    reliable = true;
    serverDownUntil = 0;
    for (const b of browsers) {
        b.offlineUntil = 0;
        if (!b.alive) restart(b);
        if (b.tabs.size === 0) openTab(b, { kind: 'search', focus: true });
        if (b.focused === null) focusTab(b, [...b.tabs.values()][0]);
    }
    clock.runUntil(clock.now + 2 * MINUTE);
    for (const b of browsers) focusTab(b, b.tabs.get(b.focused));
    clock.runUntil(clock.now + MINUTE);

    // ---- final checks
    for (const b of browsers) {
        const left = [...b.global.keys()].filter(key => key.startsWith('batch_'));
        if (left.length > 0) violate(`${b.name}: ${left.length} batch keys still unsent after the quiet phase`);
    }
    for (const [item, s] of truth.seen) {
        const row = server.rows.get(item);
        if (!row) violate(`server lost ${item}`);
        else if (row.s !== s) violate(`server seen time of ${item} is ${row.s}, first seen ${s}`);
    }
    for (const [item, latest] of truth.clicks) {
        const row = server.rows.get(item);
        if (markName(row?.m) !== markName(latest.m)) violate(`server mark of ${item} is ${row?.m}, latest click ${latest.m}`);
    }
    for (const b of browsers) {
        const values = [...b.global].filter(([key]) => (single ? key === 'cache' : key.startsWith('cache_'))).map(([, value]) => value);
        const local = mergeRows(values);
        const wrong = [...server.rows].filter(([item, row]) => !local[item] || local[item].s !== row.s || markName(local[item].m) !== markName(row.m));
        if (wrong.length > 0) violate(`${b.name}: local cache differs from the server for ${wrong.length} items (first ${wrong[0][0]})`);
    }
    return { violations, stats };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const option = (name, fallback) => {
        const index = process.argv.indexOf(`--${name}`);
        return index > 0 ? process.argv[index + 1] : fallback;
    };
    const seeds = Number(option('seeds', 50));
    const minutes = Number(option('minutes', 30));
    const mutation = option('mutation', null);
    const profile = option('profile', 'normal');
    const browserCount = Number(option('browsers', 2));
    const totals = Object.fromEntries(STAT_KEYS.map(key => [key, 0]));
    let failing = 0;
    for (let seed = 1; seed <= seeds; seed++) {
        const { violations, stats } = runSimulation({ seed, minutes, mutation, profile, browserCount });
        for (const key of STAT_KEYS) totals[key] = key.startsWith('max') ? Math.max(totals[key], stats[key]) : totals[key] + stats[key];
        if (violations.length > 0) {
            failing++;
            if (failing <= 3) console.log(`seed ${seed}: ${violations.slice(0, 3).join(' | ')}`);
        }
    }
    console.log(`${seeds} seeds x ${minutes} min, ${profile}, ${browserCount} browsers${mutation ? `, mutation ${mutation}` : ''}: ${failing} with violations`);
    for (const key of STAT_KEYS) console.log(`  ${key}: ${totals[key]}`);
}
