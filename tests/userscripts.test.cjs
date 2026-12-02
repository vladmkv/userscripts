const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const highlighterName = 'Cross-Market-Seen-Item-Highlighter.user.js';
const selectorName = 'Neokyo-Category-Selector.user.js';
const highlighter = fs.readFileSync(path.join(root, highlighterName), 'utf8');
const selector = fs.readFileSync(path.join(root, selectorName), 'utf8');
const highlighterVersion = /@version\s+(\S+)/.exec(highlighter)[1];

test('both scripts retain identity, parse, and publish stable auto-update URLs', () => {
    for (const [filename, source] of [[highlighterName, highlighter], [selectorName, selector]]) {
        new vm.Script(source);
        for (const key of ['updateURL', 'downloadURL']) {
            assert.ok(source.includes(`// @${key}  `) || source.includes(`// @${key}    `));
            assert.ok(source.includes(`https://raw.githubusercontent.com/vladmkv/userscripts/main/${filename}`));
        }
        assert.ok(source.includes('// @namespace    http://tampermonkey.net'));
    }
    assert.ok(highlighter.includes('// @name         Cross-Market Seen Item Highlighter'));
    assert.ok(highlighter.includes('// @match        *://*.buyee.jp/mercari/item/*'));
});

test('category URLs preserve filters, clear descendants and control pagination', () => {
    const context = { URL, location: new URL('https://neokyo.com/en/search/yahoo') };
    vm.createContext(context);
    vm.runInContext(selector.replace('    start();', '    globalThis.api = { categoryUrl, categoriesMatch, readPath, isYahooSearch };'), context);
    const api = context.api;
    const categories = ['0', '23632', '23764', '23848', '44762'];
    const original = 'https://neokyo.com/en/search/yahoo?page=7&keyword=sony+walkman&max_price=5000&order-tag=end&condition=all&category[level_7]=999';
    const result = api.categoryUrl(original, categories, true);
    for (const [key, value] of [['keyword', 'sony walkman'], ['max_price', '5000'], ['order-tag', 'end'], ['condition', 'all'], ['page', '1']]) {
        assert.equal(result.searchParams.get(key), value);
    }
    assert.equal(result.searchParams.has('category[level_7]'), false);
    assert.equal(api.categoriesMatch(result, categories), true);
    assert.equal(api.categoryUrl(original, categories).searchParams.get('page'), '7');
    assert.deepEqual(Array.from(api.readPath(result)), categories);
    assert.equal(api.categoriesMatch(api.categoryUrl(result.href, []), []), true);
    assert.equal(api.isYahooSearch(new URL('https://neokyo.com/en/search/yahooFleaMarket')), false);
    assert.equal(api.isYahooSearch(new URL('https://other.example/en/search/yahoo')), false);
});

function createCategoryApi(store, fetchImpl) {
    const context = {
        URL,
        Date,
        location: new URL('https://neokyo.com/en/search/yahoo'),
        GM_getValue: (key, fallback) => store[key] ?? fallback,
        GM_setValue: (key, value) => { store[key] = value; },
        fetch: fetchImpl
    };
    vm.createContext(context);
    vm.runInContext(selector.replace('    start();', '    globalThis.api = { getChildren };'), context);
    return context.api;
}

test('category API responses persist across page sessions', async () => {
    const store = {};
    let requests = 0;
    const rows = [{ provider_category_ref: '23632', translation: 'Home appliances', has_children: 1 }];
    const fetchImpl = async () => {
        requests++;
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ level_2: rows }) };
    };
    const firstPageApi = createCategoryApi(store, fetchImpl);
    assert.equal(JSON.stringify(await firstPageApi.getChildren(2, 1)), JSON.stringify(rows));
    const nextPageApi = createCategoryApi(store, fetchImpl);
    assert.equal(JSON.stringify(await nextPageApi.getChildren(2, 1)), JSON.stringify(rows));
    assert.equal(requests, 1);
});

test('category API 429 honors Retry-After and does not retry during cooldown', async () => {
    const store = {};
    let requests = 0;
    const api = createCategoryApi(store, async () => {
        requests++;
        return { ok: false, status: 429, headers: { get: name => name === 'Retry-After' ? '120' : null } };
    });
    await assert.rejects(api.getChildren(2, 1), /rate-limited \(HTTP 429\)/);
    assert.ok(store.neokyo_yahoo_category_retry_after >= Date.now() + 119000);
    const cooledApi = createCategoryApi(store, async () => {
        requests++;
        throw new Error('Should not make another request during the cooldown');
    });
    await assert.rejects(cooledApi.getChildren(2, 1), /Try again in about 2 min/);
    assert.equal(requests, 1);
});

test('stale category cache remains usable during a 429 cooldown', async () => {
    const rows = [{ provider_category_ref: '23632', translation: 'Home appliances', has_children: 1 }];
    const store = {
        neokyo_yahoo_category_cache_v1: { '2:1': { savedAt: 1, rows } },
        neokyo_yahoo_category_retry_after: Date.now() + 60000
    };
    const api = createCategoryApi(store, async () => {
        throw new Error('Cached data should avoid the request');
    });
    assert.equal(JSON.stringify(await api.getChildren(2, 1)), JSON.stringify(rows));
});

function fakeElement(tag) {
    const element = {
        tag, style: {}, attributes: {}, children: [], listeners: {}, textContent: '', clicked: 0,
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(type, listener) { this.listeners[type] = listener; },
        append(...nodes) { this.children.push(...nodes); },
        remove() {},
        click() { this.clicked++; },
        attachShadow() { this.shadowRoot = fakeElement('#shadow'); return this.shadowRoot; }
    };
    return element;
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

function panelText(body) {
    const section = body.children[0].shadowRoot.children.find(node => node.tag === 'section');
    return section.children.filter(node => node.tag === 'p' && !node.hidden).map(node => node.textContent);
}

const MINUTE_MS = 60000;
const DAY_MINUTES = 1440;
const minuteNow = () => Math.floor(Date.now() / MINUTE_MS);
// Storage keys that hold items: cache parts (and the 7.42 cache) and batch keys (and 7.42 queues).
const isCachePart = key => key === 'cache' || key.startsWith('cache_');
const isBatchKey = key => key.startsWith('batch_') || key.startsWith('outbox_');
const isOutboxKey = key => isCachePart(key) || isBatchKey(key);

// Tabs created with the same fakeBrowser share change notifications and list each other in GM_getTabs.
const fakeBrowser = () => ({ members: [] });

// Tampermonkey storage, tab, change-listener, and network fakes shared by the highlighter harnesses.
function fakeGm(storage, writes, options = {}) {
    let tabObject = structuredClone(options.tab ?? {});
    const clipboard = [];
    const listeners = [];
    const browser = options.browser ?? fakeBrowser();
    const member = { id: `tab${browser.members.length + 1}`, listeners, open: true, tab: () => tabObject };
    browser.members.push(member);
    const deliver = (target, key, oldValue, newValue, remote) => {
        target.listeners.filter(listener => listener.key === key)
            .forEach(listener => listener.callback(key, structuredClone(oldValue), structuredClone(newValue), remote));
    };
    const notify = (key, oldValue, newValue) => {
        for (const other of browser.members) if (other.open) deliver(other, key, oldValue, newValue, other !== member);
    };
    const api = {
        GM_getValue: (key, fallback) => structuredClone(storage[key] ?? fallback),
        GM_setValue: (key, value) => {
            writes.push(key);
            const oldValue = storage[key];
            if (options.setValue) options.setValue(key, value, storage);
            else storage[key] = structuredClone(value);
            notify(key, oldValue, storage[key]);
        },
        GM_deleteValue: key => {
            const oldValue = storage[key];
            delete storage[key];
            notify(key, oldValue, undefined);
        },
        GM_listValues: () => Object.keys(storage),
        GM_addValueChangeListener: (key, callback) => listeners.push({ key, callback }),
        GM_getTab: callback => callback(structuredClone(tabObject)),
        GM_saveTab: tab => { tabObject = structuredClone(tab); },
        GM_setClipboard: text => { clipboard.push(text); },
        GM_info: { ...options.gmInfo, script: { version: highlighterVersion, ...options.gmInfo?.script } },
        GM_getTabs: callback => callback(Object.fromEntries(browser.members
            .filter(other => other.open).map(other => [other.id, structuredClone(other.tab())])))
    };
    // Sync requests are POSTs to the server; the update check is a GET of the published file (options.update).
    if (options.server || options.update) {
        api.GM_xmlhttpRequest = details => {
            if (options.update && details.method === 'GET') return options.update.request(details);
            if (options.server) return options.server.request(details);
            details.onerror?.({ error: 'no server' });
            return { abort() {} };
        };
    }
    return {
        api,
        clipboard,
        tab: () => tabObject,
        close() { member.open = false; },
        fromOtherTab(key, value) {
            const oldValue = storage[key];
            if (value === undefined) delete storage[key];
            else storage[key] = structuredClone(value);
            deliver(member, key, oldValue, value, true);
        }
    };
}

// All items of the given keys merged like the script does: the earlier seen time, the mark of the later click.
function mergeItems(storage, keys) {
    const items = {};
    for (const key of keys) {
        for (const [itemKey, entry] of Object.entries(storage[key].items)) {
            const current = items[itemKey];
            if (!current) {
                items[itemKey] = { ...entry };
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

const batchKeys = storage => Object.keys(storage).filter(isBatchKey).sort();
const cacheKeys = storage => Object.keys(storage).filter(isCachePart).sort();
const storedItems = storage => mergeItems(storage, Object.keys(storage).filter(isOutboxKey));
const unsentItems = storage => mergeItems(storage, batchKeys(storage));
const cacheItems = storage => mergeItems(storage, cacheKeys(storage));
const cacheCursor = storage => Math.max(0, ...cacheKeys(storage).map(key => storage[key].cursor ?? 0));
const stored = (storage, id) => storedItems(storage)[`/${id}`];
const batchWrites = result => result.writes.filter(key => key.startsWith('batch_'));
const outbox = items => ({ last: 1, items });
const migrated = extra => ({ seen_storage_migrated_at: 1, ...extra });

function scan(pageUrl, itemUrl, seen, offscreen = false, existingStorage, atBottom = false, options = {}) {
    const location = new URL(pageUrl);
    const id = location.hostname === 'www.ebay.com'
        ? `ebay_${new URL(itemUrl).pathname.split('/').filter(Boolean).at(-1)}`
        : location.hostname === 'zenmarket.jp'
        ? new URL(itemUrl).searchParams.get('itemCode')
        : new URL(itemUrl).pathname.split('/').filter(Boolean).at(-1);
    const storage = existingStorage || {
        buyee_item_registry: seen ? { [id]: 'hide' } : {},
        buyee_item_registry_migrated_origins: [location.origin]
    };
    const wrapper = { style: {} };
    const card = {
        tagName: location.hostname === 'zenmarket.jp' ? 'A' : 'DIV',
        href: itemUrl,
        style: {},
        closest: () => wrapper,
        getBoundingClientRect: () => ({ top: offscreen ? -200 : 100, bottom: offscreen ? -10 : 300 })
    };
    const link = { href: itemUrl, closest: () => card };
    const cardSelectors = [];
    card.querySelector = selector => { cardSelectors.push(selector); return link; };
    card.children = [];
    card.append = (...nodes) => { card.children.push(...nodes); };
    const legacyLocalStorage = {
        buyee_item_registry: 'legacy-copy',
        removeItem(key) { delete this[key]; }
    };
    let tick;
    const timers = [];
    const intervals = [];
    const windowListeners = {};
    const documentListeners = {};
    const events = [];
    let reloads = 0;
    location.reload = () => { reloads++; };
    const writes = [];
    const errors = [];
    const blobs = [];
    const body = fakeElement('body');
    body.innerText = 'Product information';
    const created = [];
    const TestURL = class extends URL {
        static createObjectURL(blob) { blobs.push(blob); return 'blob:test'; }
        static revokeObjectURL() {}
    };
    const gm = fakeGm(storage, writes, options);
    const focus = { value: options.hasFocus ?? true };
    const history = { scrollRestoration: 'auto' };
    const context = {
        URL: TestURL, Blob, location, history,
        console: { info() {}, log() {}, warn() {}, error(...args) { if (!options.allowErrors) throw args.at(-1); errors.push(args); } },
        ...gm.api,
        unsafeWindow: { localStorage: legacyLocalStorage },
        document: {
            title: 'Item results',
            body,
            visibilityState: 'visible',
            hasFocus: () => focus.value,
            addEventListener(type, listener) { (documentListeners[type] ||= []).push(listener); },
            createElement: tag => { const element = fakeElement(tag); created.push(element); return element; },
            createElementNS: (namespace, tag) => fakeElement(tag),
            documentElement: { scrollHeight: atBottom ? 900 : 5000 },
            querySelectorAll: query => {
                if (query.startsWith('a[href*=')) return [link];
                if (query.includes('product-item') || query === '.product-card.auction' || query === 'ul.srp-results > li.s-card'
                    || query.startsWith('#content_inner')) return [card];
                return [];
            }
        },
        window: {
            innerHeight: 900, scrollY: 0, pageYOffset: 0,
            addEventListener(type, listener) { (windowListeners[type] ||= []).push(listener); },
            dispatchEvent(event) { events.push(event); }, confirm: options.confirm, alert: options.alert
        },
        CustomEvent: class {},
        setTimeout: (callback, ms) => timers.push({ callback, ms }),
        clearTimeout: id => { if (id) timers[id - 1] = null; },
        setInterval: (callback, ms) => {
            if (!tick) tick = callback;
            return intervals.push({ callback, ms });
        },
        clearInterval: id => { if (id) intervals[id - 1] = null; }
    };
    if (options.now) context.Date = class extends Date { static now() { return options.now(); } };
    if (options.navigator) context.navigator = options.navigator;
    if (options.random) context.Math = Object.assign(Object.create(Math), { random: options.random });
    vm.runInNewContext(highlighter, context);
    tick();
    const importFile = async (action, text) => {
        findByAction(body, action).listeners.click();
        const input = created.findLast(element => element.tag === 'input');
        assert.equal(input.clicked, 1);
        input.files = [{ size: text.length, text: async () => text }];
        await input.listeners.change();
    };
    const restore = text => importFile('restore', text);
    // The window gets focus (the focus event follows) or loses it to another window or app.
    const gainFocus = () => {
        focus.value = true;
        (windowListeners.focus || []).forEach(listener => listener());
    };
    const loseFocus = () => {
        focus.value = false;
        (windowListeners.blur || []).forEach(listener => listener());
    };
    return {
        card, cardSelectors, wrapper, link, storage, legacyLocalStorage, id, tick, document: context.document, body, writes, errors, events, blobs, restore,
        timers, intervals, windowListeners, documentListeners, reloads: () => reloads, tab: gm.tab, fromOtherTab: gm.fromOtherTab,
        gm: gm.api, close: gm.close, clipboard: gm.clipboard, gainFocus, loseFocus, history
    };
}

// Sync harness: a fake Supabase (supabase/schema.sql in PGlite) behind GM_xmlhttpRequest, and several
// script instances ("tabs") sharing one storage.
async function newServer(t, options) {
    const { createFakeSupabase } = await import('./supabase-fake.mjs');
    const server = await createFakeSupabase(options);
    t.after(() => server.close());
    return server;
}

const request = (gm, details) => new Promise((resolve, reject) =>
    gm.GM_xmlhttpRequest({ ...details, onload: resolve, onerror: reject, ontimeout: reject }));

const authRequest = async (gm, server, grant, body) => {
    const response = await request(gm, {
        method: 'POST', url: `${server.url}/auth/v1/token?grant_type=${grant}`,
        headers: { apikey: server.key, 'Content-Type': 'application/json' }, data: JSON.stringify(body)
    });
    return { status: response.status, body: JSON.parse(response.responseText) };
};

const rpc = async (gm, server, token, name, args = {}, apikey = server.key) => {
    const headers = { 'Content-Type': 'application/json' };
    if (apikey) headers.apikey = apikey;
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await request(gm, { method: 'POST', url: `${server.url}/rest/v1/rpc/${name}`, headers, data: JSON.stringify(args) });
    return { status: response.status, body: JSON.parse(response.responseText), headers: response.responseHeaders };
};

const serverKeys = async server =>
    (await server.db.query('select key from public.sync_item order by key')).rows.map(row => row.key);

const EBAY_SEARCH = 'https://www.ebay.com/sch/293/i.html?_nkw=sony+watchman&_pgn=3';
const EBAY_ITEM = 'https://www.ebay.com/itm/267830127486';

test('fake Supabase signs in, refreshes with single-use tokens, and rejects bad or expired credentials', async t => {
    const clock = { ms: Date.now() };
    const server = await newServer(t, { now: () => clock.ms });
    const gm = fakeGm({}, [], { server }).api;
    const wrong = await authRequest(gm, server, 'password', { email: server.email, password: 'nope' });
    assert.equal(wrong.status, 400);
    const signedIn = await authRequest(gm, server, 'password', { email: server.email, password: server.password });
    assert.equal(signedIn.status, 200);
    assert.ok(signedIn.body.access_token && signedIn.body.refresh_token);
    assert.equal(signedIn.body.expires_at, Math.floor(clock.ms / 1000) + 3600);
    assert.equal((await rpc(gm, server, signedIn.body.access_token, 'pull', { since: 0 })).status, 200);
    const refreshed = await authRequest(gm, server, 'refresh_token', { refresh_token: signedIn.body.refresh_token });
    assert.equal(refreshed.status, 200);
    assert.notEqual(refreshed.body.refresh_token, signedIn.body.refresh_token);
    const reused = await authRequest(gm, server, 'refresh_token', { refresh_token: signedIn.body.refresh_token });
    assert.equal(reused.status, 400, 'a refresh token works once');
    assert.equal((await rpc(gm, server, refreshed.body.access_token, 'pull', { since: 0 }, '')).status, 401, 'no apikey');
    clock.ms += 3601 * 1000;
    assert.equal((await rpc(gm, server, refreshed.body.access_token, 'pull', { since: 0 })).status, 401, 'expired token');
});

test('fake Supabase serves the schema.sql functions and denies the anonymous role', async t => {
    const server = await newServer(t);
    const gm = fakeGm({}, [], { server }).api;
    const token = server.session().access_token;
    const minute = Math.floor(Date.now() / MINUTE_MS);
    const pushed = await rpc(gm, server, token, 'push_seen', { entries: { '/h1': minute, '/h2': minute } });
    assert.equal(pushed.status, 200);
    assert.equal(typeof pushed.body, 'number');
    assert.match(pushed.headers, /^date: \w{3}, \d\d \w{3} \d{4} [\d:]{8} GMT/im, 'the Date header feeds the clock check');
    const click = Date.now();
    const marked = await rpc(gm, server, token, 'set_mark', { item_key: '/h1', new_mark: 'hide', click_time: click });
    assert.ok(marked.body > pushed.body);
    assert.equal((await rpc(gm, server, token, 'set_mark', { item_key: '/h1', new_mark: 'hide', click_time: click })).body, null);
    const pulled = await rpc(gm, server, token, 'pull', { since: 0 });
    assert.deepEqual(Object.keys(pulled.body.items).sort(), ['/h1', '/h2']);
    assert.equal((await rpc(gm, server, '', 'push_seen', { entries: { '/h3': minute } })).status, 401);
    assert.deepEqual(await serverKeys(server), ['/h1', '/h2']);
    assert.equal((await rpc(gm, server, '', 'keep_alive')).status, 200);
    assert.equal((await rpc(gm, server, token, 'no_such_function')).status, 404);
});

test('fake Supabase can lose the network before or after the server handles a request', async t => {
    const server = await newServer(t);
    const gm = fakeGm({}, [], { server }).api;
    const token = server.session().access_token;
    const minute = Math.floor(Date.now() / MINUTE_MS);
    server.offline = true;
    await assert.rejects(rpc(gm, server, token, 'push_seen', { entries: { '/n1': minute } }));
    assert.deepEqual(await serverKeys(server), [], 'an offline request never arrives');
    server.offline = false;
    server.loseResponses = true;
    await assert.rejects(rpc(gm, server, token, 'push_seen', { entries: { '/n1': minute } }));
    assert.deepEqual(await serverKeys(server), ['/n1'], 'a lost response was still handled');
    assert.equal(server.requests.length, 1, 'only requests that arrived are logged');
    server.loseResponses = false;
    assert.equal((await rpc(gm, server, token, 'push_seen', { entries: { '/n1': minute } })).status, 200);
    assert.equal(server.requests.at(-1).name, 'push_seen');
});

test('tabs of one browser share storage, notify each other as remote, and list open tabs', () => {
    const browser = fakeBrowser();
    const storage = {};
    const first = fakeGm(storage, [], { browser });
    const second = fakeGm(storage, [], { browser });
    const heard = [];
    first.api.GM_addValueChangeListener('k', (key, oldValue, newValue, remote) => heard.push(['first', newValue, remote]));
    second.api.GM_addValueChangeListener('k', (key, oldValue, newValue, remote) => heard.push(['second', newValue, remote]));
    first.api.GM_setValue('k', 1);
    assert.deepEqual(heard, [['first', 1, false], ['second', 1, true]]);
    first.api.GM_saveTab({ seenTabId: 'abc' });
    let tabs;
    second.api.GM_getTabs(all => { tabs = all; });
    assert.equal(Object.keys(tabs).length, 2);
    assert.ok(Object.values(tabs).some(tab => tab.seenTabId === 'abc'));
    first.close();
    second.api.GM_getTabs(all => { tabs = all; });
    assert.equal(Object.keys(tabs).length, 1, 'a closed tab disappears from GM_getTabs');
    heard.length = 0;
    second.api.GM_setValue('k', 2);
    assert.deepEqual(heard, [['second', 2, false]], 'a closed tab hears nothing');
});

test('a script instance gets the browser and the server from the harness', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const first = scan(EBAY_SEARCH, EBAY_ITEM, false, true, migrated(), false, { browser, server });
    const second = scan(EBAY_SEARCH, EBAY_ITEM, false, false, first.storage, false, { browser, server });
    assert.ok(first.tab().seenTabId);
    assert.notEqual(first.tab().seenTabId, second.tab().seenTabId);
    let tabs;
    first.gm.GM_getTabs(all => { tabs = all; });
    assert.equal(Object.keys(tabs).length, 2);
    const minute = Math.floor(Date.now() / MINUTE_MS);
    const entries = Object.fromEntries(Object.entries(unsentItems(first.storage)).map(([key, entry]) => [key, entry.s]));
    assert.ok(entries[`/${first.id}`] >= minute - 1);
    const pushed = await rpc(first.gm, server, server.session().access_token, 'push_seen', { entries });
    assert.equal(pushed.status, 200);
    assert.deepEqual(await serverKeys(server), [`/${first.id}`]);
    first.close();
    second.gm.GM_getTabs(all => { tabs = all; });
    assert.equal(Object.keys(tabs).length, 1);
});

const SYNC_TICK_MS = 3000;
const syncStorage = (server, extra) =>
    migrated({ sync_url: server.url, sync_publishable_key: server.key, sync_session: server.session(), ...extra });
const syncTicks = result => pendingIntervals(result, 'syncTick');
// Fires the 3 s sync tick of a tab and waits until every request it started is answered.
async function sendNow(result, server) {
    syncTicks(result)[0].callback();
    await server.idle();
}
// Opens a tab, waits for its load-time pull, and clears the request log so tests see only what they trigger.
async function syncScan(server, storage, options = {}) {
    const tab = scan(neokyoUrl, neokyoItem('m42470092884'), false, true, storage, false, { browser: fakeBrowser(), server, ...options });
    await server.idle();
    server.requests.length = 0;
    return tab;
}

test('S1 one tab: an encountered item is sent at the next tick and still hidden after a reload', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const storage = syncStorage(server);
    const tab = scan(EBAY_SEARCH, EBAY_ITEM, false, true, storage, false, { browser, server });
    await server.idle();
    assert.ok(stored(storage, tab.id));
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), [`/${tab.id}`]);
    const reloaded = scan(EBAY_SEARCH, EBAY_ITEM, false, false, storage, false, { browser, server, tab: tab.tab() });
    assert.equal(reloaded.card.style.display, 'none');
});

test('round: the leader sends the batch keys at its 3 s tick, writes the pulled rows as a cache part, then deletes the keys it read', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    assert.equal(batchKeys(storage).length, 1);
    assert.equal(syncTicks(tab)[0].ms, SYNC_TICK_MS);
    assert.equal(server.requests.length, 0, 'nothing is sent before the tick');
    assert.deepEqual(cacheKeys(storage), [], 'an empty pull at load writes no cache part');
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884']);
    assert.deepEqual(server.requests.map(request => request.name), ['push_seen', 'pull']);
    const [push, pull] = server.requests;
    assert.ok(push.args.entries['/m42470092884'] >= minuteNow() - 1);
    assert.deepEqual(pull.args, { since: 0 });
    assert.deepEqual(batchKeys(storage), [], 'the confirmed batch key is deleted');
    const [part] = cacheKeys(storage);
    assert.match(part, /^cache_\d{9}_\w+$/);
    assert.equal(part.slice(6, 15), String(storage[part].cursor).padStart(9, '0'));
    assert.equal(storage[part].database, await databaseId(server));
    assert.deepEqual(Object.keys(storage[part].items), ['/m42470092884']);
    assert.ok(storage.sync_last_ok_at > 0);
    assert.equal(storage.sync_last_error, undefined);
    server.requests.length = 0;
    await sendNow(tab, server);
    assert.deepEqual(server.requests, [], 'without batch keys a tick sends nothing');
});

test('round: a hide click goes out as set_mark with its click time, an unmark as a null mark', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    clickEye(tab);
    await sendNow(tab, server);
    clickEye(tab);
    await sendNow(tab, server);
    const marks = server.requests.filter(request => request.name === 'set_mark');
    assert.deepEqual(marks.map(({ args }) => ({ item_key: args.item_key, new_mark: args.new_mark })), [
        { item_key: '/m42470092884', new_mark: 'hide' },
        { item_key: '/m42470092884', new_mark: null }
    ]);
    assert.ok(marks.every(({ args }) => Number.isInteger(args.click_time) && args.click_time > Date.now() - 60000));
    assert.ok(marks[1].args.click_time > marks[0].args.click_time);
    assert.equal((await server.db.query(`select mark from public.sync_item where key = '/m42470092884'`)).rows[0].mark, null);
    assert.deepEqual(batchKeys(storage), []);
    assert.equal(cacheItems(storage)['/m42470092884'].m, 'none', 'a removed mark keeps its click time in the cache');
});

test('round: a batch key written while the round waits for the server is kept and goes in the next round', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    syncTicks(tab)[0].callback();
    clickEye(tab);
    await server.idle();
    assert.equal(batchKeys(storage).length, 1, 'only the key read by the round was deleted');
    assert.equal(unsentItems(storage)['/m42470092884'].m, 'hide', 'the click is not lost');
    await sendNow(tab, server);
    assert.deepEqual(batchKeys(storage), []);
    assert.equal((await server.db.query(`select mark from public.sync_item`)).rows[0].mark, 'hide');
});

test('round: a failed round deletes nothing, records the error, and retries after a new random 10-20 s each time', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const clock = { ms: Date.now() };
    const random = { value: 0 };
    const tab = await syncScan(server, storage, { now: () => clock.ms, random: () => random.value });
    const [key] = batchKeys(storage);
    server.offline = true;
    await sendNow(tab, server);
    assert.deepEqual(batchKeys(storage), [key]);
    assert.match(storage.sync_last_error, /network/i);
    assert.equal(storage.sync_retry_at, clock.ms + 10000);
    server.offline = false;
    clock.ms += 9000;
    await sendNow(tab, server);
    assert.deepEqual(server.requests, [], 'no round before the retry time');
    clock.ms += 1000;
    random.value = 0.999999;
    server.offline = true;
    await sendNow(tab, server);
    assert.equal(storage.sync_retry_at, clock.ms + 20000, 'the second failure draws a new delay');
    server.offline = false;
    clock.ms += 20000;
    await sendNow(tab, server);
    assert.deepEqual(batchKeys(storage), []);
    assert.equal(storage.sync_last_error, undefined);
    assert.equal(storage.sync_retry_at, undefined);
    assert.deepEqual(await serverKeys(server), ['/m42470092884']);
});

test('round: a failure folds the keys it read into one new key and deletes them; the next round sends every entry', async t => {
    const server = await newServer(t);
    const now = minuteNow();
    const old = Object.fromEntries(Array.from({ length: 200 }, (value, index) => [`batch_${1000 + index}_k${index}`, { items: { [`/f${index}`]: { s: now } } }]));
    const storage = syncStorage(server, old);
    const clock = { ms: Date.now() };
    const tab = await syncScan(server, storage, { now: () => clock.ms });
    server.offline = true;
    await sendNow(tab, server);
    const keys = batchKeys(storage);
    assert.equal(keys.length, 1, '201 keys became one');
    assert.ok(!Object.hasOwn(old, keys[0]), 'the fold wrote a new key');
    assert.equal(Object.keys(storage[keys[0]].items).length, 201);
    server.offline = false;
    clock.ms += 20000;
    await sendNow(tab, server);
    assert.equal((await serverKeys(server)).length, 201);
    assert.deepEqual(batchKeys(storage), []);
});

test('round: a fold whose write fails keeps every key it read', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server, { batch_1_a: { items: { '/a': { s: minuteNow() } } } });
    const tab = await syncScan(server, storage, {
        allowErrors: true,
        setValue(key, value, target) {
            if (key.startsWith('batch_') && Object.keys(value.items).length > 1) throw new Error('quota exceeded');
            target[key] = structuredClone(value);
        }
    });
    server.offline = true;
    await sendNow(tab, server);
    assert.equal(batchKeys(storage).length, 2);
    assert.deepEqual(Object.keys(unsentItems(storage)).sort(), ['/a', '/m42470092884']);
    assert.match(storage.sync_last_error, /network/i);
});

test('round: a server error (5xx) is retried after 10-20 s, a 429 (too many requests) after 60 s', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const clock = { ms: Date.now() };
    const tab = await syncScan(server, storage, { now: () => clock.ms, random: () => 0.5 });
    server.failStatus = 503;
    await sendNow(tab, server);
    assert.match(storage.sync_last_error, /HTTP 503/);
    assert.equal(storage.sync_retry_at, clock.ms + 15000);
    clock.ms += 15000;
    server.failStatus = 429;
    await sendNow(tab, server);
    assert.match(storage.sync_last_error, /HTTP 429/);
    assert.equal(storage.sync_retry_at, clock.ms + 60000);
});

test('round: the online event runs a round at once in the leader, before the retry time', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage, { random: () => 0.5 });
    server.offline = true;
    await sendNow(tab, server);
    assert.ok(storage.sync_retry_at > Date.now());
    server.offline = false;
    tab.windowListeners.online.forEach(listener => listener());
    await server.idle();
    assert.deepEqual(await serverKeys(server), ['/m42470092884']);
    assert.deepEqual(batchKeys(storage), []);
    assert.equal(storage.sync_retry_at, undefined);
});

test('round: requests have a 30 s timeout and a timeout counts as a failed round', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    server.timeoutResponses = true;
    await sendNow(tab, server);
    assert.equal(server.requests[0].timeout, 30000);
    assert.match(storage.sync_last_error, /timed out/i);
    assert.ok(unsentItems(storage)['/m42470092884']);
});

test('round: without setup nothing is sent and the batch keys stay', async t => {
    const server = await newServer(t);
    const storage = migrated();
    const tab = await syncScan(server, storage);
    await sendNow(tab, server);
    assert.equal(server.requests.length, 0);
    assert.ok(unsentItems(storage)['/m42470092884']);
});

test('round: an expired session is refreshed once and the new session is shared by other tabs', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const browser = fakeBrowser();
    const first = await syncScan(server, storage, { browser });
    const second = await syncScan(server, storage, { browser });
    storage.sync_session = { ...storage.sync_session, expires_at: 1 };
    await sendNow(first, server);
    assert.ok(storage.sync_session.expires_at > Math.floor(Date.now() / 1000));
    clickEye(second);
    await sendNow(second, server);
    assert.equal(server.requests.filter(request => request.name === 'auth:refresh_token').length, 1);
    assert.equal(server.requests.filter(request => request.name === 'set_mark').length, 1);
    assert.deepEqual(await serverKeys(server), ['/m42470092884']);
});

test('round: a token the server rejects is refreshed and the request is repeated once', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    storage.sync_session = { ...storage.sync_session, access_token: 'revoked' };
    await sendNow(tab, server);
    assert.deepEqual(server.requests.map(request => request.name), ['push_seen', 'auth:refresh_token', 'push_seen', 'pull']);
    assert.deepEqual(await serverKeys(server), ['/m42470092884']);
});

test('round: a session that cannot be refreshed stops sending until a new batch key is written', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    storage.sync_session = { access_token: 'a', refresh_token: 'unknown', expires_at: 1 };
    await sendNow(tab, server);
    assert.match(storage.sync_last_error, /sign in/i);
    assert.ok(unsentItems(storage)['/m42470092884']);
    assert.equal(storage.sync_retry_at, undefined, 'no retry is scheduled');
    server.requests.length = 0;
    await sendNow(tab, server);
    assert.deepEqual(server.requests, [], 'the same keys are not tried again');
    clickEye(tab);
    await sendNow(tab, server);
    assert.deepEqual(server.requests.map(request => request.name), ['auth:refresh_token']);
});

test('round: a 7.42 queue left in storage is sent like a batch key, in chunks of 5,000 entries, and deleted', async t => {
    const server = await newServer(t);
    const now = minuteNow();
    const items = Object.fromEntries(Array.from({ length: 5001 }, (value, index) => [`/bulk${index}`, { s: now }]));
    const storage = syncStorage(server, { outbox_mine: outbox(items) });
    const tab = await syncScan(server, storage);
    await sendNow(tab, server);
    const pushes = server.requests.filter(request => request.name === 'push_seen');
    assert.deepEqual(pushes.map(request => Object.keys(request.args.entries).length), [5000, 2], '5,001 stored plus this page\'s own item');
    assert.equal((await serverKeys(server)).length, 5002);
    assert.equal(storage.outbox_mine, undefined);
});

const MARKED_ITEM = 'm42470092884';
async function seedServer(server, entries, marks = {}) {
    const gm = fakeGm({}, [], { server }).api;
    const token = server.session().access_token;
    await rpc(gm, server, token, 'push_seen', { entries });
    for (const [key, mark] of Object.entries(marks)) await rpc(gm, server, token, 'set_mark', { item_key: key, new_mark: mark, click_time: Date.now() });
    server.requests.length = 0;
}
const pullRequests = server => server.requests.filter(request => request.name === 'pull');
const databaseId = async server => (await server.db.query('select id from public.sync_meta')).rows[0].id;
const ANOTHER_DATABASE = /belongs to another database/;
const closedOutbox = (items, extra = {}) => ({ last: Date.now() - 120000, base: 0, items, ...extra });

test('pull at load: the leader writes the server items as a cache part with the cursor and hides the card without a reload', async t => {
    const server = await newServer(t);
    await seedServer(server, { [`/${MARKED_ITEM}`]: minuteNow() - 60, '/other': minuteNow() - 400 * DAY_MINUTES });
    const storage = syncStorage(server);
    const tab = scan(neokyoUrl, neokyoItem(MARKED_ITEM), false, false, storage, false, { browser: fakeBrowser(), server });
    assert.equal(tab.wrapper.style.display, undefined, 'the card is shown until the answer arrives');
    await server.idle();
    assert.deepEqual(pullRequests(server).map(request => request.args), [{ since: 0 }]);
    assert.equal(cacheKeys(storage).length, 1);
    assert.deepEqual(Object.keys(cacheItems(storage)).sort(), [`/${MARKED_ITEM}`, '/other']);
    assert.ok(cacheCursor(storage) > 0);
    assert.deepEqual(server.requests.map(request => request.name), ['pull'], 'the load pull sends nothing');
    tab.tick();
    assert.equal(tab.wrapper.style.display, 'none');
    assert.equal(panelText(tab.body)[0], 'Stored items: 2');
});

test('pull at load: the next load asks only for changes since the highest cursor of the cache parts', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/first': minuteNow() - 60 });
    const storage = syncStorage(server);
    const browser = fakeBrowser();
    scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, server });
    await server.idle();
    const cursor = cacheCursor(storage);
    await seedServer(server, { '/second': minuteNow() - 30 });
    scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, server });
    await server.idle();
    assert.deepEqual(pullRequests(server).map(request => request.args), [{ since: cursor }]);
    assert.equal(cacheKeys(storage).length, 2, 'each pull writes a new part');
    assert.deepEqual(Object.keys(cacheItems(storage)).sort(), ['/first', '/second']);
    assert.ok(cacheCursor(storage) > cursor);
    scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, server });
    await server.idle();
    assert.equal(cacheKeys(storage).length, 2, 'a pull without rows writes nothing');
});

test('pull at load: a mark removed on another PC is removed from the view and the page', async t => {
    const server = await newServer(t);
    await seedServer(server, { [`/${MARKED_ITEM}`]: minuteNow() - 60 }, { [`/${MARKED_ITEM}`]: 'hide' });
    const storage = syncStorage(server);
    const browser = fakeBrowser();
    const first = scan(neokyoUrl, neokyoItem(MARKED_ITEM), false, false, storage, false, { browser, server });
    await server.idle();
    assert.equal(cacheItems(storage)[`/${MARKED_ITEM}`].m, 'hide');
    assert.equal(first.card.style.border, undefined);
    const gm = fakeGm({}, [], { server }).api;
    await rpc(gm, server, server.session().access_token, 'set_mark', { item_key: `/${MARKED_ITEM}`, new_mark: null, click_time: Date.now() + 1 });
    const second = scan(neokyoUrl, neokyoItem(MARKED_ITEM), false, false, storage, false, { browser, server });
    findByAction(second.body, 'toggle-hidden').listeners.click();
    assert.equal(second.card.style.border, MARKED_BORDER, 'marked until the answer arrives');
    await server.idle();
    second.tick();
    assert.equal(cacheItems(storage)[`/${MARKED_ITEM}`].m, 'none');
    assert.equal(second.card.style.border, SEEN_BORDER);
});

test('pull at load: an item this tab already met during the visit stays visible', async t => {
    const server = await newServer(t);
    await seedServer(server, { [`/${MARKED_ITEM}`]: minuteNow() - 60 });
    const tab = scan(neokyoUrl, neokyoItem(MARKED_ITEM), false, true, syncStorage(server), false, { browser: fakeBrowser(), server });
    await server.idle();
    tab.tick();
    assert.equal(tab.wrapper.style.display, undefined);
    assert.equal(tab.card.style.border, SEEN_BORDER);
});

test('pull at load: a cursor that went backwards means the server was reset; the cache is left alone', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/only': minuteNow() - 60 });
    const part = { cursor: 999, database: await databaseId(server), items: { '/kept': { s: minuteNow() } } };
    const storage = syncStorage(server, { cache_000000999_a: structuredClone(part) });
    scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser: fakeBrowser(), server });
    await server.idle();
    assert.deepEqual(cacheKeys(storage), ['cache_000000999_a']);
    assert.deepEqual(storage.cache_000000999_a, part);
    assert.match(storage.sync_last_error, /reset/i);
});

test('database id: every cache part remembers the id of the database it was pulled from', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/only': minuteNow() - 60 });
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    clickEye(tab);
    await sendNow(tab, server);
    assert.equal(cacheKeys(storage).length, 2);
    const id = await databaseId(server);
    assert.deepEqual(cacheKeys(storage).map(key => storage[key].database), [id, id]);
});

test('database id: a cache from an older version (cursor above 0, no id) pauses sync and nothing is sent', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/only': minuteNow() - 60 });
    const cache = { last: 1, cursor: 1, items: { '/kept': { s: minuteNow() } } };
    const storage = syncStorage(server, { cache: structuredClone(cache) });
    const tab = await syncScan(server, storage);
    assert.match(storage.sync_last_error, /^Pull failed: This browser's data belongs to another database/);
    assert.match(storage.sync_paused, ANOTHER_DATABASE);
    assert.deepEqual(storage.cache, cache, 'the cache is left alone');
    assert.deepEqual(cacheKeys(storage), ['cache']);
    tab.tick();
    assert.match(syncStatus(tab), ANOTHER_DATABASE);
    await sendNow(tab, server);
    assert.deepEqual(server.requests.map(request => request.name), [], 'nothing is sent');
    assert.ok(unsentItems(storage)['/m42470092884'], 'the entry stays in its batch key');
});

test('database id: a cache from another database pauses sync; with no cache it works, and an empty cache is no obstacle', async t => {
    const db1 = await newServer(t, { url: 'https://db1.supabase.co' });
    const db2 = await newServer(t, { url: 'https://db2.supabase.co' });
    const network = fakeNetwork(db1, db2);
    await seedServer(db1, { '/one': minuteNow() - 60 });
    const x = offlineBrowser(network, 'mx');
    await signInThroughPanel(visit(x.storage, x.browser, network, 'mx3'), db1, network);
    const db1Id = await databaseId(db1);
    assert.ok(cacheKeys(x.storage).every(key => x.storage[key].database === db1Id));

    const switched = visit(x.storage, x.browser, network, 'mx4');
    await signInThroughPanel(switched, db2, network);
    assert.match(x.storage.sync_paused, ANOTHER_DATABASE);
    assert.deepEqual(await serverRows(db2), {}, 'nothing from database 1 reaches database 2');
    assert.ok(cacheKeys(x.storage).every(key => x.storage[key].database === db1Id), 'the cache is untouched');

    for (const key of Object.keys(x.storage)) if (isOutboxKey(key)) delete x.storage[key];
    visit(x.storage, x.browser, network, 'mx5');
    await network.idle();
    assert.equal(x.storage.sync_paused, undefined);
    assert.equal(x.storage.sync_last_error, undefined);

    const empty = await newServer(t, { url: 'https://db3.supabase.co' });
    const storage = syncStorage(empty, { cache_000000000_a: { cursor: 0, database: db1Id, items: {} } });
    const tab = await syncScan(empty, storage);
    assert.equal(storage.sync_paused, undefined, 'a part with cursor 0 and no items holds nothing from a database');
    await sendNow(tab, empty);
    assert.deepEqual(await serverKeys(empty), ['/m42470092884']);
});

test('database id: the load pull runs before anything is sent, so a mismatch pauses sync before a send', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server, { cache: { last: 1, cursor: 1, items: {} } });
    const tab = scan(neokyoUrl, neokyoItem('m42470092884'), false, true, storage, false, { browser: fakeBrowser(), server });
    syncTicks(tab)[0].callback();
    await server.idle();
    await sendNow(tab, server);
    assert.deepEqual(server.requests.map(request => request.name), ['pull'], 'only the pull went out');
    assert.ok(unsentItems(storage)['/m42470092884']);
});

test('database id: a cache part that holds only sent items (cursor 0) from another database pauses sync too', async t => {
    const server = await newServer(t);
    const other = '00000000-0000-4000-8000-000000000001';
    const cache = { last: 1, cursor: 0, database: other, items: { '/kept': { s: minuteNow() } } };
    const storage = syncStorage(server, { cache: structuredClone(cache) });
    await syncScan(server, storage);
    assert.match(storage.sync_paused, ANOTHER_DATABASE);
    assert.deepEqual(storage.cache, cache);
});

test('database id: an answer without a database id is an error that names schema.sql', async t => {
    const server = await newServer(t);
    server.omitDatabase = true;
    await seedServer(server, { '/only': minuteNow() - 60 });
    const storage = syncStorage(server);
    await syncScan(server, storage);
    assert.match(storage.sync_last_error, /^Pull failed: .*schema\.sql/);
    assert.deepEqual(cacheKeys(storage), []);
});

test('pull at load: a failed pull keeps the cache, records the error, and a later successful pull clears it', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/only': minuteNow() - 60 });
    const storage = syncStorage(server, { cache_000000000_a: { cursor: 0, database: await databaseId(server), items: { '/kept': { s: minuteNow() } } } });
    const browser = fakeBrowser();
    server.offline = true;
    scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, server });
    await server.idle();
    assert.deepEqual(Object.keys(cacheItems(storage)), ['/kept']);
    assert.match(storage.sync_last_error, /pull failed.*network/i);
    server.offline = false;
    scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, server });
    await server.idle();
    assert.equal(storage.sync_last_error, undefined);
    assert.deepEqual(Object.keys(cacheItems(storage)).sort(), ['/kept', '/only']);
});

test('pull at load: nothing is requested without setup', async t => {
    const server = await newServer(t);
    scan(neokyoUrl, neokyoItem('m1'), false, false, migrated(), false, { browser: fakeBrowser(), server });
    await server.idle();
    assert.equal(server.requests.length, 0);
});

test('7.42 keys: the cache is read as a cache part, the queues are sent by the leader and deleted', async t => {
    const server = await newServer(t);
    const now = minuteNow();
    const storage = syncStorage(server, {
        cache: { last: 1, cursor: 0, database: await databaseId(server), items: { '/c1': { s: now - 10, m: 'hide' } } },
        outbox_gone: closedOutbox({ '/g1': { s: now }, '/g2': { s: now } })
    });
    const tab = await syncScan(server, storage);
    tab.tick();
    assert.equal(panelText(tab.body)[0], 'Stored items: 4');
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), ['/g1', '/g2', '/m42470092884']);
    assert.equal(storage.outbox_gone, undefined);
    assert.equal(storage.cache.items['/c1'].m, 'hide', 'the 7.42 cache stays until a cache fold');
    assert.ok(cacheItems(storage)['/g1']);
});

test('7.42 keys: queued marks are sent with their click times, so a newer click on the server wins', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/x': minuteNow() - 60 }, { '/x': 'hide' });
    const now = minuteNow();
    const older = Date.now() - 60000;
    const storage = syncStorage(server, {
        outbox_gone: closedOutbox({ '/x': { s: now, m: 'none', mt: older }, '/y': { s: now, m: 'hide', mt: older } })
    });
    const tab = await syncScan(server, storage);
    await sendNow(tab, server);
    const marks = server.requests.filter(request => request.name === 'set_mark');
    assert.deepEqual(marks.map(request => request.args.click_time), [older, older]);
    const rows = (await server.db.query(`select key, mark from public.sync_item where key in ('/x', '/y') order by key`)).rows;
    assert.deepEqual(rows, [{ key: '/x', mark: 'hide' }, { key: '/y', mark: 'hide' }], 'the stale unmark of /x was dropped');
    assert.equal(storage.outbox_gone, undefined);
});

test('cache fold: above 8 parts the leader writes their union as one part first, then deletes them', async t => {
    const server = await newServer(t);
    for (let change = 1; change <= 7; change++) await seedServer(server, { [`/s${change}`]: minuteNow() - 60 });
    const id = await databaseId(server);
    const now = minuteNow();
    const parts = Object.fromEntries(Array.from({ length: 8 }, (value, index) => [`cache_${String(index).padStart(9, '0')}_p`,
        { cursor: index, database: id, items: { [`/p${index}`]: { s: now - index }, '/shared': { s: now - index, m: index % 2 ? 'hide' : 'none', mt: 1000 + index } } }]));
    const storage = syncStorage(server, parts);
    const tab = await syncScan(server, storage);
    assert.equal(cacheKeys(storage).length, 8, 'eight parts are not folded');
    const before = cacheItems(storage);
    const writes = tab.writes.length;
    await sendNow(tab, server);
    const keys = cacheKeys(storage);
    assert.equal(keys.length, 1);
    const folded = storage[keys[0]];
    assert.ok(folded.cursor > 7);
    assert.equal(folded.database, id);
    assert.deepEqual(folded.items['/shared'], { s: now - 7, m: 'hide', mt: 1007 }, 'the first seen time and the latest click');
    for (const key of Object.keys(before)) assert.ok(folded.items[key], key);
    assert.ok(folded.items['/m42470092884']);
    const newWrites = tab.writes.slice(writes).filter(isCachePart);
    assert.equal(newWrites.length, 2, 'the round part, then the fold');
    assert.equal(newWrites[1], keys[0]);
});

test('cache fold: a fold whose write fails deletes no part, and the round still counts as sent', async t => {
    const server = await newServer(t);
    for (let change = 1; change <= 8; change++) await seedServer(server, { [`/s${change}`]: minuteNow() - 60 });
    const storage = syncStorage(server);
    const browser = fakeBrowser();
    for (let index = 0; index < 8; index++) {
        scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, server });
        await server.idle();
        await seedServer(server, { [`/t${index}`]: minuteNow() - 30 });
    }
    assert.equal(cacheKeys(storage).length, 8);
    const before = cacheItems(storage);
    const tab = await syncScan(server, storage, {
        browser,
        allowErrors: true,
        setValue(key, value, target) {
            if (key.startsWith('cache_') && Object.keys(value.items).length > 2) throw new Error('quota exceeded');
            target[key] = structuredClone(value);
        }
    });
    assert.equal(cacheKeys(storage).length, 9, 'the load part was written, the fold failed');
    await sendNow(tab, server);
    assert.equal(cacheKeys(storage).length, 10);
    for (const key of Object.keys(before)) assert.ok(cacheItems(storage)[key], key);
    assert.deepEqual(batchKeys(storage), []);
    assert.equal(storage.sync_last_error, undefined);
    assert.ok(tab.errors.length > 0);
});

test('local fold: without a server the leader folds more than 50 batch keys into one, and leaves 50 alone', async t => {
    const now = minuteNow();
    const keys = count => Object.fromEntries(Array.from({ length: count }, (value, index) => [`batch_${1000 + index}_k${index}`, { items: { [`/f${index}`]: { s: now } } }]));
    const few = scan(neokyoUrl, neokyoItem('m1'), false, false, migrated(keys(50)), false, { browser: fakeBrowser() });
    syncTicks(few)[0].callback();
    assert.equal(batchKeys(few.storage).length, 50);
    const many = scan(neokyoUrl, neokyoItem('m1'), false, false, migrated(keys(51)), false, { browser: fakeBrowser() });
    const before = storedItems(many.storage);
    syncTicks(many)[0].callback();
    assert.equal(batchKeys(many.storage).length, 1);
    assert.deepEqual(storedItems(many.storage), before);
    const browser = fakeBrowser();
    fakeGm({}, [], { browser, tab: { seenTabId: 'a', focusedAt: 2 } });
    const notLeader = scan(neokyoUrl, neokyoItem('m1'), false, false, migrated(keys(51)), false,
        { browser, hasFocus: false, tab: { seenTabId: 'b', focusedAt: 1 } });
    syncTicks(notLeader)[0].callback();
    assert.equal(batchKeys(notLeader.storage).length, 51, 'a tab that is not the leader folds nothing');
});

test('leader: the focused tab leads; another tab sends nothing, writes no cache part, and leads once it gets focus', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/seeded': minuteNow() - 60 });
    const browser = fakeBrowser();
    const storage = syncStorage(server);
    const clock = { ms: Date.now() };
    const first = await syncScan(server, storage, { browser, now: () => clock.ms });
    assert.equal(cacheKeys(storage).length, 1);
    clock.ms += 1000;
    const second = scan(neokyoUrl, neokyoItem('mSecond'), false, true, storage, false, { browser, server, hasFocus: false, now: () => clock.ms });
    await server.idle();
    assert.equal(batchKeys(storage).length, 2, 'a tab without focus still records new items');
    assert.deepEqual(second.writes.filter(key => !key.startsWith('batch_')), [], 'and writes nothing else');
    await sendNow(second, server);
    assert.deepEqual(server.requests.filter(request => request.name !== 'pull'), [], 'it sends nothing');
    first.loseFocus();
    await sendNow(second, server);
    assert.deepEqual(server.requests.filter(request => request.name !== 'pull'), [], 'without focus anywhere the tab focused last leads');
    await sendNow(first, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884', '/mSecond', '/seeded']);
    assert.deepEqual(batchKeys(storage), []);

    clock.ms += 1000;
    second.gainFocus();
    await server.idle();
    assert.equal(second.tab().focusedAt, clock.ms);
    second.link.href = neokyoItem('mThird');
    second.tick();
    second.loseFocus();
    const parts = cacheKeys(storage).length;
    await sendNow(first, server);
    assert.equal(cacheKeys(storage).length, parts, 'the tab that lost leadership writes no cache part');
    await sendNow(second, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884', '/mSecond', '/mThird', '/seeded']);
});

test('leader: with no script tab focused, the open tab focused last leads; when it closes, the next one does', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const storage = syncStorage(server);
    const older = await syncScan(server, storage, { browser, hasFocus: false, tab: { seenTabId: 'older', focusedAt: 100 } });
    const newer = await syncScan(server, storage, { browser, hasFocus: false, tab: { seenTabId: 'newer', focusedAt: 200 } });
    await sendNow(older, server);
    assert.deepEqual(server.requests, []);
    await sendNow(newer, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884']);
    newer.close();
    storage.batch_1_x = { items: { '/x1': { s: minuteNow() } } };
    await sendNow(older, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884', '/x1']);
});

test('leader: a tab that is not the leader keeps the rows of its load pull in memory only', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/first': minuteNow() - 60 });
    const browser = fakeBrowser();
    const storage = syncStorage(server);
    await syncScan(server, storage, { browser });
    const parts = structuredClone(cacheKeys(storage).map(key => storage[key]));
    await seedServer(server, { '/mSecond': minuteNow() - 30 });
    const other = scan(neokyoUrl, neokyoItem('mSecond'), false, false, storage, false, { browser, server, hasFocus: false });
    assert.equal(other.wrapper.style.display, undefined);
    await server.idle();
    assert.deepEqual(cacheKeys(storage).map(key => storage[key]), parts, 'no cache part was written');
    assert.deepEqual(other.writes, []);
    other.tick();
    assert.equal(other.wrapper.style.display, 'none', 'the pulled row hides its card');
    assert.equal(panelText(other.body)[0], 'Stored items: 3');
    findByAction(other.body, 'backup').listeners.click();
    const backup = JSON.parse(await other.blobs.at(-1).text());
    assert.ok(backup.items['/mSecond'], 'rows in memory are part of the view');
});

test('write-once: scans, clicks and folds each write a new batch key and no batch key is written twice', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const clock = { ms: Date.now() };
    const tab = await syncScan(server, storage, { now: () => clock.ms, random: () => 0.5 });
    clickEye(tab);
    clickEye(tab);
    tab.link.href = neokyoItem('mNext');
    tab.tick();
    tab.tick();
    assert.equal(batchWrites(tab).length, 4, 'scan, click, click, scan; nothing for scans without new items');
    server.offline = true;
    await sendNow(tab, server);
    const written = batchWrites(tab);
    assert.equal(written.length, 5, 'the fold wrote one more');
    assert.equal(new Set(written).size, written.length, 'every batch key was written once');
    assert.equal(unsentItems(storage)['/m42470092884'].m, 'none', 'the later click wins');
});

const leaveEvent = () => ({ prevented: 0, returnValue: undefined, preventDefault() { this.prevented++; } });
const fireLeave = (tab, event = leaveEvent()) => {
    (tab.windowListeners.beforeunload || []).forEach(listener => listener(event));
    return event;
};

test('leaving: no prompt while sending works; the leader asks only while its last round failed and batch keys exist', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage, { browser });
    assert.equal(fireLeave(tab).prevented, 0, 'unsent items alone do not ask');
    server.offline = true;
    await sendNow(tab, server);
    const event = fireLeave(tab);
    assert.equal(event.prevented, 1);
    assert.equal(event.returnValue, '');
    const other = await syncScan(server, storage, { browser, hasFocus: false });
    assert.equal(fireLeave(other).prevented, 0, 'a tab that is not the leader never asks');
    server.offline = false;
    fireLeave(tab);
    await server.idle();
    assert.deepEqual(server.requests, [], 'leaving sends nothing');
    storage.sync_retry_at = 0;
    await sendNow(tab, server);
    assert.equal(fireLeave(tab).prevented, 0, 'nothing is asked once everything is sent');
});

test('leaving: becoming hidden sends nothing', async t => {
    const server = await newServer(t);
    const tab = await syncScan(server, syncStorage(server));
    tab.document.visibilityState = 'hidden';
    tab.documentListeners.visibilitychange.forEach(listener => listener());
    await server.idle();
    assert.deepEqual(server.requests, []);
});

test('leaving: there is no prompt without setup, and the script\'s own auto reload never asks', async t => {
    const server = await newServer(t);
    const unset = await syncScan(server, migrated({ sync_last_error: 'Network error' }));
    assert.equal(fireLeave(unset).prevented, 0);
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    server.offline = true;
    await sendNow(tab, server);
    pendingTimers(tab, 'tryAutoReload').at(-1).callback();
    assert.equal(tab.reloads(), 1);
    assert.equal(fireLeave(tab).prevented, 0);
});

const syncStatus = tab => panelText(tab.body).find(text => text.startsWith('Sync:'));
const syncStatusNode = tab => tab.body.children[0].shadowRoot.children.find(node => node.tag === 'section').children
    .find(node => node.tag === 'p' && node.textContent.startsWith('Sync:'));

test('status line: from storage only and the same in every tab: sending N, all sent HH:MM, or red with the error and the retry countdown', async t => {
    const server = await newServer(t);
    const clock = { ms: Date.now() };
    const browser = fakeBrowser();
    const storage = syncStorage(server);
    const fresh = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, server, now: () => clock.ms });
    await server.idle();
    assert.equal(syncStatus(fresh), 'Sync: up to date');
    const tab = await syncScan(server, storage, { browser, now: () => clock.ms, random: () => 0.5, tab: { seenTabId: 'tab' } });
    const other = await syncScan(server, storage, { browser, now: () => clock.ms, hasFocus: false, tab: { seenTabId: 'other' } });
    tab.tick();
    other.tick();
    assert.equal(syncStatus(tab), 'Sync: sending 1');
    assert.equal(syncStatusNode(tab).className, 'sync-wait');
    assert.equal(syncStatus(other), 'Sync: sending 1', 'the same line in every tab');
    await sendNow(tab, server);
    other.tick();
    assert.match(syncStatus(other), /^Sync: all sent \d\d:\d\d$/);
    assert.equal(syncStatusNode(other).className, 'sync-ok');
    clickEye(tab);
    server.offline = true;
    await sendNow(tab, server);
    assert.equal(syncStatus(tab), 'Sync: 1 not sent - Network error, retry in 0:15');
    assert.equal(syncStatusNode(tab).className, 'pending');
    clock.ms += 5000;
    other.tick();
    assert.equal(syncStatus(other), 'Sync: 1 not sent - Network error, retry in 0:10');
    assert.equal(syncSummary(other).textContent, 'Sync - failed, retry in 0:10');
    server.offline = false;
    clock.ms += 10000;
    await sendNow(tab, server);
    tab.tick();
    assert.match(syncSummary(tab).textContent, /^Sync - last \d\d:\d\d$/);
    assert.equal(storage.sync_retry_at, undefined);
});

test('status line: no sync line and no Send all without setup', async t => {
    const server = await newServer(t);
    const unset = await syncScan(server, migrated());
    unset.tick();
    assert.equal(syncStatus(unset), undefined);
    assert.equal(findByAction(unset.body, 'send-all').hidden, true);
});

test('send all: the pressing tab runs a round at once, also before the retry time, with every tab\'s batch keys', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const storage = syncStorage(server, { outbox_gone: closedOutbox({ '/gone': { s: minuteNow() } }) });
    const first = await syncScan(server, storage, { browser });
    scan(neokyoUrl, neokyoItem('m2'), false, true, storage, false, { browser, server, hasFocus: false });
    await server.idle();
    server.offline = true;
    await sendNow(first, server);
    assert.ok(storage.sync_retry_at > Date.now());
    server.offline = false;
    assert.equal(findByAction(first.body, 'send-all').hidden, false);
    findByAction(first.body, 'send-all').listeners.click();
    await server.idle();
    assert.deepEqual(await serverKeys(server), ['/gone', '/m2', '/m42470092884']);
    assert.deepEqual(batchKeys(storage), []);
    first.tick();
    assert.match(syncStatus(first), /^Sync: all sent/);
});

test('send all: while the server is unreachable nothing is lost, the keys fold into one and the status stays red', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server, { outbox_gone: closedOutbox({ '/gone': { s: minuteNow() } }) });
    const tab = await syncScan(server, storage);
    server.offline = true;
    findByAction(tab.body, 'send-all').listeners.click();
    await server.idle();
    assert.equal(batchKeys(storage).length, 1);
    assert.deepEqual(Object.keys(unsentItems(storage)).sort(), ['/gone', '/m42470092884']);
    assert.match(syncStatus(tab), /^Sync: 2 not sent - Network error/);
});

const traceTexts = (storage, tab) => (storage[`debug_log_${tab.tab().seenTabId}`] || []).map(([, text]) => text);

test('verbose log: a tab logs losing and getting focus', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server, { debug_verbose: true });
    const tab = await syncScan(server, storage, { browser: fakeBrowser() });
    tab.loseFocus();
    tab.gainFocus();
    await server.idle();
    const texts = traceTexts(storage, tab);
    assert.ok(texts.indexOf('tab lost focus') >= 0 && texts.indexOf('tab lost focus') < texts.lastIndexOf('tab got focus'));
});

test('round: a round asked for while one is in flight runs right after it, but only while the tab still leads', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const clock = { ms: Date.now() };
    const storage = syncStorage(server, { debug_verbose: true });
    const first = await syncScan(server, storage, { browser, now: () => clock.ms });
    const sendAllRounds = () => traceTexts(storage, first).filter(text => text.startsWith('round (send all): '));
    syncTicks(first)[0].callback();
    findByAction(first.body, 'send-all').listeners.click();
    await server.idle();
    assert.equal(sendAllRounds().length, 1, 'the queued Send all ran after the tick round');

    first.link.href = neokyoItem('mNext');
    first.tick();
    syncTicks(first)[0].callback();
    findByAction(first.body, 'send-all').listeners.click();
    first.loseFocus();
    clock.ms += 1000;
    const second = scan(neokyoUrl, neokyoItem('mSecond'), false, false, storage, false, { browser, server, hasFocus: false, now: () => clock.ms });
    second.gainFocus();
    await server.idle();
    assert.equal(sendAllRounds().length, 1, 'the tab that lost leadership dropped its queued round');
    assert.ok(traceTexts(storage, first).includes('round (send all) dropped: this tab no longer leads'));
    assert.deepEqual(await serverKeys(server), ['/m42470092884', '/mNext']);
    assert.deepEqual(batchKeys(storage), []);
});

test('I7: a round in a tab that is not the leader writes a warning line to that tab\'s verbose log', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const storage = syncStorage(server, { debug_verbose: true });
    const leader = await syncScan(server, storage, { browser });
    const other = await syncScan(server, storage, { browser, hasFocus: false });
    findByAction(other.body, 'send-all').listeners.click();
    await server.idle();
    assert.deepEqual(traceTexts(storage, other).filter(text => text.startsWith('warning:')), ['warning: round (send all) in a tab that is not the leader']);
    await sendNow(leader, server);
    assert.deepEqual(traceTexts(storage, leader).filter(text => text.startsWith('warning:')), []);
});

const RELOAD_TABS = 'Reload all tabs: different script versions open';
const showsReloadLine = tab => {
    tab.tick();
    return panelText(tab.body).includes(RELOAD_TABS);
};

test('mixed versions: each tab saves its script version; another version or none in an open tab shows the reload line in every tab', () => {
    const browser = fakeBrowser();
    const storage = migrated();
    const first = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser });
    const second = scan(neokyoUrl, neokyoItem('m2'), false, false, storage, false, { browser, hasFocus: false });
    const tickAll = () => [first, second].forEach(tab => syncTicks(tab)[0].callback());
    tickAll();
    assert.equal(first.tab().scriptVersion, highlighterVersion);
    assert.equal(second.tab().scriptVersion, highlighterVersion);
    assert.equal(showsReloadLine(first), false, 'two tabs of the same version');
    assert.equal(showsReloadLine(second), false);
    const newer = fakeGm(storage, [], { browser, tab: { seenTabId: 'newer', focusedAt: 1, scriptVersion: '999.0' } });
    tickAll();
    assert.equal(showsReloadLine(first), true, 'the focused tab sees the other version');
    assert.equal(showsReloadLine(second), true, 'and so does a tab that is not the leader');
    newer.close();
    const older = fakeGm(storage, [], { browser, tab: { seenTabId: 'older', focusedAt: 1 } });
    tickAll();
    assert.equal(showsReloadLine(first), true, 'a tab object without scriptVersion is an older version');
    older.close();
    tickAll();
    assert.equal(showsReloadLine(first), false, 'the line goes once the tab closes');
    assert.equal(showsReloadLine(second), false);
    const starting = fakeGm(storage, [], { browser });
    tickAll();
    assert.equal(showsReloadLine(first), false, 'an empty tab object is a tab whose script has not started yet');
    assert.ok(!traceTexts(storage, first).some(text => text.includes('an older tab')));
    starting.close();
});

test('mixed versions: an empty tab object does not hold back a 7.42 queue', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const storage = syncStorage(server, { outbox_x: outbox({ '/old1': { s: minuteNow() } }) });
    fakeGm(storage, [], { browser });
    const tab = await syncScan(server, storage, { browser });
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884', '/old1']);
    assert.equal(storage.outbox_x, undefined);
});

test('mixed versions: while a tab without scriptVersion is open its 7.42 queue is neither sent nor deleted, batch keys still go; after it closes the queue goes', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const queue = outbox({ '/old1': { s: minuteNow() } });
    const storage = syncStorage(server, { outbox_x: queue });
    const old = fakeGm(storage, [], { browser, tab: { seenOutboxId: 'x' } });
    const tab = await syncScan(server, storage, { browser });
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884'], 'the batch key went');
    assert.ok(server.requests.every(request => !JSON.stringify(request.args).includes('/old1')), 'the queue was not sent');
    assert.deepEqual(storage.outbox_x, queue, 'and not deleted');
    assert.deepEqual(batchKeys(storage), ['outbox_x']);
    assert.equal(showsReloadLine(tab), true);
    findByAction(tab.body, 'send-all').listeners.click();
    tab.gainFocus();
    await server.idle();
    assert.deepEqual(storage.outbox_x, queue, 'Send all and focus leave it too');
    old.close();
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884', '/old1']);
    assert.equal(storage.outbox_x, undefined);
    assert.equal(showsReloadLine(tab), false);
});

test('mixed versions: the local fold leaves a 7.42 queue alone while a tab without scriptVersion is open', () => {
    const now = minuteNow();
    const keys = Object.fromEntries(Array.from({ length: 51 }, (value, index) => [`batch_${1000 + index}_k${index}`, { items: { [`/f${index}`]: { s: now } } }]));
    const queue = outbox({ '/old1': { s: now } });
    const storage = migrated({ ...keys, outbox_x: queue });
    const browser = fakeBrowser();
    fakeGm(storage, [], { browser, tab: { seenOutboxId: 'x' } });
    const tab = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser });
    syncTicks(tab)[0].callback();
    assert.deepEqual(storage.outbox_x, queue);
    assert.equal(batchKeys(storage).length, 2, 'the batch keys were folded into one');
});

// Answers the update check (a GET of the published file) with { status, text }, 'error' or 'timeout'.
function fakeUpdateSite(answer) {
    const site = { answer, requests: [] };
    site.request = details => {
        site.requests.push(details);
        const reply = site.answer;
        Promise.resolve().then(() => {
            if (reply === 'error') details.onerror?.({ error: 'offline' });
            else if (reply === 'timeout') details.ontimeout?.({});
            else details.onload?.({ status: reply.status, responseText: reply.text, responseHeaders: '' });
        });
        return { abort() {} };
    };
    return site;
}
const publishedFile = (version, minVersion) => [
    '// ==UserScript==', '// @name         Cross-Market Seen Item Highlighter', `// @version      ${version}`,
    ...(minVersion ? [`// @sync-min-version ${minVersion}`] : []), '// ==/UserScript==', '', '(function() {'
].join('\r\n');
const published = (version, minVersion) => ({ status: 206, text: publishedFile(version, minVersion) });
const settle = () => new Promise(resolve => setImmediate(resolve));
const HOUR_MS = 60 * 60 * 1000;
const UPDATE_URL = /@updateURL\s+(\S+)/.exec(highlighter)[1];
const updateLine = latest => `Update available: ${latest} (this tab runs ${highlighterVersion}) - Tampermonkey: Check for userscript updates`;
const TOO_OLD = minVersion => `This script version is too old for sync: update to ${minVersion} or newer (Tampermonkey: Check for userscript updates)`;
const checkForUpdate = tab => pendingIntervals(tab, 'checkForUpdate')[0].callback();

test('update reminder: a newer published version shows a line in every tab; the same version shows none', async () => {
    const site = fakeUpdateSite(published('999.1'));
    const storage = migrated();
    const browser = fakeBrowser();
    const first = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, update: site });
    await settle();
    assert.equal(site.requests.length, 1);
    const [request] = site.requests;
    assert.equal(request.method, 'GET');
    assert.equal(request.url, UPDATE_URL, 'the @updateURL when Tampermonkey gives none');
    assert.deepEqual({ ...request.headers }, { Range: 'bytes=0-4095' });
    assert.equal(request.timeout, 15000);
    assert.deepEqual({ ...storage.update_check, at: 0 }, { at: 0, latest: '999.1', minVersion: null });
    first.tick();
    assert.ok(panelText(first.body).includes(updateLine('999.1')));
    const second = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, update: site, hasFocus: false });
    await settle();
    assert.equal(site.requests.length, 1, 'the second tab does not check again');
    assert.ok(panelText(second.body).includes(updateLine('999.1')), 'the line comes from storage');

    const same = fakeUpdateSite(published(highlighterVersion));
    const current = scan(neokyoUrl, neokyoItem('m1'), false, false, migrated(), false, { update: same, gmInfo: { scriptUpdateURL: 'https://example.com/own.user.js' } });
    await settle();
    current.tick();
    assert.equal(same.requests[0].url, 'https://example.com/own.user.js', 'Tampermonkey\'s update URL comes first');
    assert.equal(current.storage.update_check.latest, highlighterVersion);
    assert.equal(panelText(current.body).some(text => text.startsWith('Update available')), false);
});

test('update reminder: a failed check (HTTP 404, network error, timeout, no version) shows nothing and leaves sync alone', async t => {
    const clock = { ms: Date.now() };
    const server = await newServer(t, { now: () => clock.ms });
    const site = fakeUpdateSite({ status: 404, text: '404: Not Found' });
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage, { update: site, now: () => clock.ms });
    for (const answer of ['error', 'timeout', { status: 200, text: '<html>moved</html>' }, null]) {
        await settle();
        tab.tick();
        assert.equal(storage.update_check, undefined);
        assert.equal(panelText(tab.body).some(text => text.startsWith('Update available') || text.startsWith('This script')), false);
        assert.equal(storage.sync_last_error, undefined);
        assert.equal(storage.sync_paused, undefined);
        if (!answer) break;
        site.answer = answer;
        clock.ms += 6 * HOUR_MS;
        checkForUpdate(tab);
    }
    assert.equal(site.requests.length, 4);
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884'], 'sync works as before');
    tab.tick();
    assert.match(syncStatus(tab), /^Sync: all sent/);
});

test('update reminder: checked at load and then at most every 6 h by any tab; the time is kept in update_check_at', async () => {
    const clock = { ms: Date.now() };
    const site = fakeUpdateSite(published('999.1'));
    const storage = migrated();
    const browser = fakeBrowser();
    const first = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, update: site, now: () => clock.ms });
    await settle();
    assert.equal(storage.update_check_at, clock.ms);
    const checkedAt = clock.ms;
    clock.ms += HOUR_MS;
    checkForUpdate(first);
    const second = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser, update: site, now: () => clock.ms, hasFocus: false });
    clock.ms = checkedAt + 6 * HOUR_MS - 1;
    checkForUpdate(first);
    checkForUpdate(second);
    await settle();
    assert.equal(site.requests.length, 1, 'not again within 6 h');
    assert.deepEqual(second.writes.filter(key => key.startsWith('update_')), [], 'only the checking tab writes the time');
    clock.ms += 1;
    checkForUpdate(second);
    checkForUpdate(first);
    await settle();
    assert.equal(site.requests.length, 2, 'again after 6 h, once');
    assert.equal(storage.update_check_at, clock.ms);
    assert.equal(storage.update_check.at, clock.ms);
});

test('update reminder: a @sync-min-version above this version pauses sync with a red line; an update check that lowers it resumes', async t => {
    const clock = { ms: Date.now() };
    const server = await newServer(t, { now: () => clock.ms });
    const site = fakeUpdateSite(published('999.1', '999.0'));
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage, { update: site, now: () => clock.ms });
    await settle();
    tab.tick();
    assert.equal(storage.update_check.minVersion, '999.0');
    const line = panelText(tab.body).find(text => text.startsWith('This script'));
    assert.equal(line, TOO_OLD('999.0'));
    const node = tab.body.children[0].shadowRoot.children.find(child => child.tag === 'section').children
        .find(child => child.tag === 'p' && child.textContent === line);
    assert.equal(node.className, 'pending');
    assert.ok(panelText(tab.body).includes(updateLine('999.1')));
    assert.equal(batchKeys(storage).length, 1);
    await sendNow(tab, server);
    findByAction(tab.body, 'send-all').listeners.click();
    tab.gainFocus();
    await server.idle();
    const reloaded = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser: fakeBrowser(), server, update: site, now: () => clock.ms });
    await server.idle();
    assert.deepEqual(server.requests, [], 'nothing is sent or pulled, also at load');
    assert.equal(batchKeys(storage).length, 1, 'the items wait');
    assert.equal(storage.sync_paused, undefined, 'the pause is not stored as a sync pause');
    reloaded.tick();
    assert.equal(panelText(reloaded.body).find(text => text.startsWith('This script')), TOO_OLD('999.0'));

    site.answer = published('999.1', highlighterVersion);
    clock.ms += 6 * HOUR_MS;
    checkForUpdate(tab);
    await settle();
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884']);
    tab.tick();
    assert.match(syncStatus(tab), /^Sync: all sent/);
});

const setupField = (tab, name) => findByAction(tab.body, `setup-${name}`);
function fillSetup(tab, server, values = {}) {
    const all = { url: server.url, key: server.key, email: server.email, password: server.password, ...values };
    Object.entries(all).forEach(([name, value]) => { setupField(tab, name).value = value; });
}
const syncSummary = tab => {
    const section = tab.body.children[0].shadowRoot.children.find(node => node.tag === 'section');
    return section.children.find(node => node.tag === 'details' && node.children[0].textContent.startsWith('Sync -')).children[0];
};
const setupMessage = tab => findByAction(tab.body, 'setup-message').textContent;

test('setup: signing in stores the settings and session, clears the password, pulls first and sends at the next tick', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/other': minuteNow() - 60 });
    const browser = fakeBrowser();
    const storage = migrated();
    const before = scan(neokyoUrl, neokyoItem('mBefore'), false, true, storage, false, { browser, server, hasFocus: false });
    const tab = scan(neokyoUrl, neokyoItem('m42470092884'), false, true, storage, false, { browser, server });
    assert.equal(syncSummary(tab).textContent, 'Sync - not set up');
    assert.equal(syncStatus(tab), undefined);
    fillSetup(tab, server, { url: `${server.url}/` });
    await findByAction(tab.body, 'sign-in').listeners.click();
    await server.idle();
    assert.equal(storage.sync_url, server.url);
    assert.equal(storage.sync_publishable_key, server.key);
    assert.equal(storage.sync_email, server.email);
    assert.ok(storage.sync_session.access_token && storage.sync_session.refresh_token);
    assert.equal(setupField(tab, 'password').value, '', 'the password is not kept');
    assert.deepEqual(Object.values(storage).filter(value => value === server.password), []);
    assert.deepEqual(server.requests.map(request => request.name), ['auth:password', 'pull'], 'only a pull before the tick');
    assert.deepEqual(Object.keys(cacheItems(storage)), ['/other']);
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884', '/mBefore', '/other'], 'items recorded before the sign-in are sent too');
    assert.deepEqual(batchKeys(storage), []);
    assert.equal(before.writes.filter(key => !key.startsWith('batch_') && key !== 'update_check_at').length, 0);
    tab.tick();
    assert.match(syncSummary(tab).textContent, /^Sync - /);
    assert.equal(findByAction(tab.body, 'sign-out').hidden, false);
    assert.equal(findByAction(tab.body, 'sign-in').hidden, true);
});

test('setup: a wrong password or an incomplete form shows the reason and stores nothing', async t => {
    const server = await newServer(t);
    const storage = migrated();
    const tab = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser: fakeBrowser(), server });
    fillSetup(tab, server, { password: 'wrong' });
    await findByAction(tab.body, 'sign-in').listeners.click();
    assert.match(setupMessage(tab), /Invalid login credentials/);
    assert.equal(storage.sync_session, undefined);
    assert.equal(storage.sync_url, undefined);
    fillSetup(tab, server, { url: 'http://example.com', password: server.password });
    await findByAction(tab.body, 'sign-in').listeners.click();
    assert.match(setupMessage(tab), /project URL/);
    assert.equal(server.requests.filter(request => request.name === 'auth:password').length, 1, 'a bad URL sends nothing');
});

test('setup: a local test server at http://127.0.0.1:<port> is accepted', async t => {
    const server = await newServer(t, { url: 'http://127.0.0.1:54321' });
    const storage = migrated();
    const tab = scan(neokyoUrl, neokyoItem('m1'), false, true, storage, false, { browser: fakeBrowser(), server });
    fillSetup(tab, server);
    await findByAction(tab.body, 'sign-in').listeners.click();
    await server.idle();
    assert.equal(setupMessage(tab), 'Signed in.');
    assert.equal(storage.sync_url, 'http://127.0.0.1:54321');
    assert.ok(highlighter.includes('// @connect      127.0.0.1') && highlighter.includes('// @connect      localhost'));
    fillSetup(tab, server, { url: 'http://192.168.1.5:54321' });
    await findByAction(tab.body, 'sign-in').listeners.click();
    assert.match(setupMessage(tab), /project URL/, 'other plain-HTTP hosts are refused');
});

test('setup: the form is prefilled after a reload and signing out keeps URL, key and email but drops the session', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server, { sync_email: server.email });
    const tab = await syncScan(server, storage);
    assert.equal(setupField(tab, 'url').value, server.url);
    assert.equal(setupField(tab, 'key').value, server.key);
    assert.equal(setupField(tab, 'email').value, server.email);
    assert.equal(setupField(tab, 'password').value, '');
    findByAction(tab.body, 'sign-out').listeners.click();
    assert.equal(storage.sync_session, undefined);
    assert.equal(storage.sync_url, server.url);
    assert.equal(storage.sync_email, server.email);
    assert.ok(unsentItems(storage)['/m42470092884'], 'unsent entries stay');
    tab.tick();
    assert.equal(syncStatus(tab), undefined);
    assert.equal(syncSummary(tab).textContent, 'Sync - not set up');
});

test('panel: the Sync group title shows the last send time or a failure, and Manage data is now Locally', async t => {
    const server = await newServer(t);
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage, { random: () => 0.5 });
    await sendNow(tab, server);
    assert.match(syncSummary(tab).textContent, /^Sync - last \d\d:\d\d$/);
    server.offline = true;
    clickEye(tab);
    await sendNow(tab, server);
    assert.equal(syncSummary(tab).textContent, 'Sync - failed, retry in 0:15');
    const section = tab.body.children[0].shadowRoot.children.find(node => node.tag === 'section');
    const titles = section.children.filter(node => node.tag === 'details').map(node => node.children[0].textContent);
    assert.deepEqual(titles, ['Sync - failed, retry in 0:15', 'Locally', 'Storage', 'Metrics']);
});

test('clock check: a server clock more than 10 minutes off pauses sending until a pull is within tolerance again', async t => {
    const clock = { offsetMs: 20 * 60000 };
    const server = await newServer(t, { now: () => Date.now() + clock.offsetMs });
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    assert.match(storage.sync_last_error, /^Pull failed: Clock is off by 20 minutes/);
    assert.match(storage.sync_paused, /^Clock is off by 20 minutes/);
    await sendNow(tab, server);
    assert.equal(server.requests.length, 0, 'sending is paused without a request');
    assert.ok(unsentItems(storage)['/m42470092884']);
    assert.equal(storage.sync_retry_at, undefined, 'no retry is scheduled');
    clock.offsetMs = 5 * 60000;
    const reloaded = await syncScan(server, storage, { tab: tab.tab() });
    assert.equal(storage.sync_last_error, undefined, 'a pull within 10 minutes clears the pause');
    assert.equal(storage.sync_paused, undefined);
    await sendNow(reloaded, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884']);
});

test('clock check: a tab that gets focus pulls while paused, ends the pause, and its next tick sends', async t => {
    const clock = { offsetMs: 20 * 60000 };
    const server = await newServer(t, { now: () => Date.now() + clock.offsetMs });
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage);
    assert.ok(storage.sync_paused);
    clock.offsetMs = 5 * 60000;
    tab.gainFocus();
    await server.idle();
    assert.deepEqual(server.requests.map(request => request.name), ['pull'], 'a paused round only pulls');
    assert.equal(storage.sync_paused, undefined);
    await sendNow(tab, server);
    assert.deepEqual(await serverKeys(server), ['/m42470092884']);
});

// A tab that records what it is asked and answers every confirmation with `answer`.
function resetTab(storage, { answer = true, ...options } = {}) {
    const prompts = [];
    const alerts = [];
    const tab = scan(neokyoUrl, neokyoItem('m42470092884'), false, true, storage, false, {
        browser: fakeBrowser(), ...options,
        confirm: message => { prompts.push(message); return answer; },
        alert: message => { alerts.push(message); }
    });
    return { tab, prompts, alerts };
}
const pressReset = tab => findByAction(tab.body, 'reset-local').listeners.click();

test('reset local data: it refuses while another tab is open, asks nothing and changes nothing', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const storage = syncStorage(server, { outbox_old: closedOutbox({ '/o1': { s: minuteNow() } }) });
    const first = resetTab(storage, { browser, server });
    scan(neokyoUrl, neokyoItem('m2'), false, true, storage, false, { browser, server });
    await server.idle();
    const before = structuredClone(storage);
    pressReset(first.tab);
    assert.match(first.alerts[0], /^Close all other tabs and windows of the sites first \(1 other tab is open\)/);
    assert.deepEqual(first.prompts, []);
    assert.deepEqual(storage, before);
});

test('reset local data: cancelling keeps everything', () => {
    const storage = migrated({ outbox_old: closedOutbox({ '/o1': { s: minuteNow() } }) });
    const { tab, prompts, alerts } = resetTab(storage, { answer: false });
    const before = structuredClone(storage);
    pressReset(tab);
    assert.match(prompts[0], /^Delete the 2 items stored in this browser\? No server is set up/);
    assert.deepEqual(alerts, []);
    assert.deepEqual(storage, before);
});

test('reset local data: without a server it deletes every cache part and batch key and says the items are gone for good', () => {
    const storage = migrated({
        outbox_old: closedOutbox({ '/o1': { s: minuteNow() } }),
        cache: { last: 1, cursor: 0, items: { '/c1': { s: minuteNow() } } },
        cache_000000003_a: { cursor: 3, items: { '/c2': { s: minuteNow() } } },
        batch_1_a: { items: { '/b1': { s: minuteNow() } } },
        seen_items_previous: { last: 1, items: {} },
        sync_last_received: { at: 1, count: 3 }
    });
    const { tab, prompts, alerts } = resetTab(storage);
    pressReset(tab);
    assert.match(prompts[0], /^Delete the 5 items stored in this browser\? No server is set up, so they are lost for good unless you made a backup\./);
    assert.deepEqual(Object.keys(storage).filter(key => isOutboxKey(key) || key === 'seen_items_previous' || key === 'sync_last_received'), []);
    assert.deepEqual(alerts, ['Local data deleted.']);
    tab.tick();
    assert.equal(panelText(tab.body)[0], 'Stored items: 0');
});

test('reset local data: with a server it keeps the sign-in, clears errors, sends nothing and loads the server data', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/s1': minuteNow() - 60, '/s2': minuteNow() - 50 });
    const storage = syncStorage(server, {
        sync_email: server.email,
        outbox_gone: closedOutbox({ '/g1': { s: minuteNow() } }, { last: Date.now() }),
        seen_items_previous: { last: 1, items: { '/old': { s: minuteNow() } } }
    });
    const { tab, prompts, alerts } = resetTab(storage, { server });
    await server.idle();
    Object.assign(storage, { sync_last_error: 'Network error', sync_paused: 'Clock is off', sync_retry_at: Date.now() + 5000, sync_last_received: { at: 1, count: 1 } });
    server.requests.length = 0;
    pressReset(tab);
    assert.match(prompts[0], /^Delete the 4 items stored in this browser\? 2 entries are not sent to the server yet and will be lost\./);
    assert.match(prompts[0], /The server keeps its data/);
    await server.idle();
    assert.equal(alerts.at(-1), 'Local data deleted. The items are loaded from the server now.');
    assert.deepEqual(Object.keys(storage).filter(key => key === 'seen_items_previous' || isBatchKey(key)), []);
    assert.deepEqual(Object.keys(cacheItems(storage)).sort(), ['/s1', '/s2'], 'the cache holds only what the server sent');
    for (const key of ['sync_url', 'sync_publishable_key', 'sync_session', 'sync_email']) assert.ok(storage[key], `${key} is kept`);
    for (const key of ['sync_last_error', 'sync_paused', 'sync_retry_at']) assert.equal(storage[key], undefined, `${key} is cleared`);
    assert.equal(storage.sync_last_received.count, 2, 'the reset pull received the server items');
    assert.deepEqual(server.requests.map(request => request.name), ['pull'], 'nothing is sent');
    assert.deepEqual(pullRequests(server).map(request => request.args), [{ since: 0 }]);
    tab.tick();
    assert.equal(panelText(tab.body)[0], 'Stored items: 2');
});

test('backup, reset local data, restore: the restored items are exactly the backed-up ones, marks included', async () => {
    const now = minuteNow();
    const storage = migrated({
        cache: { last: 1, cursor: 0, items: { '/c1': { s: now - 10 }, '/c2': { s: now - 20, m: 'hide' } } },
        outbox_old: closedOutbox({ '/q1': { s: now - 5, m: 'hide', mt: 1000 } })
    });
    const { tab } = resetTab(storage);
    findByAction(tab.body, 'backup').listeners.click();
    const backup = JSON.parse(await tab.blobs.at(-1).text());
    assert.deepEqual(Object.keys(backup.items).sort(), ['/c1', '/c2', '/m42470092884', '/q1']);
    pressReset(tab);
    assert.deepEqual(storedItems(storage), {}, 'nothing is left');
    await tab.restore(JSON.stringify(backup));
    assert.deepEqual(storedItems(storage), backup.items);
    assert.equal(batchKeys(storage).length, 1);
});

test('database size: the panel warns above 400 MB', async t => {
    const server = await newServer(t);
    server.dbBytes = 450 * 1024 * 1024;
    const tab = scan(neokyoUrl, neokyoItem('m1'), false, false, syncStorage(server), false, { browser: fakeBrowser(), server });
    await server.idle();
    tab.tick();
    assert.ok(panelText(tab.body).includes('Database over 400 MB of 500 MB'));
    server.dbBytes = 50 * 1024 * 1024;
    const small = scan(neokyoUrl, neokyoItem('m1'), false, false, tab.storage, false, { browser: fakeBrowser(), server });
    await server.idle();
    small.tick();
    assert.ok(!panelText(small.body).includes('Database over 400 MB of 500 MB'));
});

const DAY_MS = 24 * 60 * 60 * 1000;
const backupReminder = tab => panelText(tab.body).find(text => text.startsWith('Last backup:'));

test('backup reminder: nothing within a day, then the age and a Back up now button until a download is made', async () => {
    const clock = { ms: Date.now() };
    const storage = migrated({ last_backup_download_at: clock.ms - DAY_MS / 2, outbox_old: outbox({ '/m1': { s: minuteNow() } }) });
    const tab = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, storage, false, { now: () => clock.ms });
    assert.equal(backupReminder(tab), undefined);
    assert.equal(findByAction(tab.body, 'backup-now').hidden, true);
    clock.ms += DAY_MS * 2;
    tab.tick();
    assert.equal(backupReminder(tab), 'Last backup: 2 days ago');
    assert.equal(findByAction(tab.body, 'backup-now').hidden, false);
    findByAction(tab.body, 'backup-now').listeners.click();
    assert.equal(tab.blobs.length, 1);
    assert.equal(storage.last_backup_download_at, clock.ms);
    assert.equal(backupReminder(tab), undefined);
    assert.equal(findByAction(tab.body, 'backup-now').hidden, true);
});

test('backup reminder: never backed up shows "never" only when items are stored', () => {
    const withItems = scan(neokyoUrl, neokyoItem('m1'), false, false, migrated({ outbox_old: outbox({ '/m2': { s: minuteNow() } }) }));
    assert.equal(backupReminder(withItems), 'Last backup: never');
    const empty = scan(neokyoUrl, neokyoItem('m1'), false, false, migrated());
    assert.equal(backupReminder(empty), undefined);
});

test('backup reminder: a backup made from the Locally group counts too', () => {
    const storage = migrated({ outbox_old: outbox({ '/m2': { s: minuteNow() } }) });
    const tab = scan(neokyoUrl, neokyoItem('m1'), false, false, storage);
    findByAction(tab.body, 'backup').listeners.click();
    tab.tick();
    assert.equal(backupReminder(tab), undefined);
    assert.ok(storage.last_backup_download_at > 0);
});

test('backup reminder: hidden while sync works (a round succeeded within a day), shown again when it fails or is old', async t => {
    const server = await newServer(t);
    const clock = { ms: Date.now() };
    const storage = syncStorage(server, { outbox_old: outbox({ '/m2': { s: minuteNow() } }) });
    const tab = await syncScan(server, storage, { now: () => clock.ms });
    tab.tick();
    assert.ok(storage.sync_last_round_at > 0, 'the load round is recorded');
    assert.equal(backupReminder(tab), undefined, 'the server holds a copy');
    storage.sync_last_error = 'Network error';
    tab.tick();
    assert.equal(backupReminder(tab), 'Last backup: never', 'a failing sync is no copy');
    delete storage.sync_last_error;
    clock.ms += DAY_MS + 1000;
    tab.tick();
    assert.equal(backupReminder(tab), 'Last backup: never', 'no successful round for a day');
});

const lineText = (tab, action) => findByAction(tab.body, action).textContent;
const clockText = ms => {
    const time = new Date(ms);
    return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
};

test('sync lines: Received counts pulled rows the round did not send, a round that only echoes keeps it, Checked follows every successful round', async t => {
    const server = await newServer(t);
    const clock = { ms: Date.now() - 10 * MINUTE_MS };
    const browser = fakeBrowser();
    const storage = syncStorage(server);
    server.offline = true;
    const tab = await syncScan(server, storage, { browser, now: () => clock.ms });
    tab.tick();
    assert.equal(lineText(tab, 'sync-received'), 'Received: nothing yet');
    assert.equal(lineText(tab, 'sync-checked'), 'Checked: never');
    server.offline = false;
    await seedServer(server, { '/fromOtherBrowser': minuteNow() - 5 });
    clock.ms += 2 * MINUTE_MS;
    await sendNow(tab, server);
    assert.deepEqual(storage.sync_last_received, { at: clock.ms, count: 1 }, 'the own item came back too and is not counted');
    tab.tick();
    assert.equal(lineText(tab, 'sync-received'), `Received: 1 item at ${clockText(clock.ms)}`);
    assert.equal(lineText(tab, 'sync-checked'), `Checked: ${clockText(clock.ms)}`);
    const receivedAt = clock.ms;
    clock.ms += 2 * MINUTE_MS;
    clickEye(tab);
    await sendNow(tab, server);
    assert.deepEqual(storage.sync_last_received, { at: receivedAt, count: 1 }, 'a round that pulls only its own rows keeps the line');
    tab.tick();
    assert.equal(lineText(tab, 'sync-checked'), `Checked: ${clockText(clock.ms)}`);
    clock.ms += 2 * MINUTE_MS;
    tab.gainFocus();
    await server.idle();
    tab.tick();
    assert.equal(lineText(tab, 'sync-checked'), `Checked: ${clockText(clock.ms)}`, 'a round that receives nothing is a check too');
    assert.equal(lineText(tab, 'sync-received'), `Received: 1 item at ${clockText(receivedAt)}`);
    const other = scan(neokyoUrl, neokyoItem('m2'), false, false, storage, false, { browser, server, hasFocus: false, now: () => clock.ms });
    await server.idle();
    other.tick();
    for (const action of ['sync-received', 'sync-checked']) assert.equal(lineText(other, action), lineText(tab, action), 'the same in every tab');
});

const metricsDay = ms => {
    const day = new Date(ms);
    return `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')}`;
};
const metricsKeys = storage => Object.keys(storage).filter(key => key.startsWith('metrics_')).sort();
const leavePage = tab => (tab.windowListeners.pagehide || []).forEach(listener => listener({}));
const ownMetrics = (tab, ms = Date.now()) => tab.storage[`metrics_${metricsDay(ms)}_${tab.tab().seenTabId}`] ?? {};
const pick = (counters, pattern) => Object.fromEntries(Object.entries(counters).filter(([name]) => pattern.test(name)));
// Passes requests on to the fake server and notes the characters sent and received; a slow request moves the clock.
function measuredNetwork(server, clock) {
    const sizes = [];
    const slow = {};
    return {
        sizes,
        slow,
        request(details) {
            const url = new URL(details.url);
            const name = /rpc\/(\w+)$/.exec(url.pathname)?.[1] ?? `auth:${url.searchParams.get('grant_type')}`;
            const entry = { name, up: details.data.length, down: 0 };
            sizes.push(entry);
            if (slow[name]) clock.ms += slow[name];
            return server.request({ ...details, onload: response => { entry.down = response.responseText.length; return details.onload(response); } });
        }
    };
}
const sizeSum = (sizes, name, field) => sizes.filter(entry => entry.name === name).reduce((sum, entry) => sum + entry[field], 0);

test('metrics: every request is counted by kind with characters up and down, time, slow and failed requests', async t => {
    const server = await newServer(t);
    const clock = { ms: Date.now() };
    const network = measuredNetwork(server, clock);
    const browser = fakeBrowser();
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage, { browser, server: network, now: () => clock.ms, random: () => 0.5 });
    clickEye(tab);
    network.slow.pull = 2500;
    await sendNow(tab, server);
    network.slow.pull = 0;
    storage.sync_session = { ...storage.sync_session, expires_at: 1 };
    tab.link.href = neokyoItem('mNext');
    tab.tick();
    network.slow.pull = 300;
    await sendNow(tab, server);
    network.slow.pull = 0;
    server.offline = true;
    tab.link.href = neokyoItem('mThird');
    tab.tick();
    await sendNow(tab, server);
    server.offline = false;
    const leaderSizes = network.sizes.slice();
    const other = scan(neokyoUrl, neokyoItem('m2'), false, false, storage, false, { browser, server: network, hasFocus: false, now: () => clock.ms });
    await server.idle();
    const otherSizes = network.sizes.slice(leaderSizes.length);
    leavePage(tab);
    leavePage(other);
    const mine = ownMetrics(tab, clock.ms);
    const kinds = { pushSeen: 'push_seen', setMark: 'set_mark', pullRound: 'pull', refresh: 'auth:refresh_token' };
    for (const [kind, name] of Object.entries(kinds)) {
        assert.equal(mine[`${kind}Count`], leaderSizes.filter(entry => entry.name === name).length, kind);
        assert.equal(mine[`${kind}BytesUp`], sizeSum(leaderSizes, name, 'up'), `${kind} up`);
        assert.equal(mine[`${kind}BytesDown`] ?? 0, sizeSum(leaderSizes, name, 'down'), `${kind} down`);
    }
    assert.deepEqual([mine.pushSeenCount, mine.setMarkCount, mine.pullRoundCount, mine.refreshCount], [3, 1, 3, 1]);
    assert.equal(mine.pushSeenFailed, 1, 'the offline send');
    assert.equal(mine.pullRoundFailed, undefined);
    assert.deepEqual([mine.pullRoundMs, mine.pullRoundMaxMs, mine.pullRoundSlow], [2800, 2500, 1], 'pulls of 2.5 s and 0.3 s');
    assert.equal(mine.pushSeenSlow, undefined);
    assert.equal(mine.pullLoadCount, undefined, 'the leader pulls in rounds only');
    const theirs = ownMetrics(other, clock.ms);
    assert.deepEqual(pick(theirs, /^pull/), {
        pullLoadCount: 1, pullLoadBytesUp: sizeSum(otherSizes, 'pull', 'up'), pullLoadBytesDown: sizeSum(otherSizes, 'pull', 'down'), pullLoadEmpty: 1
    }, 'the cache is up to date, so the load pull is empty');
    assert.equal(theirs.pushSeenCount, undefined);
});

test('metrics: pulls count rows and empty answers, sent entries split into echo rows and unchanged entries, null marks are counted', async t => {
    const server = await newServer(t);
    await seedServer(server, { '/m42470092884': minuteNow() - 100 });
    const clock = { ms: Date.now() - MINUTE_MS };
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage, { now: () => clock.ms });
    await sendNow(tab, server);
    tab.link.href = neokyoItem('mNew');
    tab.tick();
    await sendNow(tab, server);
    const gm = fakeGm({}, [], { server }).api;
    await rpc(gm, server, server.session().access_token, 'set_mark', { item_key: '/m42470092884', new_mark: 'hide', click_time: Date.now() });
    clickEye(tab);
    await sendNow(tab, server);
    leavePage(tab);
    assert.deepEqual(pick(ownMetrics(tab, clock.ms), /^(pullRound(Count|Rows|Empty)|sentEntries|echoRows|unchangedEntries|receivedRows|nullMarks)$/), {
        pullRoundCount: 4, pullRoundRows: 3, pullRoundEmpty: 1, sentEntries: 3, echoRows: 2, unchangedEntries: 1, receivedRows: 1, nullMarks: 1
    });
});

test('metrics: rounds by reason, failed rounds, scheduled retries and the age of deleted batch keys', async t => {
    const server = await newServer(t);
    const clock = { ms: Date.now() };
    const storage = syncStorage(server);
    const tab = await syncScan(server, storage, { now: () => clock.ms, random: () => 0.5 });
    server.offline = true;
    clock.ms += 1000;
    await sendNow(tab, server);
    server.offline = false;
    clock.ms += 20000;
    await sendNow(tab, server);
    tab.gainFocus();
    await server.idle();
    findByAction(tab.body, 'send-all').listeners.click();
    await server.idle();
    leavePage(tab);
    assert.deepEqual(pick(ownMetrics(tab, clock.ms), /^(rounds|failedRounds|retriesScheduled|unsentAge)/), {
        roundsPageLoad: 1, roundsTick: 2, roundsFocus: 1, roundsSendAll: 1, failedRounds: 1, retriesScheduled: 1,
        unsentAgeSumMs: 21000, unsentAgeMaxMs: 21000, unsentAgeCount: 1
    });
});

test('metrics: new items, clicks, batch keys written, batch folds, and cache folds with their time', async t => {
    const now = minuteNow();
    const keys = Object.fromEntries(Array.from({ length: 51 }, (value, index) => [`batch_${1000 + index}_k${index}`, { items: { [`/f${index}`]: { s: now } } }]));
    const tab = scan(neokyoUrl, neokyoItem('m42470092884'), false, true, migrated(keys), false, { browser: fakeBrowser() });
    clickEye(tab);
    syncTicks(tab)[0].callback();
    leavePage(tab);
    assert.deepEqual(pick(ownMetrics(tab), /^(newItems|clicks|batchKeysWritten|batchFolds|cacheFold)/), { newItems: 1, clicks: 1, batchKeysWritten: 3, batchFolds: 1 });
    const server = await newServer(t);
    const id = await databaseId(server);
    const parts = Object.fromEntries(Array.from({ length: 8 }, (value, index) => [`cache_000000000_p${index}`,
        { cursor: 0, database: id, items: { [`/p${index}`]: { s: now } } }]));
    const clock = { ms: Date.now() };
    const leader = await syncScan(server, syncStorage(server, parts), {
        now: () => clock.ms,
        setValue(key, value, target) {
            if (key.startsWith('cache_') && Object.keys(value.items).length > 2) clock.ms += 40;
            target[key] = structuredClone(value);
        }
    });
    await sendNow(leader, server);
    leavePage(leader);
    assert.deepEqual(pick(ownMetrics(leader, clock.ms), /^cacheFold/), { cacheFolds: 1, cacheFoldMs: 40, cacheFoldMaxMs: 40 });
});

test('metrics: each tab writes only its own key, at most once a minute and only after a change, at once when hidden or left, and adds to it after a reload', () => {
    const clock = { ms: Date.now() };
    const browser = fakeBrowser();
    const storage = migrated();
    const first = scan(neokyoUrl, neokyoItem('m1'), false, true, storage, false, { browser, now: () => clock.ms, tab: { seenTabId: 'first' } });
    const second = scan(neokyoUrl, neokyoItem('m2'), false, true, storage, false, { browser, hasFocus: false, now: () => clock.ms, tab: { seenTabId: 'second' } });
    const day = metricsDay(clock.ms);
    const writeMetrics = tab => pendingIntervals(tab, 'writeMetrics')[0].callback();
    writeMetrics(first);
    assert.deepEqual(metricsKeys(storage), [], 'not within the first minute');
    clock.ms += 60000;
    writeMetrics(first);
    assert.deepEqual(metricsKeys(storage), [`metrics_${day}_first`]);
    assert.deepEqual(storage[`metrics_${day}_first`], { newItems: 1, batchKeysWritten: 1 });
    clickEye(first);
    clock.ms += 30000;
    writeMetrics(first);
    assert.equal(storage[`metrics_${day}_first`].clicks, undefined, 'at most once a minute');
    clock.ms += 30000;
    writeMetrics(first);
    assert.deepEqual(storage[`metrics_${day}_first`], { newItems: 1, batchKeysWritten: 2, clicks: 1 }, 'counts are added once');
    const writes = first.writes.length;
    clock.ms += 60000;
    writeMetrics(first);
    assert.equal(first.writes.length, writes, 'nothing changed, nothing written');
    second.document.visibilityState = 'hidden';
    second.documentListeners.visibilitychange.forEach(listener => listener());
    assert.deepEqual(storage[`metrics_${day}_second`], { newItems: 1, batchKeysWritten: 1 });
    assert.deepEqual(first.writes.filter(key => key.startsWith('metrics_')), [`metrics_${day}_first`, `metrics_${day}_first`]);
    assert.deepEqual(second.writes.filter(key => key.startsWith('metrics_')), [`metrics_${day}_second`]);
    const reloaded = scan(neokyoUrl, neokyoItem('m2'), false, false, storage, false, { browser, hasFocus: false, now: () => clock.ms, tab: second.tab() });
    clickEye(reloaded);
    leavePage(reloaded);
    assert.deepEqual(storage[`metrics_${day}_second`], { newItems: 1, batchKeysWritten: 2, clicks: 1 }, 'the reloaded page adds to its tab\'s key');
});

test('metrics: at load a tab deletes metrics keys older than 30 days and keeps the rest', () => {
    const clock = { ms: Date.now() };
    const day = days => metricsDay(clock.ms - days * DAY_MS);
    const storage = migrated({
        [`metrics_${day(31)}_old`]: { newItems: 1 },
        [`metrics_${day(30)}_kept`]: { newItems: 2 },
        [`metrics_${day(0)}_today`]: { newItems: 3 }
    });
    scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser: fakeBrowser(), hasFocus: false, now: () => clock.ms });
    assert.deepEqual(metricsKeys(storage), [`metrics_${day(30)}_kept`, `metrics_${day(0)}_today`]);
});

const metricsMenu = tab => {
    const section = tab.body.children[0].shadowRoot.children.find(node => node.tag === 'section');
    return section.children.find(node => node.tag === 'details' && node.children[0].textContent === 'Metrics');
};
const CHROME_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

test('metrics panel: a closed Metrics group shows today and the last 7 days summed over tabs; Copy and Download', async () => {
    const clock = { ms: Date.now() };
    const isoDay = ms => metricsDay(ms).replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3');
    const storage = migrated({
        [`metrics_${metricsDay(clock.ms)}_other`]: { pullLoadCount: 2, pullLoadBytesUp: 20, pullLoadBytesDown: 2048, pullLoadMs: 300, pullLoadMaxMs: 200, pullLoadEmpty: 1, pullLoadRows: 4 },
        [`metrics_${metricsDay(clock.ms - 3 * DAY_MS)}_old`]: {
            pushSeenCount: 1, pushSeenBytesUp: 512, pushSeenBytesDown: 10, pushSeenMs: 2500, pushSeenMaxMs: 2500, pushSeenSlow: 1,
            sentEntries: 3, unchangedEntries: 1, roundsTick: 1, unsentAgeSumMs: 4000, unsentAgeMaxMs: 4000, unsentAgeCount: 1
        },
        [`metrics_${metricsDay(clock.ms - 8 * DAY_MS)}_older`]: { clicks: 5 }
    });
    const tab = scan(neokyoUrl, neokyoItem('m1'), false, true, storage, false,
        { browser: fakeBrowser(), now: () => clock.ms, tab: { seenTabId: 'me' }, navigator: { userAgent: CHROME_AGENT } });
    const menu = metricsMenu(tab);
    assert.equal(menu.open, undefined, 'closed by default');
    assert.equal(findByAction(tab.body, 'metrics-view').textContent, '', 'nothing is read while closed');
    menu.open = true;
    menu.listeners.toggle();
    const expected = [
        'Today:',
        '  pull_load 2: 2.0 KB down, 0.0 KB up',
        '  requests: avg 150 ms, max 200 ms, 0 slow, 0 failed',
        '  pulls: 4 rows, 1 empty, 0 echo, 0 received',
        '  items: 1 new, 0 clicks, 1 batch key',
        'Last 7 days:',
        '  push_seen 1: 0.0 KB down, 0.5 KB up',
        '  pull_load 2: 2.0 KB down, 0.0 KB up',
        '  requests: avg 933 ms, max 2500 ms, 1 slow, 0 failed',
        '  pulls: 4 rows, 1 empty, 0 echo, 0 received',
        '  sent: 3 entries, 1 unchanged, 0 null marks',
        '  rounds: 1 (tick 1), 0 failed, 0 retries',
        '  unsent age: avg 4 s, max 4 s',
        '  items: 1 new, 0 clicks, 1 batch key'
    ].join('\n');
    assert.equal(findByAction(tab.body, 'metrics-view').textContent, expected);
    findByAction(tab.body, 'metrics-copy').listeners.click();
    const copied = tab.clipboard.at(-1).split('\n');
    assert.match(copied[0], /^Cross-Market Seen Item Highlighter \d+\.\d+ metrics, Chrome 131 Windows, \d{4}-\d\d-\d\dT/);
    assert.equal(copied.slice(1).join('\n'), expected);
    findByAction(tab.body, 'metrics-download').listeners.click();
    const file = JSON.parse(await tab.blobs.at(-1).text());
    assert.equal(file.format, 'cross-market-highlighter-metrics');
    assert.equal(file.version, 1);
    assert.equal(file.scriptVersion, /@version\s+(\S+)/.exec(highlighter)[1]);
    assert.equal(file.browser, 'Chrome 131 Windows');
    assert.equal(file.timezoneOffsetMinutes, new Date(clock.ms).getTimezoneOffset());
    assert.match(file.exportedAt, /^\d{4}-\d\d-\d\dT/);
    assert.match(file.fields.echoRows, /\w/);
    const today = file.days[isoDay(clock.ms)];
    assert.deepEqual(Object.keys(today.tabs).sort(), ['me', 'other']);
    assert.deepEqual(Object.keys(today.total).sort(), Object.keys(file.fields).sort(), 'every field, missing ones as 0');
    assert.deepEqual([today.total.pullLoadCount, today.total.newItems, today.tabs.me.pullLoadCount, today.tabs.me.newItems], [2, 1, 0, 1]);
    assert.equal(file.days[isoDay(clock.ms - 8 * DAY_MS)].total.clicks, 5, 'every stored day');
    assert.ok(Object.values(file.days).every(day => Object.values(day.total).every(Number.isFinite)));
});

// Routes each request to the fake database whose URL it starts with, like the real internet would.
function fakeNetwork(...servers) {
    return {
        request(details) {
            const target = servers.find(server => details.url.startsWith(server.url));
            if (target) return target.request(details);
            setImmediate(() => details.onerror?.({ error: 'unknown host' }));
            return { abort() {} };
        },
        async idle() {
            do {
                for (const server of servers) await server.idle();
            } while (servers.some(server => server.busy()));
        }
    };
}

const WEEKS_AGO_MS = 30 * DAY_MINUTES * MINUTE_MS;
const serverRows = async server =>
    Object.fromEntries((await server.db.query('select key, mark from public.sync_item order by key')).rows.map(row => [row.key, row.mark]));
const viewKeys = storage => Object.keys(storedItems(storage)).sort();

// One page visit in a browser: the item is scrolled past, so it is recorded.
function visit(storage, browser, network, id, options = {}) {
    return scan(neokyoUrl, neokyoItem(id), false, true, storage, false, { browser, server: network, ...options });
}

// Signs in, waits for the pull, then fires the tab's next tick.
async function signInThroughPanel(tab, server, network) {
    fillSetup(tab, server);
    await findByAction(tab.body, 'sign-in').listeners.click();
    await network.idle();
    await sendNow(tab, network);
}

// A browser that worked offline for weeks: two closed tabs, one hide mark.
function offlineBrowser(network, prefix) {
    const storage = migrated();
    const browser = fakeBrowser();
    const longAgo = { now: () => Date.now() - WEEKS_AGO_MS };
    const first = visit(storage, browser, network, `${prefix}1`, longAgo);
    clickEye(first);
    first.close();
    visit(storage, browser, network, `${prefix}2`, longAgo).close();
    return { storage, browser };
}

test('local first: browsers that worked offline for weeks each send everything when they first connect', async t => {
    const db1 = await newServer(t, { url: 'https://db1.supabase.co' });
    const network = fakeNetwork(db1);
    const x = offlineBrowser(network, 'mx');
    const y = offlineBrowser(network, 'my');
    assert.deepEqual(viewKeys(x.storage), ['/mx1', '/mx2']);
    assert.equal(db1.requests.length, 0, 'nothing leaves a browser before setup');

    await signInThroughPanel(visit(x.storage, x.browser, network, 'mx3'), db1, network);
    await signInThroughPanel(visit(y.storage, y.browser, network, 'my3'), db1, network);
    await network.idle();
    assert.deepEqual(await serverRows(db1), {
        '/mx1': 'hide', '/mx2': null, '/mx3': null, '/my1': 'hide', '/my2': null, '/my3': null
    });

    const reloaded = visit(x.storage, x.browser, network, 'my2');
    await network.idle();
    assert.deepEqual(viewKeys(x.storage), ['/mx1', '/mx2', '/mx3', '/my1', '/my2', '/my3'], 'the other browser\'s items arrive');
    reloaded.tick();
    assert.equal(visit(x.storage, x.browser, network, 'my1').wrapper.style.display, 'none');
});

test('switching database: the browser pauses, and after Reset local data it works with the second database only, and back', async t => {
    const db1 = await newServer(t, { url: 'https://db1.supabase.co' });
    const db2 = await newServer(t, { url: 'https://db2.supabase.co' });
    const network = fakeNetwork(db1, db2);
    const quiet = { confirm: () => true, alert() {} };
    const x = offlineBrowser(network, 'mx');
    const onDb1 = visit(x.storage, x.browser, network, 'mx3');
    await signInThroughPanel(onDb1, db1, network);
    onDb1.close();
    const rowsOnDb1 = await serverRows(db1);
    assert.deepEqual(Object.keys(rowsOnDb1), ['/mx1', '/mx2', '/mx3']);

    const switched = visit(x.storage, x.browser, network, 'mx4', quiet);
    await signInThroughPanel(switched, db2, network);
    assert.match(x.storage.sync_paused, ANOTHER_DATABASE);
    assert.deepEqual(await serverRows(db2), {}, 'nothing from database 1 reaches database 2');
    findByAction(switched.body, 'reset-local').listeners.click();
    await network.idle();
    assert.equal(x.storage.sync_paused, undefined);
    assert.equal(x.storage.sync_last_error, undefined);
    assert.deepEqual(viewKeys(x.storage), [], 'the second database is empty, so the view is');
    const onDb2 = visit(x.storage, x.browser, network, 'mx5');
    await network.idle();
    await sendNow(onDb2, network);
    assert.deepEqual(await serverRows(db2), { '/mx5': null });
    assert.deepEqual(await serverRows(db1), rowsOnDb1, 'database 1 is unchanged');
    const db2Id = await databaseId(db2);
    assert.ok(cacheKeys(x.storage).length > 0 && cacheKeys(x.storage).every(key => x.storage[key].database === db2Id));
    onDb2.close();
    switched.close();

    const back = visit(x.storage, x.browser, network, 'mx6', quiet);
    await signInThroughPanel(back, db1, network);
    assert.match(x.storage.sync_paused, ANOTHER_DATABASE);
    findByAction(back.body, 'reset-local').listeners.click();
    await network.idle();
    assert.deepEqual(viewKeys(x.storage), ['/mx1', '/mx2', '/mx3'], 'exactly what database 1 holds');
    assert.deepEqual(await serverRows(db1), rowsOnDb1);
    assert.equal(x.storage.sync_last_error, undefined);
});

// Loads only the store and sync factories: the script stops before its page code, and the context has no
// document and no window, so these tests prove neither factory needs a page.
function loadModules(timers = []) {
    const marker = '    cleanupLegacyLocalStorage();';
    assert.equal(highlighter.split(marker).length, 2, 'the page start marker occurs once');
    const context = { console, setTimeout: (callback, ms) => timers.push({ callback, ms }), clearTimeout() {} };
    vm.createContext(context);
    vm.runInContext(highlighter.replace(marker, '    globalThis.api = { createStore, createSync }; return;'), context);
    return context.api;
}

const gmOf = fake => ({
    getValue: fake.api.GM_getValue, setValue: fake.api.GM_setValue, deleteValue: fake.api.GM_deleteValue,
    listValues: fake.api.GM_listValues, getTab: fake.api.GM_getTab, saveTab: fake.api.GM_saveTab, getTabs: fake.api.GM_getTabs,
    xmlhttpRequest: fake.api.GM_xmlhttpRequest
});

test('store: works without a page; two tabs share items through storage', () => {
    const { createStore } = loadModules();
    const storage = migrated();
    const browser = fakeBrowser();
    const first = createStore(gmOf(fakeGm(storage, [], { browser })));
    const second = createStore(gmOf(fakeGm(storage, [], { browser })));
    first.start(true);
    second.start(false);
    first.recordEncounter('/a1');
    first.recordMark('/a2', 'hide');
    first.flush();
    assert.equal(second.has('/a1'), false, 'known after the next refresh');
    second.refresh();
    assert.equal(second.has('/a1'), true);
    assert.equal(second.isHideMarked('/a2'), true);
    assert.equal(second.unsentCount(), 2);
    assert.deepEqual(Object.keys(second.allItems()).sort(), ['/a1', '/a2']);
});

test('sync client: works without a page; signs in, sends, and deletes the batch keys', async t => {
    const server = await newServer(t);
    const { createStore, createSync } = loadModules();
    const gm = gmOf(fakeGm(migrated(), [], { server }));
    const store = createStore(gm);
    const sync = createSync(store, gm);
    store.start(true);
    store.recordEncounter('/s1');
    store.flush();
    const signedIn = await sync.signIn({ url: server.url, key: server.key, email: server.email, password: server.password });
    assert.equal(signedIn.ok, true);
    sync.sendAll();
    await server.idle();
    assert.deepEqual(await serverKeys(server), ['/s1']);
    assert.equal(store.hasBatchKeys(), false);
    assert.match(sync.status().line.text, /^Sync: all sent/);
});

const storageMenu = tab => {
    const section = tab.body.children[0].shadowRoot.children.find(node => node.tag === 'section');
    return section.children.find(node => node.tag === 'details' && node.children[0].textContent === 'Storage');
};
const storageLines = tab => findByAction(tab.body, 'storage-view').textContent.split('\n').filter(Boolean);
// Batch keys written now get random names; the view lists them in time order.
const keyShape = line => line.replace(/^batch_\d+_\w+:/, 'batch:');

test('storage view: a closed Storage group lists cache parts, batch keys and 7.42 queues with items, marks and age, and this tab\'s role', () => {
    const browser = fakeBrowser();
    const twoDaysAgo = Date.now() - 2 * DAY_MS;
    const storage = migrated({
        cache_000000007_ab: { cursor: 7, database: null, items: { '/c1': { s: minuteNow() }, '/c2': { s: minuteNow(), m: 'hide', mt: 5 } } },
        [`batch_${twoDaysAgo}_old`]: { items: { '/b1': { s: minuteNow() } } },
        outbox_gone: { last: twoDaysAgo, items: { '/g1': { s: minuteNow() } } }
    });
    scan(neokyoUrl, neokyoItem('mOther'), false, true, storage, false, { browser, hasFocus: false });
    const tab = scan(neokyoUrl, neokyoItem('m42470092884'), false, true, storage, false, { browser, tab: { seenTabId: 'me' } });
    clickEye(tab);
    const menu = storageMenu(tab);
    assert.equal(menu.open, undefined, 'closed by default');
    assert.deepEqual(storageLines(tab), [], 'nothing is read while closed');
    menu.open = true;
    menu.listeners.toggle();
    const lines = storageLines(tab);
    assert.deepEqual(lines.slice(0, 2), ['cache_000000007_ab: 2 items, 1 mark, cursor 7', `batch_${twoDaysAgo}_old: 1 item, written 2 days ago`]);
    assert.deepEqual(lines.slice(2, 5).map(keyShape).sort(), [
        'batch: 1 item, 1 mark, written 0 s ago',
        'batch: 1 item, written 0 s ago',
        'batch: 1 item, written 0 s ago'
    ]);
    assert.deepEqual(lines.slice(5), ['outbox_gone (7.42 queue): 1 item, written 2 days ago', 'this tab me: leader, 2 open tabs']);
    tab.link.href = neokyoItem('mSecond');
    tab.card.getBoundingClientRect = () => ({ top: -200, bottom: -10 });
    tab.tick();
    assert.equal(storageLines(tab).length, lines.length + 1, 'refreshed with the panel');
});

test('storage view: Copy puts the version, the time, the total and every storage line on the clipboard', () => {
    const storage = migrated({ outbox_gone: { last: Date.now() - 2 * DAY_MS, items: { '/g1': { s: minuteNow() } } } });
    const tab = scan(neokyoUrl, neokyoItem('m42470092884'), false, true, storage, false, { browser: fakeBrowser() });
    const menu = storageMenu(tab);
    menu.open = true;
    menu.listeners.toggle();
    findByAction(tab.body, 'storage-copy').listeners.click();
    assert.equal(tab.clipboard.length, 1);
    const lines = tab.clipboard[0].split('\n');
    assert.match(lines[0], /^Cross-Market Seen Item Highlighter \d+\.\d+, \d{4}-\d\d-\d\dT\d\d:\d\d/);
    assert.deepEqual(lines.slice(1), ['Stored items: 2', ...storageLines(tab)]);
    assert.equal(findByAction(tab.body, 'storage-copy').textContent, 'Copied');
});

test('panel: clicking any text line copies it; buttons and group titles keep their own clicks', () => {
    const storage = migrated({ outbox_old: outbox({ '/m2': { s: minuteNow() } }) });
    const tab = scan(neokyoUrl, neokyoItem('m1'), false, false, storage, false, { browser: fakeBrowser() });
    const lines = [];
    const collect = node => {
        if (node.tag === 'p') lines.push(node);
        [...(node.children || []), node.shadowRoot].filter(Boolean).forEach(collect);
    };
    collect(tab.body);
    assert.ok(lines.length >= 9, `${lines.length} text lines`);
    assert.deepEqual(lines.filter(line => line.attributes['data-copy'] !== 'true'), [], 'every text line is copyable');
    const total = lines.find(line => line.textContent.startsWith('Stored items'));
    total.listeners.click();
    assert.deepEqual(tab.clipboard, ['Stored items: 1']);
    const menu = storageMenu(tab);
    menu.open = true;
    menu.listeners.toggle();
    findByAction(tab.body, 'storage-view').listeners.click();
    assert.equal(tab.clipboard.at(-1), storageLines(tab).join('\n'));
    assert.equal(findByAction(tab.body, 'backup').attributes['data-copy'], undefined);
});

const logKeys = storage => Object.keys(storage).filter(key => key.startsWith('debug_log_')).sort();
const logLines = text => text.split('\n').filter(line => line && !line.startsWith('#'));

test('verbose log: off by default; when on, each tab logs its own lines and Download merges all tabs by time', async t => {
    const server = await newServer(t);
    const browser = fakeBrowser();
    const storage = syncStorage(server);
    const first = await syncScan(server, storage, { browser });
    await sendNow(first, server);
    assert.deepEqual(logKeys(storage), [], 'nothing is logged while off');
    assert.equal(findByAction(first.body, 'verbose-toggle').textContent, 'Verbose log: off');
    findByAction(first.body, 'verbose-toggle').listeners.click();
    assert.equal(storage.debug_verbose, true);
    assert.equal(findByAction(first.body, 'verbose-toggle').textContent, 'Verbose log: on');
    scan(neokyoUrl, neokyoItem('mSecond'), false, true, storage, false, { browser, server, hasFocus: false, tab: { seenTabId: 'second' } });
    await server.idle();
    clickEye(first);
    server.offline = true;
    findByAction(first.body, 'send-all').listeners.click();
    await server.idle();
    server.offline = false;
    findByAction(first.body, 'send-all').listeners.click();
    await server.idle();
    assert.deepEqual(logKeys(storage), [`debug_log_${first.tab().seenTabId}`, 'debug_log_second'].sort(), 'one log per tab');
    findByAction(first.body, 'log-download').listeners.click();
    const text = await first.blobs.at(-1).text();
    assert.match(text, /^# Cross-Market Seen Item Highlighter \d+\.\d+ verbose log/);
    assert.match(text, new RegExp(`^# This tab: ${first.tab().seenTabId},`, 'm'));
    const lines = logLines(text);
    const times = lines.map(line => line.slice(0, 12));
    assert.deepEqual(times, [...times].sort(), 'merged in time order');
    assert.ok(lines.some(line => line.includes('[second] page loaded')));
    assert.ok(lines.some(line => line.includes('[second]') && /scan: wrote batch_\d+_\w+ with 1 entry/.test(line)));
    assert.ok(lines.some(line => line.includes('[second]') && /pull: 0 rows kept in memory/.test(line)));
    assert.ok(lines.some(line => /send all pressed/.test(line)));
    assert.ok(lines.some(line => /round \(send all\): 2 batch keys, 2 entries \(1 mark\)/.test(line)));
    assert.ok(lines.some(line => /round failed: Network error; retry in \d+ s/.test(line)));
    assert.ok(lines.some(line => /fold of 2 batch keys: wrote batch_/.test(line)));
    assert.ok(lines.some(line => /round \(send all\): 1 batch key, 2 entries/.test(line)));
    assert.ok(lines.some(line => /round ok: 2 entries sent/.test(line)));
    assert.ok(lines.some(line => /status: Sync: 2 not sent - Network error/.test(line)));
});

test('verbose log: Copy puts the merged log on the clipboard and Clear removes every tab\'s log', () => {
    const storage = migrated({ debug_verbose: true, debug_log_old: [[1, 'from a closed tab']] });
    const tab = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, storage, false, { browser: fakeBrowser() });
    clickEye(tab);
    findByAction(tab.body, 'log-copy').listeners.click();
    const lines = logLines(tab.clipboard.at(-1));
    assert.match(lines[0], /\[old\] from a closed tab$/);
    assert.ok(lines.some(line => /click: wrote batch_\d+_\w+ with 1 entry/.test(line)));
    findByAction(tab.body, 'log-clear').listeners.click();
    assert.deepEqual(logKeys(storage), []);
    findByAction(tab.body, 'verbose-toggle').listeners.click();
    assert.equal(storage.debug_verbose, false);
});

function createRecommendationCard(pageUrl, hrefEntries, bounds = { top: 100, bottom: 300 }) {
    const anchors = hrefEntries.map(entry => {
        const hasHref = !(entry && typeof entry === 'object' && entry.hasHref === false) && entry !== null && entry !== undefined;
        const rawHref = entry && typeof entry === 'object' ? entry.href : entry;
        return {
            href: hasHref && rawHref ? new URL(rawHref, pageUrl).href : '',
            getAttribute(name) {
                if (name !== 'href' || !hasHref) return null;
                return rawHref ?? '';
            }
        };
    });

    return {
        style: {},
        getBoundingClientRect() {
            return typeof bounds === 'function' ? bounds() : bounds;
        },
        querySelectorAll(query) {
            if (query !== 'a[href]') return [];
            return anchors.filter(anchor => anchor.getAttribute('href') !== null);
        }
    };
}

function scanBuyeeDetailRecommendations(pageUrl, cards, existingStorage, options = {}) {
    const location = new URL(pageUrl);
    const storage = existingStorage || {
        buyee_item_registry: {},
        buyee_item_registry_migrated_origins: [location.origin],
        buyee_item_registry_legacy_cleanup_origins: [location.origin]
    };
    const innerHeight = options.innerHeight ?? 900;
    const scrollHeight = options.scrollHeight ?? 5000;
    const scrollY = options.scrollY ?? (options.atBottom ? Math.max(scrollHeight - innerHeight + 20, 0) : 0);
    const body = fakeElement('body');
    body.innerText = 'Product information';
    const writes = [];
    const timers = [];
    const events = [];
    const windowListeners = {};
    let tick;
    const gm = fakeGm(storage, writes, options);

    const context = {
        URL,
        Blob,
        location,
        console: { info() {}, log() {}, warn() {}, error(error) { throw error; } },
        ...gm.api,
        unsafeWindow: {
            localStorage: {
                removeItem() {}
            }
        },
        document: {
            title: 'Item results',
            body,
            visibilityState: 'visible',
            hasFocus: () => true,
            addEventListener() {},
            createElement: fakeElement,
            documentElement: { scrollHeight },
            querySelectorAll: query => query === '.recommendItem__list .recommendItem__items' ? cards : []
        },
        window: {
            innerHeight,
            scrollY,
            pageYOffset: scrollY,
            addEventListener(type, listener) { (windowListeners[type] ||= []).push(listener); },
            dispatchEvent(event) { events.push(event); }
        },
        CustomEvent: class {
            constructor(type, init = {}) {
                this.type = type;
                this.detail = init.detail;
            }
        },
        setTimeout: (callback, ms) => timers.push({ callback, ms }),
        clearTimeout: id => { if (id) timers[id - 1] = null; },
        setInterval: callback => { if (!tick) tick = callback; }
    };

    vm.runInNewContext(highlighter, context);
    tick();

    return {
        cards,
        storage,
        writes,
        events,
        timers,
        body,
        document: context.document,
        windowListeners,
        tick,
        tab: gm.tab,
        fromOtherTab: gm.fromOtherTab
    };
}

test('eBay search marks scrolled items, frames them, and hides them after reload', () => {
    const url = 'https://www.ebay.com/sch/293/i.html?_nkw=sony+watchman&_pgn=3';
    const item = 'https://www.ebay.com/itm/267830127486?hash=item3e5beb6b7e';
    const unseen = scan(url, item, false);
    assert.equal(stored(unseen.storage, unseen.id), undefined);
    const scrolled = scan(url, item, false, true);
    assert.ok(stored(scrolled.storage, 'ebay_267830127486'));
    assert.equal(scrolled.card.style.border, '4px dashed #e74c3c');
    assert.ok(scrolled.cardSelectors.includes('a[href*="/itm/"]'));
    scrolled.tick();
    assert.equal(scrolled.card.style.display, undefined);
    const reloaded = scan(url, item, false, false, scrolled.storage);
    assert.equal(reloaded.card.style.display, 'none');
    assert.equal(reloaded.card.style.border, '4px dashed #e74c3c');
});

test('eBay search accepts slug URLs, sweeps at the bottom, and schedules the title alarm', () => {
    const url = 'https://www.ebay.com/sch/i.html?_nkw=watchman';
    const item = 'https://www.ebay.com/itm/sony-watchman/267830127486?tracking=example';
    const unseen = scan(url, item, false);
    assert.ok(highlighter.includes('// @match        *://www.ebay.com/sch/*'));
    assert.equal(unseen.document.title, '\u{1F534} (1) Item results');
    assert.equal(pendingTimers(unseen, 'tryAutoReload').length, 0);
    const swept = scan(url, item, false, false, undefined, true);
    assert.ok(stored(swept.storage, 'ebay_267830127486'));
    assert.equal(swept.card.style.border, '4px dashed #e74c3c');
});

test('eBay auto refresh defaults off and persists when enabled or disabled', () => {
    const url = 'https://www.ebay.com/sch/293/i.html';
    const item = 'https://www.ebay.com/itm/267830127486';
    const result = scan(url, item, false);
    const toggle = findByAction(result.body, 'toggle-auto-refresh');
    assert.equal(toggle.textContent, 'Enable auto refresh');
    assert.equal(toggle.attributes['aria-pressed'], 'false');
    assert.ok(panelText(result.body).includes('Auto refresh: off'));
    assert.equal(pendingTimers(result, 'tryAutoReload').length, 0);
    toggle.listeners.click();
    assert.equal(result.storage.seen_item_ebay_auto_reload, true);
    assert.equal(toggle.attributes['aria-pressed'], 'true');
    const [reload] = pendingTimers(result, 'tryAutoReload');
    assert.ok(reload.ms >= 300000 && reload.ms <= 600000);
    assert.equal(pendingTimers(scan(url, item, false, false, result.storage), 'tryAutoReload').length, 1);
    toggle.listeners.click();
    assert.equal(result.storage.seen_item_ebay_auto_reload, false);
    assert.equal(toggle.attributes['aria-pressed'], 'false');
    assert.equal(pendingTimers(result, 'tryAutoReload').length, 0);
    assert.equal(pendingIntervals(result, 'updateReloadCountdown').length, 0);
    assert.equal(pendingTimers(scan(url, item, false, false, result.storage), 'tryAutoReload').length, 0);
});

test('pages start at the top: scroll restoration is manual by default, also on detail pages, and the panel toggle turns it off and on', () => {
    const url = 'https://neokyo.com/en/search/mercari';
    const item = 'https://neokyo.com/en/product/mercari/m42470092884';
    const result = scan(url, item, false);
    assert.equal(result.history.scrollRestoration, 'manual');
    const zenItem = 'https://zenmarket.jp/product.aspx?itemCode=x1248934501';
    assert.equal(scan(zenItem, zenItem, false).history.scrollRestoration, 'manual');
    const toggle = findByAction(result.body, 'toggle-start-at-top');
    assert.equal(toggle.textContent, 'Start pages at top: on');
    assert.equal(toggle.attributes['aria-pressed'], 'true');
    toggle.listeners.click();
    assert.equal(result.storage.seen_item_start_at_top, false);
    assert.equal(result.history.scrollRestoration, 'auto');
    assert.equal(toggle.textContent, 'Start pages at top: off');
    assert.equal(toggle.attributes['aria-pressed'], 'false');
    const off = scan(url, item, false, false, result.storage);
    assert.equal(off.history.scrollRestoration, 'auto', 'left to the browser while off');
    assert.equal(findByAction(off.body, 'toggle-start-at-top').textContent, 'Start pages at top: off');
    findByAction(off.body, 'toggle-start-at-top').listeners.click();
    assert.equal(off.history.scrollRestoration, 'manual');
    assert.equal(off.storage.seen_item_start_at_top, true);
});

test('eBay search ignores non-eBay item links and unrelated paths', () => {
    const url = 'https://www.ebay.com/sch/293/i.html';
    const foreign = scan(url, 'https://example.com/itm/267830127486', false, true);
    assert.deepEqual(storedItems(foreign.storage), {});
    assert.equal(foreign.card.style.border, undefined);
    const unrelated = scan('https://www.ebay.com/sch/other', 'https://www.ebay.com/itm/267830127486', false, true);
    assert.deepEqual(storedItems(unrelated.storage), {});
    assert.equal(pendingTimers(unrelated, 'tryAutoReload').length, 0);
});

for (const marketplace of ['yahoo', 'mercari', 'yahooFleaMarket']) {
    for (const slash of ['', '/']) {
        test(`Neokyo ${marketplace}${slash}: hide stored IDs and frame new IDs until reload`, () => {
            const url = `https://neokyo.com/en/search/${marketplace}${slash}?page=2`;
            const item = `https://neokyo.com/en/product/${marketplace}/m42470092884?search_phrase=test`;
            const existing = scan(url, item, true);
            assert.equal(existing.wrapper.style.display, 'none');
            assert.equal(existing.card.style.border, '4px dashed #e74c3c');
            const unseen = scan(url, item, false);
            assert.equal(unseen.card.style.backgroundColor, undefined);
            const scrolled = scan(url, item, false, true);
            assert.ok(stored(scrolled.storage, scrolled.id));
            assert.equal(scrolled.card.style.backgroundColor, '#fdf2f2');
            scrolled.tick();
            assert.equal(scrolled.wrapper.style.display, undefined);
            const reloaded = scan(url, item, false, false, scrolled.storage);
            assert.equal(reloaded.wrapper.style.display, 'none');
            assert.equal(reloaded.card.style.border, '4px dashed #e74c3c');
        });
    }
}

for (const route of ['product', 'auction']) {
    test(`ZenMarket ${route} results hide old IDs and frame new IDs until reload`, () => {
        const url = 'https://zenmarket.jp/en/search.aspx?ucid=6585';
        const item = `https://zenmarket.jp/${route}.aspx?itemCode=x1248934501`;
        const result = scan(url, item, true);
        assert.equal(result.wrapper.style.display, 'none');
        const scrolled = scan(url, item, false, true);
        assert.equal(scrolled.card.style.border, '4px dashed #e74c3c');
        scrolled.tick();
        assert.equal(scrolled.wrapper.style.display, undefined);
        assert.equal(scan(url, item, false, false, scrolled.storage).wrapper.style.display, 'none');
    });

    test(`ZenMarket ${route} detail remains visible and records its ID`, () => {
        const item = `https://zenmarket.jp/${route}.aspx?itemCode=x1248934501`;
        const result = scan(item, item, false);
        assert.ok(stored(result.storage, result.id));
        assert.equal(result.document.body.style.display, undefined);
        assert.equal(result.card.style.border, undefined);
        assert.equal(result.wrapper.style.display, undefined);
    });
}

for (const marketplace of ['item', 'mercari']) {
    test(`Buyee ${marketplace} results hide old IDs and frame newly seen IDs until reload`, () => {
        const url = `https://buyee.jp/${marketplace}/search`;
        const item = marketplace === 'mercari' ? 'https://buyee.jp/mercari/item/m42470092884'
            : 'https://buyee.jp/item/jdirectitems/auction/x1248934501';
        assert.equal(scan(url, item, true).card.style.display, 'none');
        const result = scan(url, item, false, true, undefined, marketplace === 'mercari');
        assert.ok(stored(result.storage, result.id));
        assert.equal(result.card.style.border, '4px dashed #e74c3c');
        result.tick();
        assert.equal(result.card.style.display, undefined);
        assert.equal(scan(url, item, false, false, result.storage).card.style.display, 'none');
    });
}

test('Buyee Mercari still requires a bottom sweep to mark unseen cards', () => {
    const result = scan('https://buyee.jp/mercari/search', 'https://buyee.jp/mercari/item/m42470092884', false, true);
    assert.ok(stored(result.storage, result.id));
});

test('Buyee Mercari bottom sweep marks visible unseen cards', () => {
    const result = scan('https://buyee.jp/mercari/search', 'https://buyee.jp/mercari/item/m42470092884', false, false, undefined, true);
    assert.ok(stored(result.storage, result.id));
});

test('Buyee detail pages do not hide cards or paint frames', () => {
    const url = 'https://buyee.jp/item/jdirectitems/auction/x1248934501';
    const result = scan(url, url, true);
    assert.equal(result.card.style.display, undefined);
    assert.equal(result.card.style.border, undefined);
});

for (const pageUrl of [
    'https://buyee.jp/item/jdirectitems/auction/x1248934501',
    'https://buyee.jp/mercari/item/m42470092884',
    'https://buyee.jp/paypayfleamarket/item/z708672664'
]) {
    test(`Buyee detail recommendations frame only already-seen cards: ${pageUrl}`, () => {
        const cards = [
            createRecommendationCard(pageUrl, [null, { href: '', hasHref: true }, '/mercari/item/2JYT9KEfHQbS7hkiqhqnLD?conversionType=Mercari_DirectSearch']),
            createRecommendationCard(pageUrl, ['/paypayfleamarket/item/z708672664?conversionType=jdirectitems_auction_DirectSearch']),
            createRecommendationCard(pageUrl, ['https://buyee.jp/item/jdirectitems/auction/1248800526?conversionType=mypage_watch_list']),
            createRecommendationCard(pageUrl, ['https://buyee.jp/item/jdirectitems/auction/x1248934501']),
            createRecommendationCard(pageUrl, ['/mercari/item/mUnseenItem', '/mercari/item/mUnseenItem']),
            createRecommendationCard(pageUrl, [null, { href: '', hasHref: true }, '/watch/list', '/help'])
        ];
        const storage = {
            buyee_item_registry: {
                '2JYT9KEfHQbS7hkiqhqnLD': 'hide',
                z708672664: 'hide',
                '1248800526': 'hide',
                x1248934501: 'hide'
            },
            buyee_item_registry_migrated_origins: ['https://buyee.jp'],
            buyee_item_registry_legacy_cleanup_origins: ['https://buyee.jp']
        };

        const result = scanBuyeeDetailRecommendations(pageUrl, cards, storage);

        for (const card of cards.slice(0, 4)) {
            assert.equal(card.style.border, '4px dashed #e74c3c');
            assert.equal(card.style.backgroundColor, '#fdf2f2');
            assert.equal(card.style.display, undefined);
        }
        for (const card of cards.slice(4)) {
            assert.equal(card.style.border, undefined);
            assert.equal(card.style.backgroundColor, undefined);
            assert.equal(card.style.display, undefined);
        }

        const written = batchWrites(result);
        assert.equal(written.length, 1, 'only the migration; known cards are not recorded again');
        assert.deepEqual(Object.keys(result.storage[written[0]].items).sort(), ['/1248800526', '/2JYT9KEfHQbS7hkiqhqnLD', '/x1248934501', '/z708672664']);
        assert.equal(result.events.length, 0);
        assert.equal(result.body.children.length, 0);
        assert.equal(result.document.title, 'Item results');
        assert.equal(pendingTimers(result, 'tryAutoReload').length, 0);
    });
}

test('Buyee detail recommendations frame IDs saved by another tab after page load without writing in that visit', () => {
    const pageUrl = 'https://buyee.jp/item/jdirectitems/auction/x1248934501';
    const cards = [createRecommendationCard(pageUrl, ['/mercari/item/mLateJoin'])];
    const storage = {
        buyee_item_registry: {},
        buyee_item_registry_migrated_origins: ['https://buyee.jp'],
        buyee_item_registry_legacy_cleanup_origins: ['https://buyee.jp']
    };

    const firstVisit = scanBuyeeDetailRecommendations(pageUrl, cards, storage);
    assert.equal(cards[0].style.border, undefined);

    firstVisit.fromOtherTab('outbox_other', outbox({ '/mLateJoin': { s: minuteNow() } }));
    firstVisit.tick();
    assert.equal(cards[0].style.border, '4px dashed #e74c3c');
    assert.equal(cards[0].style.display, undefined);
    assert.deepEqual(batchWrites(firstVisit), []);
    assert.equal(firstVisit.events.length, 0);

    const afterReloadCards = [createRecommendationCard(pageUrl, ['/mercari/item/mLateJoin'])];
    const afterReload = scanBuyeeDetailRecommendations(pageUrl, afterReloadCards, storage);
    assert.equal(afterReloadCards[0].style.border, '4px dashed #e74c3c');
    assert.equal(batchWrites(afterReload).length, 0, 'a known item is not recorded again');
    assert.equal(afterReload.events.length, 0);
});

test('Buyee detail recommendations mark unseen cards only after scroll-past and keep writes idempotent', () => {
    const pageUrl = 'https://buyee.jp/item/jdirectitems/auction/x1248934501';
    let delayedPosition = { top: 920, bottom: 1080 };
    const cards = [];
    const storage = {
        buyee_item_registry: { delayedSeen: 'hide' },
        buyee_item_registry_migrated_origins: ['https://buyee.jp'],
        buyee_item_registry_legacy_cleanup_origins: ['https://buyee.jp']
    };

    const result = scanBuyeeDetailRecommendations(pageUrl, cards, storage);
    cards.push(createRecommendationCard(pageUrl, ['/mercari/item/delayedSeen']));
    cards.push(createRecommendationCard(pageUrl, ['/mercari/item/delayedUnseen'], () => delayedPosition));

    result.tick();
    assert.equal(cards[0].style.border, '4px dashed #e74c3c');
    assert.equal(cards[1].style.border, undefined);
    assert.equal(stored(storage, 'delayedUnseen'), undefined);

    delayedPosition = { top: -220, bottom: -10 };
    result.windowListeners.scroll.forEach(listener => listener());
    assert.equal(cards[1].style.border, '4px dashed #e74c3c');
    assert.ok(stored(storage, 'delayedUnseen'));
    assert.equal(cards[1].style.display, undefined);
    assert.equal(result.events.length, 0);

    const writesAfterFirstMark = batchWrites(result).length;
    result.tick();
    result.windowListeners.scroll.forEach(listener => listener());
    assert.equal(batchWrites(result).length, writesAfterFirstMark);
});

test('Buyee detail recommendations mark visible unseen cards during bottom sweep', () => {
    const pageUrl = 'https://buyee.jp/paypayfleamarket/item/z708672664';
    const cards = [createRecommendationCard(pageUrl, ['/mercari/item/mBottomSweep'])];
    const storage = {
        buyee_item_registry: {},
        buyee_item_registry_migrated_origins: ['https://buyee.jp'],
        buyee_item_registry_legacy_cleanup_origins: ['https://buyee.jp']
    };

    const result = scanBuyeeDetailRecommendations(pageUrl, cards, storage, { atBottom: true });

    assert.ok(stored(storage, 'mBottomSweep'));
    assert.equal(cards[0].style.border, '4px dashed #e74c3c');
    assert.equal(cards[0].style.display, undefined);
    assert.equal(result.events.length, 0);
    assert.ok(batchWrites(result).length > 0);

    const writesAfterFirstMark = batchWrites(result).length;
    result.tick();
    assert.equal(batchWrites(result).length, writesAfterFirstMark);
});

test('legacy Buyee localStorage is removed only after migration and shared data is kept', () => {
    const url = 'https://buyee.jp/item/search';
    const item = 'https://buyee.jp/item/jdirectitems/auction/x1248934501';
    const migrated = scan(url, item, true);
    assert.equal(migrated.legacyLocalStorage.buyee_item_registry, undefined);
    assert.ok(stored(migrated.storage, 'x1248934501'));
    assert.deepEqual(migrated.storage.buyee_item_registry_legacy_cleanup_origins, ['https://buyee.jp']);

    const unmarkedStorage = { buyee_item_registry: {}, buyee_item_registry_migrated_origins: [] };
    const unmarked = scan(url, item, false, false, unmarkedStorage);
    assert.equal(unmarked.legacyLocalStorage.buyee_item_registry, 'legacy-copy');
    assert.equal(unmarked.storage.buyee_item_registry_legacy_cleanup_origins, undefined);
});

test('search panel shows counts, temporarily reveals hidden items and backs up storage', async () => {
    const url = 'https://neokyo.com/en/search/mercari';
    const item = 'https://neokyo.com/en/product/mercari/m42470092884';
    const result = scan(url, item, true);
    result.fromOtherTab('outbox_other', outbox({ '/other': { s: minuteNow() } }));
    result.tick();
    const text = panelText(result.body);
    assert.deepEqual(text.slice(0, 2), ['Stored items: 2', 'Hidden on this page: 1']);
    assert.match(text[2], /^Next reload: (0[5-9]|10):[0-5][0-9]$/);

    const toggle = findByAction(result.body, 'toggle-hidden');
    toggle.listeners.click();
    assert.equal(result.wrapper.style.display, '');
    assert.equal(result.card.style.border, '4px dashed #e74c3c');
    assert.equal(toggle.attributes['aria-pressed'], 'true');
    result.tick();
    assert.equal(result.wrapper.style.display, '');
    toggle.listeners.click();
    assert.equal(result.wrapper.style.display, 'none');
    assert.deepEqual(Object.keys(storedItems(result.storage)).sort(), ['/m42470092884', '/other']);

    findByAction(result.body, 'backup').listeners.click();
    assert.equal(result.blobs.length, 1);
    const backup = JSON.parse(await result.blobs[0].text());
    assert.equal(backup.format, 'cross-market-seen-items-backup');
    assert.equal(backup.version, 2);
    assert.equal(backup.itemCount, 2);
    assert.deepEqual(Object.keys(backup.items).sort(), ['/m42470092884', '/other']);
    assert.deepEqual(backup.migratedOrigins, ['https://neokyo.com']);
});

test('detail pages do not show the panel', () => {
    const item = 'https://zenmarket.jp/product.aspx?itemCode=x1248934501';
    assert.equal(scan(item, item, false).body.children.length, 0);
});

test('newly seen items go to one new batch key per scan; other keys are left alone', () => {
    const url = 'https://neokyo.com/en/search/mercari';
    const item = 'https://neokyo.com/en/product/mercari/m42470092884';
    const otherTab = { items: { '/fromOtherTab': { s: minuteNow() } } };
    const result = scan(url, item, false, true, migrated({ batch_1_other: structuredClone(otherTab) }));
    const itemWrites = () => result.writes.filter(key => key !== 'update_check_at');
    assert.equal(itemWrites().length, 1);
    assert.match(itemWrites()[0], /^batch_/);
    result.tick();
    assert.equal(itemWrites().length, 1, 'a scan without new items writes nothing');
    assert.deepEqual(result.storage.batch_1_other, otherTab);
});

test('a storage write that fails keeps the items in memory and writes them at the next scan', () => {
    let failing = true;
    const url = 'https://neokyo.com/en/search/mercari';
    const item = 'https://neokyo.com/en/product/mercari/m42470092884';
    const result = scan(url, item, false, true, migrated(), false, {
        allowErrors: true,
        setValue(key, value, storage) {
            if (failing && key.startsWith('batch_')) throw new Error('quota exceeded');
            storage[key] = structuredClone(value);
        }
    });
    assert.equal(stored(result.storage, result.id), undefined);
    assert.equal(result.errors.length, 1);
    assert.ok(panelText(result.body).includes('Not yet saved: 1'));
    assert.ok(panelText(result.body).includes('Storage write failed - back up and free space'));
    assert.equal(Object.keys(result.storage).filter(key => key.startsWith('batch_')).length, 0, 'nothing is read back or retried in between');
    result.tick();
    assert.equal(result.errors.length, 1, 'the same failure is reported once');
    failing = false;
    result.tick();
    assert.ok(stored(result.storage, result.id));
    assert.equal(panelText(result.body).some(text => text.startsWith('Not yet saved')), false);
    assert.equal(panelText(result.body).includes('Storage write failed - back up and free space'), false);
});

test('highlighter panel starts lower-left and remembers a move to the right', () => {
    const url = 'https://neokyo.com/en/search/mercari';
    const item = 'https://neokyo.com/en/product/mercari/m42470092884';
    const result = scan(url, item, true);
    const host = result.body.children[0];
    assert.equal(host.style.left, '12px');
    findByAction(result.body, 'move-panel').listeners.click();
    assert.equal(host.style.right, '12px');
    assert.equal(host.style.left, '');
    assert.equal(result.storage.seen_item_panel_side, 'right');
    assert.equal(scan(url, item, true, false, result.storage).body.children[0].style.right, '12px');
});

function restoreFrom(backupRegistry, answers, options = {}) {
    const url = 'https://neokyo.com/en/search/mercari';
    const item = 'https://neokyo.com/en/product/mercari/m42470092884';
    const storage = options.storage || { buyee_item_registry: { current: 'hide' }, buyee_item_registry_migrated_origins: ['https://neokyo.com'] };
    const alerts = [];
    const prompts = [];
    const confirms = [...answers];
    const result = scan(url, item, false, false, storage, false, {
        ...options,
        confirm: message => { prompts.push(message); return confirms.shift(); },
        alert: message => alerts.push(message)
    });
    const text = typeof backupRegistry === 'string' ? backupRegistry
        : JSON.stringify({ format: 'cross-market-seen-items-backup', registry: backupRegistry });
    return { result, alerts, prompts, text };
}

const legacyId = 'c1236272384,conversionType=jdirectitems_auction_DirectSearch';

const storedKeys = storage => Object.keys(storedItems(storage)).sort();

test('restore adds the file\'s items as one new batch key after a preview; stored items are kept', async () => {
    const { result, alerts, prompts, text } = restoreFrom({ restored: 'hide', current: 'kept' }, [true],
        { storage: { buyee_item_registry: { current: 'hide', old: 'hide' }, buyee_item_registry_migrated_origins: ['https://neokyo.com'] } });
    const before = structuredClone(result.storage);
    await result.restore(text);
    assert.equal(prompts[0], 'Add 1 new items. 1 incoming items already stored. 1 existing items are not in the file and will be kept.');
    assert.deepEqual(storedKeys(result.storage), ['/current', '/old', '/restored']);
    const added = batchKeys(result.storage).filter(key => !Object.hasOwn(before, key));
    assert.equal(added.length, 1);
    assert.deepEqual(Object.keys(result.storage[added[0]].items).sort(), ['/current', '/restored']);
    for (const key of batchKeys(before)) assert.deepEqual(result.storage[key], before[key], 'existing keys are untouched');
    assert.equal('seen_items_previous' in result.storage, false);
    assert.match(alerts[0], /^Restore complete: 3 items stored/);
});

test('restore works while other tabs are open and writes nothing but its new batch key', async () => {
    const browser = fakeBrowser();
    const storage = migrated({ outbox_other: outbox({ '/fromOtherTab': { s: minuteNow() } }) });
    scan(neokyoUrl, neokyoItem('mOther'), false, false, storage, false, { browser });
    const { result, alerts, text } = restoreFrom({ restored: 'hide' }, [true], { storage, browser });
    const writes = result.writes.length;
    await result.restore(text);
    const added = result.writes.slice(writes);
    assert.equal(added.length, 1);
    assert.match(added[0], /^batch_/);
    assert.deepEqual(storedKeys(storage), ['/fromOtherTab', '/restored']);
    assert.match(alerts[0], /^Restore complete: 2 items stored/);
});

test('restore preview cancel changes nothing', async () => {
    const { result, alerts, text } = restoreFrom({ restored: 'hide' }, [false]);
    const before = structuredClone(result.storage);
    await result.restore(text);
    assert.deepEqual(result.storage, before);
    assert.equal(alerts.length, 0);
});

test('backups are written as version 2 with times and imported with them, however old', async () => {
    const seenAt = minuteNow() - 2 * DAY_MINUTES;
    const oldAt = minuteNow() - 400 * DAY_MINUTES;
    const file = JSON.stringify({ format: 'cross-market-seen-items-backup', version: 2,
        items: { '/kept': { s: seenAt }, '/badTime': { s: 'x' }, '/old': { s: oldAt }, 'no-slash': { s: seenAt }, '/notObject': 5 } });
    const { result, prompts } = restoreFrom(file, [true, true]);
    await result.restore(file);
    assert.match(prompts[0], /^2 entries in the file are invalid and cannot be fixed:\n\n"no-slash": not a valid item entry\n"\/notObject": not a valid item entry\n\n/);
    assert.doesNotMatch(prompts[1], /skipped|removed/);
    const items = storedItems(result.storage);
    assert.equal(items['/kept'].s, seenAt);
    assert.ok(items['/badTime'].s >= minuteNow() - 1);
    assert.equal(items['/old'].s, oldAt);

    findByAction(result.body, 'backup').listeners.click();
    const backup = JSON.parse(await result.blobs.at(-1).text());
    assert.equal(backup.version, 2);
    assert.equal(backup.itemCount, 4);
    assert.equal(backup.items['/kept'].s, seenAt);
    assert.equal(backup.items['/old'].s, oldAt);
});

test('import accepts colon IDs and fixes legacy IDs in the preview', async () => {
    const { result, prompts, text } = restoreFrom({ 'matsucame:10074308': 'hide', [legacyId]: 'hide' }, [true]);
    await result.restore(text);
    assert.match(prompts[0], /\n\n1 legacy IDs will be fixed \(e\.g\. "c1236272384,conversionType=jdirectitems_auction_DirectSearch" -> "c1236272384"\)\.$/);
    assert.deepEqual(storedKeys(result.storage), ['/c1236272384', '/current', '/matsucame:10074308']);
});

test('import lists unfixable entries and skips them only when confirmed', async () => {
    const backup = { good: 'hide', 'bad id': 'hide', num: 5 };
    const skipped = restoreFrom(backup, [true, true]);
    await skipped.result.restore(skipped.text);
    assert.match(skipped.prompts[0], /^2 entries in the file are invalid and cannot be fixed:\n\n"bad id": character " " not allowed\n"num": value is a number, not text\n\nSkip them and continue the restore\?$/);
    assert.deepEqual(storedKeys(skipped.result.storage), ['/current', '/good']);

    const cancelled = restoreFrom(backup, [false]);
    await cancelled.result.restore(cancelled.text);
    assert.match(cancelled.prompts[0], /continue the restore\?$/);
    assert.equal(cancelled.prompts.length, 1);
    assert.deepEqual(storedKeys(cancelled.result.storage), ['/current']);
});

test('import lists at most ten invalid entries in the dialog', async () => {
    const backup = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`bad.${i}`, 'hide']));
    const { result, prompts, text } = restoreFrom(backup, [false]);
    await result.restore(text);
    assert.match(prompts[0], /"bad\.9": character "\." not allowed\n\.\.\.and 2 more \(see console\)/);
});

test('import rejects files that are not seen-item backups', async () => {
    for (const text of ['not json', JSON.stringify({ registry: { a: 'hide' } }),
        JSON.stringify({ format: 'cross-market-seen-items-backup', registry: ['a'] }),
        JSON.stringify({ format: 'cross-market-seen-items-backup', version: 2, items: ['a'] })]) {
        const restore = restoreFrom(text, []);
        await restore.result.restore(text);
        assert.deepEqual(storedKeys(restore.result.storage), ['/current']);
        assert.match(restore.alerts[0], /not a seen-items backup/);
    }
});

test('restore keeps every item, also above 60,000', async () => {
    const now = minuteNow();
    const items = { '/old1': { s: now - 9000 }, '/old2': { s: now - 8999 } };
    for (let i = 0; i < 60000; i++) items[`/n${i}`] = { s: now };
    const file = JSON.stringify({ format: 'cross-market-seen-items-backup', version: 2, items });
    const { result, prompts } = restoreFrom(file, [true], { storage: migrated() });
    await result.restore(file);
    assert.doesNotMatch(prompts[0], /removed/);
    const saved = unsentItems(result.storage);
    assert.equal(Object.keys(saved).length, 60002);
    assert.ok(saved['/old1'] && saved['/old2'] && saved['/n59999']);
});

test('a restore whose write fails changes nothing and says so', async () => {
    const { result, alerts, text } = restoreFrom({ restored: 'hide' }, [true], {
        allowErrors: true,
        setValue(key, value, storage) {
            if (key.startsWith('batch_') && value.items['/restored']) throw new Error('quota exceeded');
            storage[key] = structuredClone(value);
        }
    });
    const before = structuredClone(result.storage);
    await result.restore(text);
    assert.deepEqual(result.storage, before);
    assert.match(alerts[0], /^Failed: the data could not be saved\. Stored data was not changed\.$/);
});

test('data management buttons are grouped in a collapsed submenu', () => {
    const { result } = restoreFrom({}, []);
    const section = result.body.children[0].shadowRoot.children.find(node => node.tag === 'section');
    const menu = section.children.find(node => node.tag === 'details' && node.children[0].textContent === 'Locally');
    assert.equal(menu.open, undefined);
    assert.equal(menu.children[0].tag, 'summary');
    assert.equal(menu.children[0].textContent, 'Locally');
    assert.deepEqual(menu.children[1].children.map(node => node.attributes['data-action']), ['backup', 'restore', 'reset-local']);
    assert.deepEqual(section.children.filter(node => node.tag === 'button').map(node => node.attributes['data-action']), ['backup-now', 'send-all', 'toggle-hidden', 'toggle-start-at-top', 'move-panel']);
});

test('invalid item IDs are not recorded', () => {
    const result = scan('https://zenmarket.jp/en/search.aspx', 'https://zenmarket.jp/product.aspx?itemCode=bad%20id', false, true);
    assert.deepEqual(storedItems(result.storage), {});
    assert.deepEqual(batchWrites(result), []);
});

test('item IDs longer than 100 characters are not recorded', () => {
    const tooLong = scan('https://zenmarket.jp/en/search.aspx', `https://zenmarket.jp/product.aspx?itemCode=${'a'.repeat(101)}`, false, true);
    assert.deepEqual(storedItems(tooLong.storage), {});
    const longest = scan('https://zenmarket.jp/en/search.aspx', `https://zenmarket.jp/product.aspx?itemCode=${'a'.repeat(100)}`, false, true);
    assert.ok(stored(longest.storage, 'a'.repeat(100)));
});

test('import treats IDs longer than 100 characters as invalid', async () => {
    const tooLong = 'a'.repeat(101);
    const skipped = restoreFrom({ good: 'hide', [tooLong]: 'hide', [`${tooLong},conversionType=x`]: 'hide' }, [true, true]);
    await skipped.result.restore(skipped.text);
    assert.match(skipped.prompts[0], /^2 entries in the file are invalid and cannot be fixed:\n\n"a{101}": longer than 100 characters\n"a{101},conversionType=x": longer than 100 characters\n\n/);
    assert.deepEqual(storedKeys(skipped.result.storage), ['/current', '/good']);
});
test('late shared-storage updates do not hide or frame cards in this visit', () => {
    const result = scan('https://neokyo.com/en/search/mercari', 'https://neokyo.com/en/product/mercari/m42470092884', false);
    result.fromOtherTab('outbox_other', outbox({ [`/${result.id}`]: { s: minuteNow() } }));
    result.tick();
    assert.equal(result.wrapper.style.display, undefined);
    assert.equal(result.card.style.border, undefined);
});

const neokyoUrl = 'https://neokyo.com/en/search/mercari';
const neokyoItem = id => `https://neokyo.com/en/product/mercari/${id}`;
const hiddenAtLoad = (id, storage) => scan(neokyoUrl, neokyoItem(id), false, false, structuredClone(storage)).wrapper.style.display === 'none';

test('seen items are written to a new batch key with minute timestamps', () => {
    const before = minuteNow();
    const result = scan(neokyoUrl, neokyoItem('m42470092884'), false, true, migrated());
    const [key] = batchKeys(result.storage);
    assert.match(key, /^batch_\d{13}_\w+$/);
    assert.deepEqual(Object.keys(result.storage[key].items), ['/m42470092884']);
    const { s } = result.storage[key].items['/m42470092884'];
    assert.ok(s >= before && s <= minuteNow());
    assert.ok(result.tab().seenTabId);
    assert.equal(result.writes.includes('buyee_item_registry'), false);
});

test('the legacy registry is copied once into a batch key and kept for a downgrade', () => {
    const legacy = { x1248934501: 'hide', [legacyId]: 'hide', 'bad id': 'hide' };
    const storage = { buyee_item_registry: structuredClone(legacy), buyee_item_registry_migrated_origins: ['https://neokyo.com'] };
    const first = scan(neokyoUrl, neokyoItem('x1248934501'), false, false, storage);
    assert.equal(first.wrapper.style.display, 'none');
    const migratedKey = batchKeys(storage).find(key => storage[key].items['/c1236272384']);
    assert.deepEqual(Object.keys(storage[migratedKey].items).sort(), ['/c1236272384', '/x1248934501']);
    assert.ok(storage[migratedKey].items['/x1248934501'].s >= minuteNow() - 1);
    assert.deepEqual(storage.buyee_item_registry, legacy);
    assert.equal(typeof storage.seen_storage_migrated_at, 'number');

    storage.buyee_item_registry.x999 = 'hide';
    const keys = batchKeys(storage);
    scan(neokyoUrl, neokyoItem('x999'), false, false, storage);
    assert.deepEqual(batchKeys(storage), keys);
});

test('items are kept however long ago they were seen, marked or not', () => {
    const now = minuteNow();
    const storage = migrated({
        outbox_old: outbox({
            '/mWeek': { s: now - 7 * DAY_MINUTES - 1 },
            '/mYear': { s: now - 400 * DAY_MINUTES },
            '/mHideOld': { s: now - 400 * DAY_MINUTES, m: 'hide' }
        })
    });
    for (const id of ['mWeek', 'mYear', 'mHideOld']) assert.equal(hiddenAtLoad(id, storage), true, id);
});

test('stored times outside 2020 to now plus 10 minutes count as seen now', () => {
    const now = minuteNow();
    const storage = migrated({ outbox_old: outbox({ '/mText': { s: 'hide' }, '/mFuture': { s: now + 60 }, '/mAncient': { s: 1 }, '/mMissing': {} }) });
    for (const id of ['mText', 'mFuture', 'mAncient', 'mMissing']) assert.equal(hiddenAtLoad(id, storage), true, id);
});

test('items already known at page load are not recorded or sent again; new items and clicks still are', async t => {
    const server = await newServer(t);
    const old = minuteNow() - 3 * DAY_MINUTES;
    const storage = syncStorage(server, { batch_1_old: { items: { '/m42470092884': { s: old } } } });
    const known = await syncScan(server, storage);
    assert.equal(known.wrapper.style.display, 'none');
    known.tick();
    assert.deepEqual(batchWrites(known), [], 'a hidden card writes nothing');
    await sendNow(known, server);
    assert.deepEqual(server.requests.find(request => request.name === 'push_seen').args.entries, { '/m42470092884': old }, 'only the first seen time is sent');
    const reloaded = await syncScan(server, storage);
    reloaded.tick();
    await sendNow(reloaded, server);
    assert.deepEqual(batchWrites(reloaded), []);
    assert.deepEqual(server.requests, [], 'a reload with only known cards sends nothing');
    clickEye(reloaded);
    reloaded.link.href = neokyoItem('mNew');
    reloaded.tick();
    assert.equal(batchWrites(reloaded).length, 2, 'the click and the new item');
    const zenItem = 'https://zenmarket.jp/product.aspx?itemCode=x1248934501';
    const zenStorage = migrated({ batch_1_old: { items: { '/x1248934501': { s: old } } } });
    assert.deepEqual(batchWrites(scan(zenItem, zenItem, false, false, zenStorage)), [], 'a known detail page item writes nothing');
});

test('items written by another tab after load count as stored and are not marked again', () => {
    const result = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, migrated());
    result.fromOtherTab('batch_1_other', { items: { '/m42470092884': { s: minuteNow() }, '/mOther': { s: minuteNow() } } });
    result.card.getBoundingClientRect = () => ({ top: -200, bottom: -10 });
    result.tick();
    assert.equal(result.card.style.border, undefined);
    assert.deepEqual(batchWrites(result), []);
    assert.equal(panelText(result.body)[0], 'Stored items: 2');
});

const SEEN_BORDER = '4px dashed #e74c3c';
const MARKED_BORDER = '4px solid #8b5a2b';
const eyeButtons = result => result.card.children.filter(node => node.attributes?.['data-action'] === 'hide-forever');
function clickEye(result) {
    const event = { prevented: 0, stopped: 0, preventDefault() { this.prevented++; }, stopPropagation() { this.stopped++; } };
    eyeButtons(result)[0].listeners.click(event);
    return event;
}

test('search cards get one hide-forever button that does not open the item', () => {
    const result = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, migrated());
    result.tick();
    assert.equal(eyeButtons(result).length, 1);
    const [button] = eyeButtons(result);
    assert.equal(button.attributes.title, 'Hide forever');
    assert.equal(button.children[0].tag, 'svg');
    const event = clickEye(result);
    assert.equal(event.prevented, 1);
    assert.equal(event.stopped, 1);
});

test('clicking the eye hides the card at once and stores a hide mark', () => {
    const before = Date.now();
    const result = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, migrated());
    clickEye(result);
    assert.equal(result.wrapper.style.display, 'none');
    assert.equal(result.card.style.border, MARKED_BORDER);
    const entry = unsentItems(result.storage)['/m42470092884'];
    assert.equal(entry.m, 'hide');
    assert.ok(entry.mt >= before);
    assert.ok(entry.s >= minuteNow() - 1);
    assert.equal(panelText(result.body)[1], 'Hidden on this page: 1');
    result.tick();
    assert.equal(result.wrapper.style.display, 'none');
    assert.equal(result.card.style.border, MARKED_BORDER);
});

test('show hidden items shows marked cards in brown and the eye unmarks them', () => {
    const storage = migrated({ outbox_other: outbox({ '/m42470092884': { s: minuteNow(), m: 'hide', mt: 1000 } }) });
    const result = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, storage);
    assert.equal(result.wrapper.style.display, 'none');
    findByAction(result.body, 'toggle-hidden').listeners.click();
    assert.equal(result.wrapper.style.display, '');
    assert.equal(result.card.style.border, MARKED_BORDER);
    assert.equal(result.card.style.backgroundColor, '#f3e9dc');
    clickEye(result);
    assert.equal(unsentItems(result.storage)['/m42470092884'].m, 'none');
    assert.equal(result.card.style.border, SEEN_BORDER);
    result.tick();
    assert.equal(result.card.style.border, SEEN_BORDER);
});

test('repeated clicks keep only the last mark state', () => {
    const result = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, migrated());
    clickEye(result);
    clickEye(result);
    clickEye(result);
    assert.equal(batchWrites(result).length, 3, 'one batch key per click');
    assert.deepEqual(Object.keys(unsentItems(result.storage)), ['/m42470092884']);
    assert.equal(unsentItems(result.storage)['/m42470092884'].m, 'hide');
});

test('the newest mark change wins across outboxes of one browser', () => {
    const now = minuteNow();
    const style = (hideAt, noneAt) => {
        const storage = migrated({
            outbox_a: outbox({ '/m42470092884': { s: now, m: 'hide', mt: hideAt } }),
            outbox_b: outbox({ '/m42470092884': { s: now, m: 'none', mt: noneAt } })
        });
        const result = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, storage);
        return result.card.style.border;
    };
    assert.equal(style(2000, 1000), MARKED_BORDER);
    assert.equal(style(1000, 2000), SEEN_BORDER);
});

test('more than 20,000 hide marks show a warning', () => {
    const now = minuteNow();
    const items = {};
    for (let i = 0; i <= 20000; i++) items[`/h${i}`] = { s: now, m: 'hide', mt: 1 };
    const result = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, migrated({ outbox_other: outbox(items) }));
    assert.ok(panelText(result.body).includes('Hide-forever list over 20,000 items'));
    const few = scan(neokyoUrl, neokyoItem('m42470092884'), false, false, migrated());
    assert.equal(panelText(few.body).some(text => text.startsWith('Hide-forever')), false);
});

test('detail pages and recommendation cards get no hide-forever button', () => {
    const item = 'https://zenmarket.jp/product.aspx?itemCode=x1248934501';
    assert.equal(eyeButtons(scan(item, item, false)).length, 0);
    const pageUrl = 'https://buyee.jp/item/jdirectitems/auction/x1248934501';
    const cards = [createRecommendationCard(pageUrl, ['/mercari/item/mUnseen'])];
    cards[0].children = [];
    cards[0].append = (...nodes) => cards[0].children.push(...nodes);
    scanBuyeeDetailRecommendations(pageUrl, cards);
    assert.equal(cards[0].children.length, 0);
});

function pendingTimers(result, name) {
    return result.timers.filter(timer => timer?.callback.name === name);
}

function pendingIntervals(result, name) {
    return result.intervals.filter(interval => interval?.callback.name === name);
}

function fireTimer(result, name) {
    const [timer] = pendingTimers(result, name);
    result.timers[result.timers.indexOf(timer)] = null;
    timer.callback();
}

test('unseen items cycle a two-color alarm emoji in the tab title until all are seen', () => {
    const result = scan('https://neokyo.com/en/search/mercari', 'https://neokyo.com/en/product/mercari/m42470092884', false);
    assert.equal(result.document.title, '\u{1F534} (1) Item results');
    const [blink] = pendingTimers(result, 'blink');
    assert.ok(blink.ms >= 300 && blink.ms <= 1000);
    fireTimer(result, 'blink');
    assert.equal(result.document.title, '\u{1F535} (1) Item results');
    fireTimer(result, 'blink');
    assert.equal(result.document.title, '\u{1F534} (1) Item results');
    assert.equal(pendingTimers(result, 'blink').length, 1);
    result.tick();
    assert.equal(pendingTimers(result, 'blink').length, 1);

    result.card.getBoundingClientRect = () => ({ top: -200, bottom: -10 });
    result.tick();
    assert.equal(result.document.title, 'Item results');
    assert.equal(pendingTimers(result, 'blink').length, 0);
});

test('seen items and detail pages do not blink the tab title', () => {
    assert.equal(scan('https://neokyo.com/en/search/mercari', 'https://neokyo.com/en/product/mercari/m42470092884', true).document.title, 'Item results');
    const item = 'https://zenmarket.jp/product.aspx?itemCode=x1248934501';
    assert.equal(scan(item, item, false).document.title, 'Item results');
});

test('search pages reload after 5-10 min and postpone one minute after a recent scroll', () => {
    let now = 1000000;
    const result = scan('https://neokyo.com/en/search/mercari', 'https://neokyo.com/en/product/mercari/m42470092884', true, false, undefined, false, { now: () => now });
    const [first] = pendingTimers(result, 'tryAutoReload');
    assert.ok(first.ms >= 300000 && first.ms <= 600000);

    result.windowListeners.scroll.forEach(listener => listener());
    now += 10000;
    fireTimer(result, 'tryAutoReload');
    assert.equal(result.reloads(), 0);
    assert.equal(pendingTimers(result, 'tryAutoReload')[0].ms, 60000);

    now += 60000;
    fireTimer(result, 'tryAutoReload');
    assert.equal(result.reloads(), 1);
});

test('reload countdown ticks and resets when a reload is postponed', () => {
    let now = 1000000;
    const result = scan('https://neokyo.com/en/search/mercari', 'https://neokyo.com/en/product/mercari/m42470092884', true, false, undefined, false, { now: () => now });
    const countdownText = () => panelText(result.body).find(text => text.startsWith('Next reload:'));
    const initialSeconds = countdownText().match(/(\d+):(\d+)$/).slice(1).map(Number);
    const [initialInterval] = pendingIntervals(result, 'updateReloadCountdown');
    assert.equal(initialInterval.ms, 1000);

    now += 1000;
    initialInterval.callback();
    const [minutes, seconds] = countdownText().match(/(\d+):(\d+)$/).slice(1).map(Number);
    assert.equal(minutes * 60 + seconds, initialSeconds[0] * 60 + initialSeconds[1] - 1);

    result.windowListeners.scroll.forEach(listener => listener());
    now += 10000;
    fireTimer(result, 'tryAutoReload');
    assert.equal(countdownText(), 'Next reload: 01:00');
    assert.equal(pendingIntervals(result, 'updateReloadCountdown').length, 1);

    now += 1000;
    pendingIntervals(result, 'updateReloadCountdown')[0].callback();
    assert.equal(countdownText(), 'Next reload: 00:59');
});

test('auto-reload waits while seen items are not saved', () => {
    const result = scan('https://neokyo.com/en/search/mercari', 'https://neokyo.com/en/product/mercari/m42470092884', false, true, undefined, false, {
        allowErrors: true,
        setValue() { throw new Error('quota exceeded'); }
    });
    fireTimer(result, 'tryAutoReload');
    assert.equal(result.reloads(), 0);
    assert.equal(pendingTimers(result, 'tryAutoReload')[0].ms, 60000);
});

test('detail pages do not schedule auto-reload', () => {
    const item = 'https://zenmarket.jp/product.aspx?itemCode=x1248934501';
    assert.equal(pendingTimers(scan(item, item, false), 'tryAutoReload').length, 0);
});

const itemLinksSource = fs.readFileSync(path.join(root, 'Cross-Platform-Item-Links.user.js'), 'utf8');
const itemLinksContext = { URL };
vm.createContext(itemLinksContext);
vm.runInContext(itemLinksSource.replace('    renderPanel();', '    globalThis.api = { identifyItem, destinationLinks };'), itemLinksContext);
const itemLinksApi = itemLinksContext.api;

const itemExamples = [
    ['https://buyee.jp/item/jdirectitems/auction/1248800526?conversionType=mypage_watch_list', 'yahoo', '1248800526'],
    ['https://buyee.jp/mercari/item/2JYT9KEfHQbS7hkiqhqnLD?conversionType=Mercari_DirectSearch', 'mercari', '2JYT9KEfHQbS7hkiqhqnLD'],
    ['https://buyee.jp/paypayfleamarket/item/z708672664?conversionType=jdirectitems_auction_DirectSearch', 'flea', 'z708672664'],
    ['https://zenmarket.jp/auction.aspx?itemCode=x1248934501&cs=4', 'yahoo', 'x1248934501'],
    ['https://zenmarket.jp/product.aspx?shop=mercari&itemCode=m42470092884', 'mercari', 'm42470092884'],
    ['https://zenmarket.jp/product.aspx?shop=yahooFleaMarket&itemCode=z708672664', 'flea', 'z708672664'],
    ['https://neokyo.com/en/product/yahoo/m1248475288', 'yahoo', 'm1248475288'],
    ['https://neokyo.com/en/product/mercari/m42470092884', 'mercari', 'm42470092884'],
    ['https://neokyo.com/en/product/yahooFleaMarket/b1249471224', 'flea', 'b1249471224']
];

for (const [href, marketplace, id] of itemExamples) {
    test(`platform links preserve marketplace and exact ID: ${href}`, () => {
        const item = itemLinksApi.identifyItem(href);
        assert.equal(item.marketplace, marketplace);
        assert.equal(item.id, id);
        const links = itemLinksApi.destinationLinks(item);
        assert.equal(links.length, 3);
        for (const link of links) {
            assert.ok(link.href);
            const destination = itemLinksApi.identifyItem(link.href);
            assert.equal(destination.id, id);
            assert.equal(destination.marketplace, marketplace);
            assert.equal(destination.site, link.site);
            assert.equal(new URL(link.href).searchParams.has('conversionType'), false);
        }
    });
}

test('platform links reject unrelated shops, invalid URLs and deceptive hosts', () => {
    for (const href of [
        'https://zenmarket.jp/product.aspx?shop=yshopping&itemCode=suntop-store_6202-25800',
        'https://zenmarket.jp/product.aspx?itemCode=m42470092884',
        'https://zenmarket.jp/auction.aspx?itemCode=',
        'https://buyee.jp.example.com/mercari/item/m42470092884',
        'https://neokyo.com/en/search/mercari',
        'https://neokyo.com/en/product/rakuma/m42470092884',
        'https://neokyo.com/en/product/mercari/m42470092884/extra',
        'https://zenmarket.jp/auction.aspx?itemCode=%3Cscript%3E',
        'not a URL'
    ]) assert.equal(itemLinksApi.identifyItem(href), null, href);
    assert.equal(itemLinksApi.identifyItem('https://neokyo.com/en/product/yahoo/m42470092884').marketplace, 'yahoo');
});

const marketplaceExamples = [
    ['https://auctions.yahoo.co.jp/jp/auction/j1248718238', 'yahoo', 'j1248718238', 'https://buyee.jp/item/jdirectitems/auction/j1248718238'],
    ['https://page.auctions.yahoo.co.jp/jp/auction/x1248934501?nocache=1', 'yahoo', 'x1248934501', 'https://buyee.jp/item/jdirectitems/auction/x1248934501'],
    ['https://jp.mercari.com/item/m42470092884', 'mercari', 'm42470092884', 'https://buyee.jp/mercari/item/m42470092884'],
    ['https://jp.mercari.com/shops/product/2JYT9KEfHQbS7hkiqhqnLD', 'mercari', '2JYT9KEfHQbS7hkiqhqnLD', 'https://buyee.jp/mercari/item/2JYT9KEfHQbS7hkiqhqnLD'],
    ['https://item.mercari.com/jp/m42470092884/', 'mercari', 'm42470092884', 'https://buyee.jp/mercari/item/m42470092884'],
    ['https://paypayfleamarket.yahoo.co.jp/item/z708672664', 'flea', 'z708672664', 'https://buyee.jp/paypayfleamarket/item/z708672664'],
    ['https://www.google.com/url?q=https://auctions.yahoo.co.jp/jp/auction/j1248718238&sa=U', 'yahoo', 'j1248718238', 'https://buyee.jp/item/jdirectitems/auction/j1248718238']
];

for (const [href, marketplace, id, buyee] of marketplaceExamples) {
    test(`marketplace links map to the Buyee item: ${href}`, () => {
        const item = itemLinksApi.identifyItem(href);
        assert.equal(item.marketplace, marketplace);
        assert.equal(item.id, id);
        assert.equal(item.source, true);
        assert.equal(itemLinksApi.destinationLinks(item).find(link => link.site === 'Buyee').href, buyee);
    });
}

test('marketplace links reject other pages and deceptive hosts; proxy links are not sources', () => {
    for (const href of [
        'https://auctions.yahoo.co.jp/category/list/2084005391/',
        'https://auctions.yahoo.co.jp/jp/auction/',
        'https://auctions.yahoo.co.jp.example.com/jp/auction/j1248718238',
        'https://jp.mercari.com/search?keyword=walkman',
        'https://jp.mercari.com/user/profile/123456',
        'https://paypayfleamarket.yahoo.co.jp/search/walkman',
        'https://www.google.com/url?q=https://example.com/jp/auction/j1',
        'https://www.google.com/search?q=walkman'
    ]) assert.equal(itemLinksApi.identifyItem(href), null, href);
    assert.equal(itemLinksApi.identifyItem('https://buyee.jp/mercari/item/m42470092884').source, false);
});

test('Google results get one Buyee link per marketplace item, inside the result title, also for later results', () => {
    const intervals = [];
    const anchor = (href, title) => {
        const heading = title ? fakeElement('h3') : null;
        return {
            href, heading, inserted: [],
            querySelector: selector => (selector === 'h3' ? heading : null),
            after(node) { this.inserted.push(node); }
        };
    };
    const buttonOf = item => item.heading?.children[0] ?? item.inserted[0];
    const thumbnail = anchor('https://auctions.yahoo.co.jp/jp/auction/j1248718238', false);
    const title = anchor('https://auctions.yahoo.co.jp/jp/auction/j1248718238', true);
    const wrapped = anchor('https://www.google.com/url?q=https%3A%2F%2Fjp.mercari.com%2Fitem%2Fm42470092884&sa=U', true);
    const untitled = anchor('https://jp.mercari.com/item/m11111111111', false);
    const proxy = anchor('https://buyee.jp/mercari/item/m1', true);
    const other = anchor('https://example.com/', true);
    const anchors = [thumbnail, title, wrapped, untitled, proxy, other];
    const body = fakeElement('body');
    vm.runInNewContext(itemLinksSource, {
        URL,
        location: new URL('https://www.google.com/search?q=sony+walkman'),
        GM_getValue: (key, fallback) => fallback,
        GM_setValue() {},
        setInterval: (callback, ms) => intervals.push({ callback, ms }),
        document: { body, createElement: fakeElement, getElementById: () => null, querySelectorAll: () => anchors }
    });
    assert.equal(body.children.length, 0, 'no panel on Google');
    assert.equal(thumbnail.inserted.length, 0, 'the title link of the same item gets the button');
    assert.equal(title.inserted.length, 0, 'not after the link, where Google lays out its own blocks');
    assert.equal(title.heading.children.length, 1, 'inside the title, after its text');
    const button = buttonOf(title);
    assert.equal(button.href, 'https://buyee.jp/item/jdirectitems/auction/j1248718238');
    assert.equal(button.attributes['data-action'], 'open-on-buyee');
    let stopped = 0;
    button.listeners.click({ stopPropagation: () => stopped++ });
    assert.equal(stopped, 1, 'the click does not reach the result link');
    assert.equal(buttonOf(wrapped).href, 'https://buyee.jp/mercari/item/m42470092884');
    assert.equal(buttonOf(untitled).href, 'https://buyee.jp/mercari/item/m11111111111', 'a link without a title gets it after the link');
    assert.equal(proxy.heading.children.length + other.heading.children.length, 0);
    const later = anchor('https://paypayfleamarket.yahoo.co.jp/item/z708672664', true);
    anchors.push(later);
    assert.equal(intervals.length, 1);
    intervals[0].callback();
    assert.equal(buttonOf(later).href, 'https://buyee.jp/paypayfleamarket/item/z708672664');
    assert.equal(title.heading.children.length + wrapped.heading.children.length, 2, 'no second button on a later scan');
});

test('platform panel metadata includes update URLs and does not request network grants', () => {
    new vm.Script(itemLinksSource);
    const grants = [...itemLinksSource.matchAll(/^\/\/ @grant\s+(\S+)/gm)].map(match => match[1]);
    assert.deepEqual(grants, ['GM_getValue', 'GM_setValue']);
    assert.ok(itemLinksSource.includes('// @icon         https://buyee.jp/favicon.ico'));
    assert.ok(itemLinksSource.includes('https://raw.githubusercontent.com/vladmkv/userscripts/main/Cross-Platform-Item-Links.user.js'));
    assert.equal(/\bGM_xmlhttpRequest\s*\(/.test(itemLinksSource), false);
    assert.deepEqual([...itemLinksSource.matchAll(/GM_(?:get|set)Value\((\w+)/g)].map(match => match[1]).filter(key => key !== 'PANEL_SIDE_KEY'), []);
});

test('platform panel starts lower-left and remembers a move to the right', () => {
    const store = {};
    const render = () => {
        const body = fakeElement('body');
        const context = {
            URL,
            location: new URL('https://neokyo.com/en/product/mercari/m42470092884'),
            GM_getValue: (key, fallback) => store[key] ?? fallback,
            GM_setValue: (key, value) => { store[key] = value; },
            document: { body, createElement: fakeElement, getElementById: () => null }
        };
        vm.runInNewContext(itemLinksSource, context);
        return body.children[0];
    };
    const host = render();
    assert.equal(host.style.left, '12px');
    const move = findByAction(host, 'move-panel');
    assert.equal(move.textContent, 'Move panel right');
    move.listeners.click();
    assert.equal(host.style.left, '');
    assert.equal(host.style.right, '12px');
    assert.equal(move.textContent, 'Move panel left');
    assert.equal(render().style.right, '12px');
});

test('Buyee closing countdown parses JST and follows changed or replaced closing-time rows', () => {
    let now = Date.parse('2026-10-29T12:50:00Z');
    let tick;
    let rows = [];
    const body = fakeElement('body');
    const context = {
        URL, Intl, Date: class extends Date { static now() { return now; } },
        location: new URL('https://buyee.jp/item/jdirectitems/auction/x1248934501'),
        GM_getValue: (key, fallback) => fallback,
        GM_setValue() {},
        setTimeout() {},
        clearTimeout() {},
        clearInterval() {},
        setInterval(callback, delay) { tick = callback; assert.equal(delay, 1000); },
        document: {
            body, createElement: fakeElement, getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => rows
        }
    };
    vm.runInNewContext(itemLinksSource, context);
    const panel = body.children[0].shadowRoot.children.find(element => element.tag === 'nav');
    const [closing, countdown] = panel.children;
    assert.equal(closing.hidden, true);
    const value = { textContent: '29 Oct 2026 21:52:00' };
    const makeRow = field => ({
        querySelector: selector => selector === '.itemDetail__listName'
            ? { textContent: 'Closing Time (JST)' } : field
    });
    rows = [makeRow(value)];
    tick();
    assert.equal(closing.hidden, false);
    assert.match(closing.textContent, /29 Oct 2026.*14:52:00 EET/);
    assert.equal(countdown.textContent, 'Time left: 00:02:00');
    now += 1000;
    tick();
    assert.equal(countdown.textContent, 'Time left: 00:01:59');
    now -= 1000;
    value.textContent = '29 Oct 2026 21:57:00';
    tick();
    assert.equal(countdown.textContent, 'Time left: 00:07:00');
    rows = [makeRow({ textContent: '29 Oct 2026 21:49:00' })];
    tick();
    assert.equal(countdown.textContent, 'Closing time reached');
    rows = [makeRow({ textContent: '29 Jul 2027 21:52:00' })];
    tick();
    assert.match(closing.textContent, /29 Jul 2027.*15:52:00 EEST/);
    rows = [makeRow({ textContent: 'Unavailable' })];
    tick();
    assert.equal(countdown.hidden, true);
});

test('auction price comes from the Current Price block, not from other price blocks', () => {
    const context = {};
    vm.runInNewContext(itemLinksSource.replace('    renderPanel();', '    globalThis.api = { readAuctionDetails };'), context);
    const block = (label, text) => ({
        querySelector: selector => (selector === 'dt' ? { textContent: ` ${label} ` } : selector === '.price' ? { textContent: text } : null)
    });
    const pageWith = blocks => ({ querySelectorAll: selector => (selector === 'dl.current_price' ? blocks : []) });
    const { readAuctionDetails } = context.api;
    assert.equal(readAuctionDetails(pageWith([block('Buyout Price', '9,999 YEN'), block('Current Price', '1,234 YEN (Tax 0 yen)')])).price, '1,234 YEN');
    assert.equal(readAuctionDetails(pageWith([block('Buyout Price', '9,999 YEN')])).price, null, 'no Current Price block, no price');
});

test('closing-time parsing rejects invalid dates and countdown handles days and partial seconds', () => {
    const context = {};
    vm.runInNewContext(itemLinksSource.replace('    renderPanel();',
        '    globalThis.api = { parseClosingTime, formatTimeRemaining };'), context);
    const { parseClosingTime, formatTimeRemaining } = context.api;
    assert.equal(parseClosingTime(' 29 Oct 2026 21:52:00 '), Date.parse('2026-10-29T12:52:00Z'));
    assert.equal(parseClosingTime('01 Jan 2027 00:30:00'), Date.parse('2026-12-31T15:30:00Z'));
    for (const text of ['31 Feb 2026 21:52:00', '00 Oct 2026 21:52:00', '29 Oct 2026 24:00:00',
        '29 Oct 2026 21:60:00', '29 Oct 2026 21:52:60', '29 Xxx 2026 21:52:00', '']) {
        assert.equal(parseClosingTime(text), null, text);
    }
    assert.equal(formatTimeRemaining(90061000, 0), 'Time left: 1d 01:01:01');
    assert.equal(formatTimeRemaining(1, 0), 'Time left: 00:00:01');
    assert.equal(formatTimeRemaining(0, 0), 'Closing time reached');
});

function auctionMonitor(initialClosingTime = '29 Oct 2026 21:52:00') {
    let now = Date.parse('2026-10-29T12:50:00Z');
    let tick;
    let response;
    const requests = [];
    const timers = new Map();
    const intervals = new Map();
    let reloads = 0;
    let nextTimer = 0;
    const makePage = (time, yen = '500', title = 'Auction') => {
        const closingRow = { querySelector: selector => ({ textContent:
            selector === '.itemDetail__listName' ? 'Closing Time (JST)' : time }) };
        const priceBlock = { querySelector: selector => ({ textContent:
            selector === 'dt' ? 'Current Price' : `${yen} YEN (Tax 0 yen)` }) };
        return {
            title,
            querySelectorAll: selector => selector === 'dl.current_price' ? [priceBlock] : [closingRow],
            querySelector: () => ({ textContent: `${yen} YEN (Tax 0 yen)` })
        };
    };
    const page = makePage(initialClosingTime, '500', 'Auction item');
    const location = new URL('https://buyee.jp/item/jdirectitems/auction/x1248934501');
    location.reload = () => { reloads++; };
    const panel = fakeElement('nav');
    const context = {
        URL, Intl, AbortController,
        Math: Object.assign(Object.create(Math), { random: () => 0 }),
        Date: class extends Date { static now() { return now; } },
        location,
        document: { ...page, createElement: fakeElement },
        DOMParser: class { parseFromString(text, type) { assert.equal(type, 'text/html'); return text; } },
        setInterval(callback) { tick = callback; intervals.set(++nextTimer, callback); return nextTimer; },
        clearInterval(handle) { intervals.delete(handle); },
        setTimeout(callback, delay) { timers.set(++nextTimer, { callback, delay }); return nextTimer; },
        clearTimeout(handle) { timers.delete(handle); },
        fetch: async (url, options) => { requests.push({ url, options }); return await response; }
    };
    vm.runInNewContext(itemLinksSource.replace('    renderPanel();', '    globalThis.start = startClosingCountdown;'), context);
    context.start(panel);
    const check = () => {
        const [handle, timer] = [...timers].find(([, entry]) => entry.callback.name === 'checkAuction');
        timers.delete(handle);
        return timer.callback();
    };
    return {
        panel, requests, timers, check, tick: () => tick(), makePage,
        document: context.document, intervals, reloads: () => reloads,
        nextDelay: () => [...timers.values()].find(timer => timer.callback.name === 'checkAuction')?.delay,
        blink() {
            const [handle, timer] = [...timers].find(([, entry]) => entry.callback.name === 'blinkTitle');
            timers.delete(handle);
            timer.callback();
        },
        blinkDelay: () => [...timers.values()].find(timer => timer.callback.name === 'blinkTitle')?.delay,
        advance(ms) { now += ms; },
        reply(value) { response = value; },
        ok(value) { response = { ok: true, text: async () => value }; }
    };
}

test('auction checks wait until ten minutes remain without fetching a distant auction', async () => {
    const monitor = auctionMonitor('29 Oct 2026 22:50:00');
    assert.equal(monitor.panel.children[4].textContent, 'Next check: 50:00');
    assert.equal(monitor.nextDelay(), 3000000);
    assert.equal(monitor.requests.length, 0);
    monitor.advance(1000);
    await monitor.check();
    assert.equal(monitor.requests.length, 0);
    assert.equal(monitor.nextDelay(), 2999000);
    monitor.advance(2999000);
    monitor.ok(monitor.makePage('29 Oct 2026 22:50:00'));
    await monitor.check();
    assert.equal(monitor.requests.length, 1);
    assert.equal(monitor.nextDelay(), 30000);
});

test('next-check countdown includes days and hours only when needed', () => {
    const monitor = auctionMonitor('31 Oct 2026 01:00:00');
    const nextCheck = monitor.panel.children[4];
    assert.equal(nextCheck.textContent, 'Next check: 01:03:00:00');
    monitor.advance(3 * 3600000 + 1000);
    monitor.tick();
    assert.equal(nextCheck.textContent, 'Next check: 23:59:59');
    monitor.advance(23 * 3600000);
    monitor.tick();
    assert.equal(nextCheck.textContent, 'Next check: 59:59');
    monitor.advance(3598000);
    monitor.tick();
    assert.equal(nextCheck.textContent, 'Next check: 00:01');
    monitor.advance(1000);
    monitor.tick();
    assert.equal(nextCheck.textContent, 'Next check: 00:00');
});

test('auction extension beyond ten minutes pauses background checks until the window opens again', async () => {
    const monitor = auctionMonitor();
    monitor.ok(monitor.makePage('29 Oct 2026 22:10:00', '800'));
    await monitor.check();
    assert.equal(monitor.requests.length, 1);
    assert.equal(monitor.panel.children[2].textContent, 'Current price: 800 YEN');
    assert.equal(monitor.panel.children[4].textContent, 'Next check: 10:00');
    assert.equal(monitor.nextDelay(), 600000);
    monitor.advance(600000);
    await monitor.check();
    assert.equal(monitor.requests.length, 2);
    assert.equal(monitor.nextDelay(), 30000);
});

test('auction background polling updates price and extensions without stale-page overwrite or overlap', async () => {
    const monitor = auctionMonitor();
    assert.equal(monitor.nextDelay(), 7500);
    let resolve;
    monitor.reply(new Promise(done => { resolve = done; }));
    const pending = monitor.check();
    assert.equal(monitor.requests.length, 1);
    assert.equal([...monitor.timers.values()].some(timer => timer.callback.name === 'checkAuction'), false);
    resolve({ ok: true, text: async () => monitor.makePage('29 Oct 2026 21:54:00', '1,200') });
    await pending;
    const [closing, countdown, price, status] = monitor.panel.children;
    assert.match(closing.textContent, /14:54:00 EET/);
    assert.equal(price.textContent, 'Current price: 1,200 YEN');
    assert.equal(countdown.textContent, 'Time left: 00:04:00');
    assert.match(status.textContent, /^Checked:/);
    assert.equal(monitor.nextDelay(), 15000);
    monitor.advance(1000);
    monitor.tick();
    assert.equal(countdown.textContent, 'Time left: 00:03:59');
    assert.equal(price.textContent, 'Current price: 1,200 YEN');
    assert.equal(monitor.requests[0].options.cache, 'no-store');
    assert.equal(monitor.requests[0].options.redirect, 'error');
    assert.equal(monitor.requests[0].url, 'https://buyee.jp/item/jdirectitems/auction/x1248934501');
    monitor.ok(monitor.makePage('29 Oct 2026 22:00:00', '1,300'));
    await monitor.check();
    assert.equal(monitor.nextDelay(), 30000);
});

test('auction checks keep last good data on invalid pages and respect rate-limit backoff', async () => {
    const monitor = auctionMonitor();
    monitor.ok(monitor.makePage('29 Oct 2026 21:53:00', '600'));
    await monitor.check();
    monitor.ok(monitor.makePage('invalid', '700', 'Just a moment'));
    await monitor.check();
    assert.equal(monitor.panel.children[2].textContent, 'Current price: 600 YEN');
    assert.match(monitor.panel.children[3].textContent, /Security challenge or login page returned.*last checked/);
    assert.equal(monitor.nextDelay(), 30000);
    monitor.reply({ ok: false, status: 429, headers: { get: () => '120' } });
    await monitor.check();
    assert.equal(monitor.nextDelay(), 120000);
    monitor.ok(monitor.makePage('invalid'));
    await monitor.check();
    assert.equal(monitor.panel.children[2].textContent, 'Current price: 600 YEN');
});

test('final auction check continues for an extension then reloads and stops every timer when closed', async () => {
    const monitor = auctionMonitor();
    monitor.advance(150000);
    monitor.ok(monitor.makePage('29 Oct 2026 21:57:00', '750'));
    await monitor.check();
    assert.equal(monitor.panel.children[1].textContent, 'Time left: 00:04:30');
    assert.equal(monitor.reloads(), 0);
    monitor.advance(400000);
    await monitor.check();
    assert.equal(monitor.requests.length, 2);
    assert.equal(monitor.reloads(), 1);
    assert.equal(monitor.timers.size, 0);
    assert.equal(monitor.intervals.size, 0);
    assert.equal(monitor.document.title, 'Auction item');
    assert.match(monitor.panel.children[3].textContent, /Checks stopped/);
    assert.equal(monitor.panel.children[4].textContent, 'Next check: stopped');
});

test('already closed pages do not start monitoring or repeatedly reload', () => {
    const monitor = auctionMonitor('29 Oct 2026 21:49:00');
    assert.equal(monitor.requests.length, 0);
    assert.equal(monitor.reloads(), 0);
    assert.equal(monitor.timers.size, 0);
    assert.equal(monitor.intervals.size, 0);
});

test('the next request is due at closing and a failed final check retries without reloading', async () => {
    const monitor = auctionMonitor();
    monitor.advance(119000);
    monitor.ok(monitor.makePage('29 Oct 2026 21:52:00'));
    await monitor.check();
    assert.equal(monitor.nextDelay(), 1000);
    monitor.advance(1000);
    monitor.reply({ ok: false, status: 503, headers: { get: () => null } });
    await monitor.check();
    assert.equal(monitor.reloads(), 0);
    assert.equal(monitor.nextDelay(), 30000);
    monitor.advance(30000);
    monitor.ok(monitor.makePage('29 Oct 2026 21:52:00'));
    await monitor.check();
    assert.equal(monitor.reloads(), 1);
    assert.equal(monitor.timers.size, 0);
    assert.equal(monitor.intervals.size, 0);
});

test('a request started before closing needs another successful check after closing before reload', async () => {
    const monitor = auctionMonitor();
    let resolve;
    monitor.reply(new Promise(done => { resolve = done; }));
    const pending = monitor.check();
    monitor.advance(120000);
    resolve({ ok: true, text: async () => monitor.makePage('29 Oct 2026 21:52:00') });
    await pending;
    assert.equal(monitor.reloads(), 0);
    assert.equal(monitor.nextDelay(), 0);
    monitor.ok(monitor.makePage('29 Oct 2026 21:52:00'));
    await monitor.check();
    assert.equal(monitor.reloads(), 1);
});

test('auction title blinks orange at fifteen minutes and red faster toward closing', async () => {
    const monitor = auctionMonitor('29 Oct 2026 22:10:00');
    assert.equal(monitor.document.title, 'Auction item');
    assert.equal(monitor.blinkDelay(), undefined);
    monitor.advance(300000);
    monitor.tick();
    assert.equal(monitor.document.title, '\u{1F7E0} Auction item');
    assert.equal(monitor.blinkDelay(), 1000);
    monitor.blink();
    assert.equal(monitor.document.title, 'Auction item');
    monitor.advance(600000);
    monitor.tick();
    assert.equal(monitor.document.title, '\u{1F534} Auction item');
    assert.equal(monitor.blinkDelay(), 1000);
    monitor.advance(240000);
    monitor.blink();
    assert.equal(monitor.blinkDelay(), 360);
    monitor.advance(59000);
    monitor.blink();
    assert.equal(monitor.blinkDelay(), 203);
    monitor.advance(1000);
    monitor.tick();
    assert.equal(monitor.document.title, 'Auction item');
    assert.equal(monitor.blinkDelay(), undefined);
    monitor.ok(monitor.makePage('29 Oct 2026 22:30:00'));
    await monitor.check();
    assert.equal(monitor.document.title, 'Auction item');
    assert.equal(monitor.blinkDelay(), undefined);
});

test('next-check countdown ticks, shows an in-flight check and resets for rate-limit retries', async () => {
    const monitor = auctionMonitor();
    const nextCheck = monitor.panel.children[4];
    assert.equal(nextCheck.textContent, 'Next check: 00:08');
    monitor.advance(2000);
    monitor.tick();
    assert.equal(nextCheck.textContent, 'Next check: 00:06');
    let resolve;
    monitor.reply(new Promise(done => { resolve = done; }));
    const pending = monitor.check();
    assert.equal(nextCheck.textContent, 'Checking now...');
    monitor.tick();
    assert.equal(nextCheck.textContent, 'Checking now...');
    resolve({ ok: false, status: 429, headers: { get: () => '120' } });
    await pending;
    assert.match(monitor.panel.children[3].textContent, /HTTP 429.*not yet checked/);
    assert.equal(nextCheck.textContent, 'Next check: 02:00');
    monitor.advance(1000);
    monitor.tick();
    assert.equal(nextCheck.textContent, 'Next check: 01:59');
    monitor.ok(monitor.makePage('29 Oct 2026 21:54:00'));
    await monitor.check();
    assert.match(monitor.panel.children[3].textContent, /^Checked:/);
    assert.equal(nextCheck.textContent, 'Next check: 00:15');
});

test('auction failure diagnostics distinguish missing fields, network failures and timeouts', async () => {
    const monitor = auctionMonitor();
    monitor.ok(monitor.makePage('invalid'));
    await monitor.check();
    assert.match(monitor.panel.children[3].textContent, /Closing Time \(JST\) missing or invalid/);
    monitor.ok(monitor.makePage('29 Oct 2026 21:52:00', 'unavailable'));
    await monitor.check();
    assert.match(monitor.panel.children[3].textContent, /Current price missing or invalid/);
    monitor.reply({ ok: true, text: async () => { throw new TypeError('Failed to fetch'); } });
    await monitor.check();
    assert.match(monitor.panel.children[3].textContent, /TypeError: Failed to fetch/);
    const timeoutError = new Error('Aborted');
    timeoutError.name = 'AbortError';
    monitor.reply({ ok: true, text: async () => { throw timeoutError; } });
    await monitor.check();
    assert.match(monitor.panel.children[3].textContent, /Request timed out after 20 seconds/);
});

test('auction polling randomizes each interval from half to the whole selected period', () => {
    let random = 0;
    const context = { Math: Object.assign(Object.create(Math), { random: () => random }) };
    vm.runInNewContext(itemLinksSource.replace('    renderPanel();', '    globalThis.delay = auctionPollDelay;'), context);
    for (const [remaining, period] of [[300001, 60000], [300000, 30000], [120001, 30000], [120000, 15000], [-1, 15000]]) {
        random = 0;
        assert.equal(context.delay(remaining), period / 2);
        random = 0.999999;
        assert.ok(context.delay(remaining) < period && context.delay(remaining) > period * 0.99);
    }
});

test('platform button icons precede labels and use the matching site favicon URL', () => {
    const context = {
        URL,
        document: {
            createElement: tag => ({ tag, attributes: {}, setAttribute(name, value) { this.attributes[name] = value; } })
        }
    };
    vm.createContext(context);
    vm.runInContext(itemLinksSource.replace('    renderPanel();', '    globalThis.appendSiteLabel = appendSiteLabel;'), context);
    const expectedFavicons = {
        Buyee: 'https://buyee.jp/favicon.ico',
        ZenMarket: 'https://zenmarket.jp/favicon.ico',
        Neokyo: 'https://neokyo.com/favicon.ico'
    };
    for (const site of Object.keys(expectedFavicons)) {
        const control = { append(...children) { this.children = children; } };
        context.appendSiteLabel(control, site);
        const [icon, label] = control.children;
        assert.equal(label.textContent, site);
        assert.equal(icon.className, 'favicon');
        assert.equal(icon.attributes['aria-hidden'], 'true');
        assert.equal(icon.tag, 'img');
        assert.equal(icon.src, expectedFavicons[site]);
        assert.equal(icon.width, 18);
    }
    assert.match(itemLinksSource, /\.links \{[^}]*flex-direction: column/);
});