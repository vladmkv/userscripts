// ==UserScript==
// @name         Cross-Market Seen Item Highlighter
// @namespace    http://tampermonkey.net
// @version      7.48
// @updateURL    https://raw.githubusercontent.com/vladmkv/userscripts/main/Cross-Market-Seen-Item-Highlighter.user.js
// @downloadURL  https://raw.githubusercontent.com/vladmkv/userscripts/main/Cross-Market-Seen-Item-Highlighter.user.js
// @description  Tracks seen item IDs across Buyee, ZenMarket, Neokyo, and eBay search feeds.
// @author       You
// @match        *://*.buyee.jp/item/search*
// @match        *://*.buyee.jp/mercari/search*
// @match        *://*.buyee.jp/item/jdirectitems/auction/*
// @match        *://*.buyee.jp/mercari/item/*
// @match        *://*.buyee.jp/paypayfleamarket/item/*
// @match        *://zenmarket.jp/en/search.aspx*
// @match        *://zenmarket.jp/product.aspx*
// @match        *://zenmarket.jp/auction.aspx*
// @match        *://neokyo.com/en/search/yahoo*
// @match        *://neokyo.com/en/search/mercari*
// @match        *://www.ebay.com/sch/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_getTab
// @grant        GM_saveTab
// @grant        GM_getTabs
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      supabase.co
// @connect      127.0.0.1
// @connect      localhost
// @connect      raw.githubusercontent.com
// ==/UserScript==

(function() {
    'use strict';

    // --- PREFIX REGEX CONSTANT ---
    const ORIGINAL_SEARCH_REGEX = /^https?:\/\/[^\/]+\/(?:item(?:\/[^\/]+)*|mercari\/item|paypayfleamarket\/item)\/([a-zA-Z0-9_]+)(?:[\?,]|$)/;
    // Pre-sync registry { "<id>": "hide" }; read once by the migration and kept for a downgrade.
    const REGISTRY_KEY = 'buyee_item_registry';
    const MIGRATED_ORIGINS_KEY = 'buyee_item_registry_migrated_origins';
    const LEGACY_CLEANUP_ORIGINS_KEY = 'buyee_item_registry_legacy_cleanup_origins';
    const PANEL_SIDE_KEY = 'seen_item_panel_side';
    const EBAY_AUTO_RELOAD_KEY = 'seen_item_ebay_auto_reload';
    // Pages start at the top, so nothing the browser scrolled past is marked seen (task 33); on by default.
    const START_AT_TOP_KEY = 'seen_item_start_at_top';
    // Restore snapshot of 7.42; only deleted by Reset local data.
    const LEGACY_SNAPSHOT_KEY = 'seen_items_previous';
    // Items are kept in write-once batch keys until sent and in cache parts once pulled (D67). The 7.42 keys
    // "cache" and "outbox_*" are read as a cache part and as batch keys.
    const BATCH_PREFIX = 'batch_';
    const CACHE_PREFIX = 'cache_';
    const CACHE_KEY = 'cache';
    const OUTBOX_PREFIX = 'outbox_';
    const STORAGE_MIGRATED_KEY = 'seen_storage_migrated_at';
    const MINUTE_MS = 60000;
    const FIRST_VALID_MINUTE = 26297280; // 2020-01-01 UTC
    const CLOCK_TOLERANCE_MINUTES = 10;
    const MARKET_PATTERN = /^[a-z0-9]{0,20}$/;
    const MARK_PATTERN = /^[a-z]{1,20}$/;
    // Mark value of an item whose mark was removed; it must outrank older marks in other keys.
    const MARK_NONE = 'none';
    const HIDE_MARK_WARNING_COUNT = 20000;
    const BACKUP_FORMAT = 'cross-market-seen-items-backup';
    const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
    const ID_PATTERN = /^[a-zA-Z0-9_:-]+$/;
    const MAX_ID_LENGTH = 100;
    // Older Buyee extraction kept URL tracking text after a comma, e.g. "c123,conversionType=...".
    const LEGACY_ID_PATTERN = /^([a-zA-Z0-9_:-]+),/;
    const MAX_LISTED_PROBLEMS = 10;
    const RELOAD_MIN_MS = 5 * 60000;
    const RELOAD_MAX_MS = 10 * 60000;
    const RELOAD_POSTPONE_MS = 60000;
    const RECENT_SCROLL_MS = 30000;
    const BLINK_MIN_MS = 300;
    const BLINK_MAX_MS = 1000;
    const ALARM_EMOJIS = ['\u{1F534}', '\u{1F535}'];
    const SCRIPT_VERSION = typeof GM_info !== 'undefined' ? GM_info.script.version : 'unknown version';
    // The update reminder reads the header of the published file (task 42); the same file as @updateURL.
    const UPDATE_URL = 'https://raw.githubusercontent.com/vladmkv/userscripts/main/Cross-Market-Seen-Item-Highlighter.user.js';
    const UPDATE_CHECK_KEY = 'update_check';
    const UPDATE_CHECK_AT_KEY = 'update_check_at';
    const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;
    const UPDATE_CHECK_TICK_MS = 60000;
    const UPDATE_TIMEOUT_MS = 15000;
    const UPDATE_HINT = 'Tampermonkey: Check for userscript updates';
    const SYNC_URL_KEY = 'sync_url';
    const SYNC_PUBLISHABLE_KEY_KEY = 'sync_publishable_key';
    const SYNC_SESSION_KEY = 'sync_session';
    const SYNC_LAST_OK_KEY = 'sync_last_ok_at';
    const SYNC_LAST_ROUND_KEY = 'sync_last_round_at';
    const SYNC_LAST_ERROR_KEY = 'sync_last_error';
    const SYNC_TICK_MS = 3000;
    const LOCAL_FOLD_KEYS = 50;
    const CACHE_FOLD_PARTS = 8;
    // Random, so tabs that failed together do not all retry at the same moment.
    const SEND_RETRY_MIN_MS = 10000;
    const SEND_RETRY_MAX_MS = 20000;
    // HTTP 429: the server asks for fewer requests.
    const SEND_RETRY_TOO_MANY_MS = 60000;
    const REQUEST_TIMEOUT_MS = 30000;
    const SESSION_MARGIN_SECONDS = 60;
    const PUSH_CHUNK_SIZE = 5000;
    const SYNC_EMAIL_KEY = 'sync_email';
    const SYNC_PAUSED_KEY = 'sync_paused';
    const DATABASE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const DATABASE_MISMATCH_MESSAGE = 'This browser\'s data belongs to another database. Use Reset local data in the Locally group';
    // When the next retry of a failed send is due (ms); shared so every tab can show the countdown.
    const SYNC_RETRY_AT_KEY = 'sync_retry_at';
    // A Supabase project, or the local stand-in from tools/supabase-local on this PC.
    const SYNC_URL_PATTERN = /^(?:https:\/\/[a-z0-9-]+\.supabase\.co|http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5})$/;
    const DATABASE_WARNING_BYTES = 400 * 1024 * 1024;
    const LAST_BACKUP_KEY = 'last_backup_download_at';
    const DEBUG_VERBOSE_KEY = 'debug_verbose';
    const DEBUG_LOG_PREFIX = 'debug_log_';
    const DEBUG_LOG_MAX_LINES = 3000;
    const BACKUP_REMINDER_MS = 24 * 60 * 60 * 1000;
    // Shown as "Received: N items at HH:MM"; written by the leader when a round pulled rows it did not send.
    const SYNC_LAST_RECEIVED_KEY = 'sync_last_received';
    const METRICS_PREFIX = 'metrics_';
    const METRICS_WRITE_MS = 60000;
    const METRICS_CHECK_MS = 15000;
    const METRICS_KEEP_DAYS = 30;
    const METRICS_FORMAT = 'cross-market-highlighter-metrics';
    const SLOW_REQUEST_MS = 2000;
    const DAY_MS = 24 * 60 * 60 * 1000;
    // Request kinds: counter prefix and panel label.
    const METRIC_KINDS = { pushSeen: 'push_seen', setMark: 'set_mark', pullRound: 'pull_round', pullLoad: 'pull_load', refresh: 'refresh', signIn: 'sign_in' };
    const ROUND_REASONS = ['page load', 'tick', 'focus', 'send all', 'online', 'sign-in', 'reset'];
    const roundCounter = reason => `rounds${reason.split(/[^a-z]+/).map(word => word[0].toUpperCase() + word.slice(1)).join('')}`;
    // Every counter of the metrics download with its meaning and unit; names containing "Max" keep the maximum.
    const METRIC_FIELDS = Object.assign({},
        ...Object.entries({
            pushSeen: 'push_seen requests (new items sent)', setMark: 'set_mark requests (clicks sent)',
            pullRound: 'pulls inside a round of the leader', pullLoad: 'pulls at page load in a tab that is not the leader',
            refresh: 'session refresh requests', signIn: 'sign-in requests'
        }).map(([kind, text]) => ({
            [`${kind}Count`]: `${text}, count`,
            [`${kind}BytesUp`]: `${text}, request body characters`,
            [`${kind}BytesDown`]: `${text}, response text characters`,
            [`${kind}Ms`]: `${text}, total time ms`,
            [`${kind}MaxMs`]: `${text}, longest time ms`,
            [`${kind}Slow`]: `${text}, count over ${SLOW_REQUEST_MS} ms`,
            [`${kind}Failed`]: `${text}, count failed (network error, timeout or HTTP status outside 200-299)`
        })),
        {
            pullRoundRows: 'rows received by pulls in rounds, rows',
            pullRoundEmpty: 'pulls in rounds that returned no row, count',
            pullLoadRows: 'rows received by load pulls of tabs that are not the leader, rows',
            pullLoadEmpty: 'load pulls of tabs that are not the leader that returned no row, count',
            sentEntries: 'entries sent by push_seen in successful rounds, entries',
            echoRows: 'rows of a round pull whose keys the same round sent (own items coming back), rows',
            unchangedEntries: 'entries a successful round sent whose keys did not come back in its pull (the server had them), entries',
            receivedRows: 'rows of a round pull the round did not send (seen or clicked in another browser), rows',
            nullMarks: 'set_mark answered null (the server had a click at the same or a later time), count'
        },
        Object.fromEntries(ROUND_REASONS.map(reason => [roundCounter(reason), `rounds started by ${reason}, count`])),
        {
            failedRounds: 'rounds that failed, count',
            retriesScheduled: 'retries scheduled after a failed round, count',
            unsentAgeSumMs: 'batch keys deleted after a confirmed round: sum of (deletion time - write time), ms',
            unsentAgeMaxMs: 'batch keys deleted after a confirmed round: largest age, ms',
            unsentAgeCount: 'batch keys deleted after a confirmed round, count',
            newItems: 'never-seen items written to batch keys by scans, items',
            clicks: 'eye clicks, count',
            batchKeysWritten: 'batch keys written (scans, clicks, restore, folds), count',
            batchFolds: 'batch folds (after a failed round, or more than 50 keys without a server), count',
            cacheFolds: 'cache folds (more than 8 cache parts), count',
            cacheFoldMs: 'cache folds, total time ms',
            cacheFoldMaxMs: 'cache folds, longest time ms'
        });
    const NO_METRICS = { count() {} };

    function isBuyeeSite() {
        return location.hostname === 'buyee.jp' || location.hostname.endsWith('.buyee.jp');
    }

    function isZenMarketSearch() {
        return location.hostname === 'zenmarket.jp' && location.pathname.toLowerCase() === '/en/search.aspx';
    }

    function isNeokyoSearch() {
        const hostname = location.hostname.toLowerCase();
        return (hostname === 'neokyo.com' || hostname.endsWith('.neokyo.com'))
            && /^\/en\/search\/(?:yahoo|mercari|yahoofleamarket)\/?$/.test(location.pathname.toLowerCase());
    }

    function isZenMarketSite() {
        return location.hostname === 'zenmarket.jp';
    }

    function isZenMarketItemPage() {
        return isZenMarketSite() && ['/product.aspx', '/auction.aspx'].includes(location.pathname.toLowerCase());
    }

    function isBuyeeItemPage() {
        if (!isBuyeeSite()) return false;
        return /^\/(?:item\/jdirectitems\/auction|mercari\/item|paypayfleamarket\/item)\/[a-zA-Z0-9_-]+(?:\/|$)/.test(location.pathname);
    }

    function isEbaySearch() {
        return location.hostname === 'www.ebay.com' && /^\/sch\/(?:[^/]+\/)?i\.html$/i.test(location.pathname);
    }

    function isSearchPage() {
        return isZenMarketSearch() || isNeokyoSearch() || isEbaySearch()
            || (isBuyeeSite() && /^\/(?:item|mercari)\/search(?:\/|$)/.test(location.pathname));
    }

    function randomBetween(min, max) {
        return min + Math.random() * (max - min);
    }

    function isPlainObject(value) {
        return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    }

    // Buyee pages once kept their own localStorage copy; it is removed once the shared copy exists.
    function cleanupLegacyLocalStorage() {
        if (isBuyeeSite()) {
            const migratedOriginsValue = GM_getValue(MIGRATED_ORIGINS_KEY, []);
            const migratedOrigins = Array.isArray(migratedOriginsValue) ? migratedOriginsValue : [];
            const cleanupOriginsValue = GM_getValue(LEGACY_CLEANUP_ORIGINS_KEY, []);
            const cleanupOrigins = Array.isArray(cleanupOriginsValue) ? cleanupOriginsValue : [];
            const currentOrigin = location.origin;

            if (migratedOrigins.includes(currentOrigin)) {
                if (!cleanupOrigins.includes(currentOrigin)) {
                    try {
                        unsafeWindow.localStorage.removeItem(REGISTRY_KEY);
                        GM_setValue(LEGACY_CLEANUP_ORIGINS_KEY, [...cleanupOrigins, currentOrigin]);
                        console.info(`[Cross-Market Seen Item Highlighter] Removed legacy localStorage registry for ${currentOrigin}; shared Tampermonkey data is preserved.`);
                    } catch (error) {
                        console.warn(`[Cross-Market Seen Item Highlighter] Could not remove legacy localStorage registry for ${currentOrigin}.`, error);
                    }
                }
                return;
            }

            console.warn(`[Cross-Market Seen Item Highlighter] No migration marker for ${currentOrigin}; legacy localStorage was left untouched.`);
        }

        if (isZenMarketSearch()) {
            const migratedOrigins = GM_getValue(MIGRATED_ORIGINS_KEY, []);
            const migrationStatus = Array.isArray(migratedOrigins) && migratedOrigins.length > 0
                ? `Buyee migration complete for ${migratedOrigins.join(', ')}`
                : 'Buyee migration has not run yet; open a matched Buyee page to import its localStorage';
            console.info(`[Cross-Market Seen Item Highlighter] ZenMarket: ${migrationStatus}.`);
        }
    }

    function nowMinute() {
        return Math.floor(Date.now() / MINUTE_MS);
    }

    // Keys are "<market>/<id>"; the market stays empty until marketplaces are told apart.
    function itemKey(itemId) {
        return `/${itemId}`;
    }

    function isValidKey(key) {
        const slash = key.indexOf('/');
        return slash >= 0 && MARKET_PATTERN.test(key.slice(0, slash)) && isValidItemId(key.slice(slash + 1));
    }

    // A time outside 2020 to now plus the clock tolerance, including the legacy "hide", counts as seen now.
    // m is the mark and mt the time of the click that set it (milliseconds, this browser's clock).
    function normalizeEntry(entry, now) {
        const s = entry?.s;
        const normalized = { s: Number.isInteger(s) && s >= FIRST_VALID_MINUTE && s <= now + CLOCK_TOLERANCE_MINUTES ? s : now };
        if (typeof entry?.m === 'string' && MARK_PATTERN.test(entry.m)) {
            normalized.m = entry.m;
            if (Number.isInteger(entry.mt) && entry.mt > 0) normalized.mt = entry.mt;
        }
        return normalized;
    }

    function markOf(entry) {
        return entry?.m && entry.m !== MARK_NONE ? entry.m : null;
    }

    // The earlier (first) seen time wins; of two marks, the later click wins (D68).
    function mergeEntry(items, key, entry) {
        const current = items[key];
        if (!current) {
            items[key] = { ...entry };
            return;
        }
        const merged = { ...current, s: Math.min(current.s, entry.s) };
        if (entry.m !== undefined && (current.m === undefined || (entry.mt ?? 0) > (current.mt ?? 0))) {
            merged.m = entry.m;
            if (entry.mt === undefined) delete merged.mt;
            else merged.mt = entry.mt;
        }
        items[key] = merged;
    }

    // Valid items of one stored batch key or cache part. Nothing is dropped for its age (D57).
    function readItems(value, now) {
        const items = {};
        if (!isPlainObject(value?.items)) return items;
        Object.entries(value.items).forEach(([key, entry]) => {
            if (isValidKey(key)) items[key] = normalizeEntry(entry, now);
        });
        return items;
    }

    function plural(count, word) {
        return `${count} ${count === 1 ? word : /[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`}`;
    }

    // Verbose log, off by default. Each tab keeps its own newest lines under debug_log_<tab>, so tabs never
    // overwrite each other; lines before the tab id is known wait in memory. Logging never breaks the page.
    function createTrace(gm) {
        let tabId = null;
        const early = [];
        const enabled = () => gm.getValue(DEBUG_VERBOSE_KEY, false) === true;
        function write(lines) {
            const key = DEBUG_LOG_PREFIX + tabId;
            const stored = gm.getValue(key, []);
            gm.setValue(key, (Array.isArray(stored) ? stored : []).concat(lines).slice(-DEBUG_LOG_MAX_LINES));
        }
        function trace(text) {
            try {
                if (!enabled()) return;
                const line = [Date.now(), String(text)];
                if (tabId === null) early.push(line);
                else write([line]);
            } catch (error) {
                // A failing log write must not stop sync or the page.
            }
        }
        trace.setTab = id => {
            tabId = id;
            const waiting = early.splice(0);
            try {
                if (waiting.length > 0 && enabled()) write(waiting);
            } catch (error) {
                // Same as above.
            }
        };
        return trace;
    }

    // Local day of a time as YYYYMMDD, the day part of a metrics key.
    function metricsDay(ms) {
        const day = new Date(ms);
        return `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')}`;
    }

    // Adds counters into target; a counter whose name contains "Max" keeps the larger value.
    function addCounters(target, counters) {
        Object.entries(counters).forEach(([name, value]) => {
            if (!Number.isFinite(value)) return;
            target[name] = name.includes('Max') ? Math.max(target[name] ?? 0, value) : (target[name] ?? 0) + value;
        });
        return target;
    }

    // Usage metrics (task 41), counted in memory per local day. Each tab writes only its own key
    // metrics_<day>_<tab id>, at most once a minute and when the page is hidden or left. Like the verbose log this
    // holds no item data and has one writer per key, so it is an allowed exception to I1.
    function createMetrics(gm) {
        let tabId = null;
        let unwritten = {};
        let lastWriteAt = Date.now();
        const ownKey = day => `${METRICS_PREFIX}${day}_${tabId}`;

        function count(counters) {
            const nonZero = Object.fromEntries(Object.entries(counters).filter(([, value]) => value !== 0));
            if (Object.keys(nonZero).length === 0) return;
            const day = metricsDay(Date.now());
            addCounters(unwritten[day] ||= {}, nonZero);
        }

        // The key has one writer, this tab, so adding to the stored value loses nothing; a reload continues it.
        function write(force) {
            if (tabId === null || Object.keys(unwritten).length === 0) return;
            if (!force && Date.now() - lastWriteAt < METRICS_WRITE_MS) return;
            try {
                Object.entries(unwritten).forEach(([day, counters]) => {
                    const stored = gm.getValue(ownKey(day), {});
                    gm.setValue(ownKey(day), addCounters(isPlainObject(stored) ? stored : {}, counters));
                    delete unwritten[day];
                });
                lastWriteAt = Date.now();
            } catch (error) {
                // Metrics must not break the page; the counters stay for the next write.
            }
        }

        function prune() {
            const oldest = metricsDay(Date.now() - METRICS_KEEP_DAYS * DAY_MS);
            try {
                gm.listValues().filter(key => key.startsWith(METRICS_PREFIX) && key.slice(METRICS_PREFIX.length, METRICS_PREFIX.length + 8) < oldest)
                    .forEach(key => gm.deleteValue(key));
            } catch (error) {
                // Same as above.
            }
        }

        // { day: { tab id: counters } } from every stored key, plus what this tab has not written yet.
        function byDay() {
            const days = {};
            gm.listValues().filter(key => key.startsWith(METRICS_PREFIX)).forEach(key => {
                const match = /^metrics_(\d{8})_(.+)$/.exec(key);
                const stored = gm.getValue(key, null);
                if (match && isPlainObject(stored)) addCounters((days[match[1]] ||= {})[match[2]] ||= {}, stored);
            });
            Object.entries(unwritten).forEach(([day, counters]) => addCounters((days[day] ||= {})[tabId ?? 'this tab'] ||= {}, counters));
            return days;
        }

        return { count, write, prune, byDay, setTab: id => { tabId = id; } };
    }

    // Item storage (D67): write-once batch keys hold items not sent yet, cache parts hold what the server sent.
    // Any tab writes new batch keys; only the leader writes cache parts and deletes keys. It knows nothing about
    // pages or the server; gm holds the Tampermonkey storage and tab functions it needs.
    function createStore(gm, trace = () => {}, metrics = NO_METRICS) {
        const knownKeys = new Set();
        // Latest known mark per item: { m, mt }; mt 0 for a mark without a click time (7.42 cache).
        const currentMarks = new Map();
        // Items of this tab not written to a batch key yet.
        const pendingWrites = new Map();
        // Batch keys and cache parts never change, so each storage key is read once.
        const readKeys = new Set();
        const batchItemKeys = new Map();
        const partInfos = new Map();
        // Rows pulled by a tab that is not the leader stay in memory (I1).
        const memoryItems = {};
        const listeners = { ready: [], serverItems: [] };
        let tabObject = null;
        let keySequence = 0;
        let lastClickTime = 0;
        let lastWriteError = '';

        const emit = (name, ...args) => listeners[name].forEach(listener => listener(...args));
        const isBatchKey = key => key.startsWith(BATCH_PREFIX) || key.startsWith(OUTBOX_PREFIX);
        const isCacheKey = key => key === CACHE_KEY || key.startsWith(CACHE_PREFIX);
        const isItemStoreKey = key => isBatchKey(key) || isCacheKey(key);
        const itemStoreKeys = () => gm.listValues().filter(isItemStoreKey);
        const batchKeys = () => gm.listValues().filter(isBatchKey);
        const cacheKeys = () => gm.listValues().filter(isCacheKey);
        const randomText = () => Math.random().toString(36).slice(2, 8);

        // The random part separates tabs, the sequence the keys of one tab.
        function newKey(prefix) {
            const existing = new Set(gm.listValues());
            let key;
            do {
                keySequence++;
                key = `${prefix}${randomText()}${keySequence.toString(36)}`;
            } while (existing.has(key));
            return key;
        }

        function noteMark(key, entry) {
            if (entry.m === undefined) return;
            const current = currentMarks.get(key);
            if (!current || (entry.mt ?? 0) > current.mt) currentMarks.set(key, { m: entry.m, mt: entry.mt ?? 0 });
        }

        function noteItems(items) {
            Object.entries(items).forEach(([key, entry]) => {
                knownKeys.add(key);
                noteMark(key, entry);
            });
        }

        function noteStoreKey(storeKey, value, items) {
            readKeys.add(storeKey);
            if (isBatchKey(storeKey)) batchItemKeys.set(storeKey, Object.keys(items));
            if (isCacheKey(storeKey)) {
                const cursor = Number.isInteger(value?.cursor) && value.cursor >= 0 ? value.cursor : 0;
                const database = typeof value?.database === 'string' && value.database ? value.database : null;
                partInfos.set(storeKey, { cursor, database, inUse: cursor > 0 || Object.keys(items).length > 0 });
            }
            noteItems(items);
        }

        function readKey(storeKey) {
            const value = gm.getValue(storeKey, null);
            noteStoreKey(storeKey, value, readItems(value, nowMinute()));
        }

        // Reads only the keys this tab has not read yet; deleted keys are forgotten.
        function refresh() {
            const present = new Set(itemStoreKeys());
            [...readKeys].filter(key => !present.has(key)).forEach(key => {
                readKeys.delete(key);
                batchItemKeys.delete(key);
                partInfos.delete(key);
            });
            present.forEach(key => { if (!readKeys.has(key)) readKey(key); });
        }

        function mergedItems(storeKeys) {
            const now = nowMinute();
            const items = {};
            storeKeys.forEach(storeKey => {
                Object.entries(readItems(gm.getValue(storeKey, null), now)).forEach(([key, entry]) => mergeEntry(items, key, entry));
            });
            return items;
        }

        function writeKey(storeKey, value) {
            gm.setValue(storeKey, value);
            noteStoreKey(storeKey, value, value.items);
        }

        // A batch key is written once and never changed (I2).
        function writeBatch(items, reason) {
            const storeKey = newKey(`${BATCH_PREFIX}${Date.now()}_`);
            writeKey(storeKey, { items });
            metrics.count({ batchKeysWritten: 1 });
            trace(`${reason}: wrote ${storeKey} with ${plural(Object.keys(items).length, 'entry')}`);
            return storeKey;
        }

        function deleteKeys(storeKeys) {
            storeKeys.forEach(storeKey => {
                gm.deleteValue(storeKey);
                readKeys.delete(storeKey);
                batchItemKeys.delete(storeKey);
                partInfos.delete(storeKey);
            });
            if (storeKeys.length > 0) trace(`deleted ${storeKeys.join(', ')}`);
        }

        // The union is written before the keys it holds are deleted, so every item stays in storage (I4).
        function foldBatches(storeKeys, items = mergedItems(storeKeys)) {
            if (Object.keys(items).length > 0) {
                writeBatch(items, `fold of ${plural(storeKeys.length, 'batch key')}`);
                metrics.count({ batchFolds: 1 });
            }
            deleteKeys(storeKeys);
        }

        // Items found by one scan, or one click, go to one new batch key; a failed write keeps them for the next scan.
        function flush(reason = 'scan') {
            if (pendingWrites.size === 0) return;
            const items = Object.fromEntries(pendingWrites);
            try {
                writeBatch(items, reason);
                metrics.count({ newItems: Object.values(items).filter(entry => entry.m === undefined).length });
                pendingWrites.clear();
                lastWriteError = '';
            } catch (error) {
                const errorKey = `${error?.name || 'Error'}: ${error?.message || error}`;
                trace(`${reason}: writing ${plural(pendingWrites.size, 'entry')} failed (${errorKey}); kept for the next scan`);
                if (errorKey !== lastWriteError) {
                    console.error(`[Cross-Market Seen Item Highlighter] Saving ${pendingWrites.size} seen items failed; will retry at the next scan.`, error);
                    lastWriteError = errorKey;
                }
            }
        }

        function partInfo(storeKey) {
            if (!partInfos.has(storeKey)) readKey(storeKey);
            return partInfos.get(storeKey);
        }

        // The cache is complete up to the highest cursor of its parts.
        function cacheCursor() {
            return Math.max(0, ...cacheKeys().map(key => partInfo(key).cursor));
        }

        // True when a cache part holds anything from a server other than database.
        function databaseMismatch(database) {
            return cacheKeys().some(key => {
                const info = partInfo(key);
                return info.inUse && info.database !== database;
            });
        }

        // A server row with a click time but no mark is a removed mark; "none" keeps it above older marks.
        function serverEntry(row, now) {
            const entry = normalizeEntry(row, now);
            if (entry.m === undefined && row?.m === null && Number.isInteger(row?.mt) && row.mt > 0) {
                entry.m = MARK_NONE;
                entry.mt = row.mt;
            }
            return entry;
        }

        // The leader writes the rows as one new cache part; other tabs keep them in memory.
        function applyServerRows(rows, cursor, database, persist) {
            const now = nowMinute();
            const received = {};
            Object.entries(rows).forEach(([key, row]) => { if (isValidKey(key)) received[key] = serverEntry(row, now); });
            const count = Object.keys(received).length;
            if (!persist) {
                Object.entries(received).forEach(([key, entry]) => mergeEntry(memoryItems, key, entry));
                noteItems(received);
                trace(`pull: ${plural(count, 'row')} kept in memory, cursor ${cursor}`);
            } else if (count > 0 || cursor > cacheCursor()) {
                const storeKey = newKey(`${CACHE_PREFIX}${String(cursor).padStart(9, '0')}_`);
                writeKey(storeKey, { cursor, database, items: received });
                trace(`pull: wrote ${storeKey} with ${plural(count, 'row')}`);
            }
            emit('serverItems', Object.keys(received));
        }

        function foldCacheParts(database) {
            const keys = cacheKeys();
            if (keys.length <= CACHE_FOLD_PARTS) return;
            const started = Date.now();
            const cursor = Math.max(0, ...keys.map(key => partInfo(key).cursor));
            const items = mergedItems(keys);
            const storeKey = newKey(`${CACHE_PREFIX}${String(cursor).padStart(9, '0')}_`);
            writeKey(storeKey, { cursor, database, items });
            trace(`cache fold: wrote ${storeKey} with ${plural(Object.keys(items).length, 'item')} from ${plural(keys.length, 'part')}`);
            deleteKeys(keys);
            const ms = Date.now() - started;
            metrics.count({ cacheFolds: 1, cacheFoldMs: ms, cacheFoldMaxMs: ms });
        }

        // One-time copy of the pre-sync registry; every item counts as seen at migration time.
        function migrateLegacyRegistry() {
            if (gm.getValue(STORAGE_MIGRATED_KEY, null) !== null) return;
            const legacy = gm.getValue(REGISTRY_KEY, {});
            const { clean, fixed, invalid } = sanitizeRegistry(isPlainObject(legacy) ? legacy : {});
            const now = nowMinute();
            const items = Object.fromEntries(Object.keys(clean).map(id => [itemKey(id), { s: now }]));
            try {
                if (Object.keys(items).length > 0) writeBatch(items, 'migration');
                gm.setValue(STORAGE_MIGRATED_KEY, Date.now());
                console.info(`[Cross-Market Seen Item Highlighter] Moved ${Object.keys(items).length} stored items to the new format (${fixed.length} legacy IDs fixed, ${invalid.length} invalid entries skipped); ${REGISTRY_KEY} is kept unchanged.`);
            } catch (error) {
                console.error('[Cross-Market Seen Item Highlighter] Moving stored items to the new format failed; it will be retried on the next page load.', error);
            }
        }

        // The tab object holds the log id, the time this tab last got focus, which the leader rule reads, and the
        // script version, which tells other tabs that this one runs another version (task 42).
        function start(focused) {
            gm.getTab(tab => {
                tabObject = isPlainObject(tab) ? tab : {};
                if (!tabObject.seenTabId) tabObject.seenTabId = `${randomText()}${Date.now().toString(36).slice(-4)}`;
                tabObject.scriptVersion = SCRIPT_VERSION;
                if (focused) tabObject.focusedAt = Date.now();
                gm.saveTab(tabObject);
                emit('ready');
            });
        }

        migrateLegacyRegistry();
        refresh();
        const loadedKeys = [...knownKeys];

        return {
            start,
            on: (name, listener) => listeners[name].push(listener),
            isReady: () => tabObject !== null,
            tabId: () => tabObject?.seenTabId ?? null,
            focusedAt: () => (Number.isFinite(tabObject?.focusedAt) ? tabObject.focusedAt : 0),
            noteFocus() {
                if (!tabObject) return;
                tabObject.focusedAt = Date.now();
                gm.saveTab(tabObject);
            },
            loadedKeys: () => loadedKeys,
            size: () => knownKeys.size,
            has: key => knownKeys.has(key),
            isHideMarked: key => currentMarks.get(key)?.m === 'hide',
            hideMarkCount: () => [...currentMarks.values()].filter(mark => mark.m === 'hide').length,
            // Picks up keys that other tabs wrote after this page loaded.
            refresh,
            recordEncounter(key) {
                knownKeys.add(key);
                if (!pendingWrites.has(key)) pendingWrites.set(key, { s: nowMinute() });
            },
            // A click replaces any unsaved state of the item; its time is above the mark it changes, so it wins.
            recordMark(key, mark) {
                knownKeys.add(key);
                metrics.count({ clicks: 1 });
                lastClickTime = Math.max(Date.now(), lastClickTime + 1, (currentMarks.get(key)?.mt ?? 0) + 1);
                const entry = { s: nowMinute(), m: mark, mt: lastClickTime };
                pendingWrites.set(key, entry);
                noteMark(key, entry);
            },
            flush,
            pendingCount: () => pendingWrites.size,
            writeFailed: () => lastWriteError !== '',
            batchKeys,
            hasBatchKeys: () => batchKeys().length > 0,
            readBatches: mergedItems,
            writeBatch,
            foldBatches,
            deleteKeys,
            cacheCursor,
            databaseMismatch,
            applyServerRows,
            foldCacheParts,
            // Entries in the batch keys of this browser; each new key is read once.
            unsentCount() {
                refresh();
                const keys = new Set();
                batchItemKeys.forEach(itemKeys => itemKeys.forEach(key => keys.add(key)));
                return keys.size;
            },
            allItems() {
                const items = mergedItems(itemStoreKeys());
                Object.entries(memoryItems).forEach(([key, entry]) => mergeEntry(items, key, entry));
                pendingWrites.forEach((entry, key) => mergeEntry(items, key, entry));
                return items;
            },
            // Deletes every cache part and batch key (7.42 keys too). The caller makes sure no other tab is open:
            // a leader there would write its cache part again.
            resetLocalData() {
                deleteKeys(itemStoreKeys());
                gm.deleteValue(LEGACY_SNAPSHOT_KEY);
                pendingWrites.clear();
                knownKeys.clear();
                currentMarks.clear();
                Object.keys(memoryItems).forEach(key => delete memoryItems[key]);
                trace('local data reset');
            },
            // Read-only overview of every stored key, for the panel's Storage view.
            describe() {
                const now = nowMinute();
                return itemStoreKeys().map(key => {
                    const stored = gm.getValue(key, null);
                    const entries = Object.values(readItems(stored, now));
                    const kind = isCacheKey(key) ? 'cache' : key.startsWith(BATCH_PREFIX) ? 'batch' : 'queue';
                    const written = kind === 'batch' ? Number(key.split('_')[1]) : stored?.last;
                    return {
                        key,
                        kind,
                        items: entries.length,
                        marks: entries.filter(entry => markOf(entry)).length,
                        written: Number.isFinite(written) ? written : 0,
                        cursor: kind === 'cache' ? partInfo(key).cursor : undefined
                    };
                });
            }
        };
    }

    // Numeric dotted compare ("7.10" is above "7.9"): -1, 0 or 1; null when either is not a dotted number.
    function compareVersions(left, right) {
        const parse = text => (typeof text === 'string' && /^\d+(?:\.\d+)*$/.test(text) ? text.split('.').map(Number) : null);
        const a = parse(left);
        const b = parse(right);
        if (!a || !b) return null;
        for (let index = 0; index < Math.max(a.length, b.length); index++) {
            const difference = (a[index] ?? 0) - (b[index] ?? 0);
            if (difference !== 0) return Math.sign(difference);
        }
        return 0;
    }

    // Update reminder (task 42): any tab reads the header of the published file when the last check is 6 h old.
    // update_check_at is written before the request, so other tabs wait; a lost update only causes one more check.
    // A failure goes only to the log and never touches sync.
    function createUpdateCheck(gm, trace, url) {
        function parseHeader(text) {
            const header = text.split('// ==/UserScript==')[0];
            const field = name => new RegExp(`^//\\s*@${name}\\s+(\\S+)\\s*$`, 'm').exec(header)?.[1] ?? null;
            const latest = field('version');
            const minVersion = field('sync-min-version');
            if (compareVersions(latest, latest) === null) return null;
            return { latest, minVersion: compareVersions(minVersion, minVersion) === null ? null : minVersion };
        }

        function failed(reason) {
            trace(`update check failed: ${reason}`);
        }

        function answered(response) {
            const ok = response.status === 200 || response.status === 206;
            const found = ok ? parseHeader(String(response.responseText ?? '')) : null;
            if (!found) {
                failed(ok ? 'no @version in the file' : `HTTP ${response.status}`);
                return;
            }
            gm.setValue(UPDATE_CHECK_KEY, { at: Date.now(), ...found });
            trace(`update check: latest ${found.latest}${found.minVersion ? `, sync needs ${found.minVersion}` : ''}`);
        }

        function run() {
            try {
                const age = Date.now() - gm.getValue(UPDATE_CHECK_AT_KEY, 0);
                if (age >= 0 && age < UPDATE_CHECK_MS) return;
                gm.setValue(UPDATE_CHECK_AT_KEY, Date.now());
                trace(`update check: ${url}`);
                gm.xmlhttpRequest({
                    method: 'GET',
                    url,
                    headers: { Range: 'bytes=0-4095' },
                    timeout: UPDATE_TIMEOUT_MS,
                    onload: response => {
                        try {
                            answered(response);
                        } catch (error) {
                            failed(error?.message || error);
                        }
                    },
                    onerror: () => failed('network error'),
                    ontimeout: () => failed('timed out')
                });
            } catch (error) {
                failed(error?.message || error);
            }
        }

        // From storage, so every tab shows the same line.
        function updateText() {
            const latest = gm.getValue(UPDATE_CHECK_KEY, null)?.latest;
            if (compareVersions(latest, SCRIPT_VERSION) !== 1) return '';
            return `Update available: ${latest} (this tab runs ${SCRIPT_VERSION}) - ${UPDATE_HINT}`;
        }

        return { run, updateText };
    }

    class SyncError extends Error {
        constructor(message, retry = true, status = 0, pause = false) {
            super(message);
            this.retry = retry;
            this.status = status;
            this.pause = pause;
        }
    }

    function describeSyncError(error) {
        return error instanceof SyncError ? error.message : `Unexpected error: ${error?.message || error}`;
    }

    // Sync client (D67, D68): the leader sends the batch keys, pulls the server changes into a new cache part, and
    // then deletes exactly the keys it sent. It uses only the store interface; gm holds the Tampermonkey request,
    // tab list and settings functions; hasFocus tells whether this page is the focused tab.
    function createSync(store, gm, trace = () => {}, hasFocus = () => false, metrics = NO_METRICS) {
        let roundInFlight = false;
        // A round asked for by the user or the browser while another runs; it runs right after if this tab still leads
        // (ticks just wait).
        let queuedRound = null;
        let leader = false;
        // Batch keys left by a round that failed without a retry (sign-in, other 4xx): ticks wait for a new key.
        let stalledKeys = null;
        let lastSyncWarning = '';
        let lastStatusText = '';
        let databaseBytes = 0;
        // From the open tabs' objects (task 42). A tab object without scriptVersion belongs to 7.45 or older, which may
        // still rewrite its 7.42 queue; an empty one is a tab whose script has not started yet (Tampermonkey lists it
        // before its first save) and is skipped. Until the first look at the tabs an older tab is assumed to be open.
        let olderTabOpen = true;
        let mixedVersions = false;
        const changeListeners = [];
        const changed = () => changeListeners.forEach(listener => listener());

        // Sync needs the project URL, the publishable key, and a session from signing in.
        function settings() {
            const url = gm.getValue(SYNC_URL_KEY, '');
            const key = gm.getValue(SYNC_PUBLISHABLE_KEY_KEY, '');
            if (typeof url !== 'string' || !url || typeof key !== 'string' || !key) return null;
            if (!isPlainObject(gm.getValue(SYNC_SESSION_KEY, null))) return null;
            return { url: url.replace(/\/+$/, ''), key };
        }

        // Every sync request goes through here, so the metrics see all of them; kind names the counters. The update
        // check (createUpdateCheck) is the only other request of the script.
        function supabaseRequest(target, path, body, token, kind) {
            return new Promise((resolve, reject) => {
                const headers = { 'Content-Type': 'application/json', apikey: target.key };
                if (token) headers.Authorization = `Bearer ${token}`;
                const data = JSON.stringify(body);
                const started = Date.now();
                const measure = (status, text) => {
                    const ms = Date.now() - started;
                    metrics.count({
                        [`${kind}Count`]: 1, [`${kind}BytesUp`]: data.length, [`${kind}BytesDown`]: text.length, [`${kind}Ms`]: ms,
                        [`${kind}MaxMs`]: ms, [`${kind}Slow`]: ms > SLOW_REQUEST_MS ? 1 : 0, [`${kind}Failed`]: status >= 200 && status < 300 ? 0 : 1
                    });
                };
                gm.xmlhttpRequest({
                    method: 'POST',
                    url: target.url + path,
                    headers,
                    data,
                    timeout: REQUEST_TIMEOUT_MS,
                    onload: response => {
                        measure(response.status, response.responseText || '');
                        let parsed = null;
                        try {
                            parsed = response.responseText ? JSON.parse(response.responseText) : null;
                        } catch (error) {
                            parsed = null;
                        }
                        resolve({ status: response.status, body: parsed, headers: response.responseHeaders || '' });
                    },
                    onerror: () => {
                        measure(0, '');
                        reject(new SyncError('Network error'));
                    },
                    ontimeout: () => {
                        measure(0, '');
                        reject(new SyncError('Request timed out'));
                    }
                });
            });
        }

        function isFreshSession(session) {
            return isPlainObject(session) && typeof session.access_token === 'string'
                && Number.isFinite(session.expires_at) && session.expires_at - SESSION_MARGIN_SECONDS > Date.now() / 1000;
        }

        // rejectedToken is a token the server just refused; the stored session is then refreshed even if it looks fresh.
        async function accessToken(target, rejectedToken) {
            const stored = gm.getValue(SYNC_SESSION_KEY, null);
            if (!isPlainObject(stored) || typeof stored.refresh_token !== 'string') throw new SyncError('Sign in again', false);
            if (stored.access_token !== rejectedToken && isFreshSession(stored)) return stored.access_token;
            const response = await supabaseRequest(target, '/auth/v1/token?grant_type=refresh_token', { refresh_token: stored.refresh_token }, null, 'refresh');
            const session = response.body;
            if (response.status === 200 && typeof session?.access_token === 'string' && typeof session.refresh_token === 'string') {
                gm.setValue(SYNC_SESSION_KEY, { access_token: session.access_token, refresh_token: session.refresh_token, expires_at: session.expires_at });
                return session.access_token;
            }
            // Refresh tokens work once; another tab may have refreshed first.
            const current = gm.getValue(SYNC_SESSION_KEY, null);
            if (isPlainObject(current) && current.refresh_token !== stored.refresh_token && isFreshSession(current)) return current.access_token;
            if (response.status === 400 || response.status === 401) throw new SyncError('Sign in again: the session could not be refreshed', false);
            throw new SyncError(`Session refresh failed (HTTP ${response.status})`);
        }

        // A server clock more than 10 minutes away from this one pauses sending until a pull is within tolerance again.
        function checkServerClock(headers) {
            const serverTime = Date.parse(/^date:\s*(.+?)\s*$/im.exec(headers)?.[1] ?? '');
            if (!Number.isFinite(serverTime)) return;
            const offsetMinutes = Math.round((Date.now() - serverTime) / MINUTE_MS);
            if (Math.abs(offsetMinutes) <= CLOCK_TOLERANCE_MINUTES) return;
            throw new SyncError(`Clock is off by ${Math.abs(offsetMinutes)} minutes. Sync paused`, false, 0, true);
        }

        async function callRpc(target, name, args, kind) {
            let token = await accessToken(target, null);
            let response = await supabaseRequest(target, `/rest/v1/rpc/${name}`, args, token, kind);
            checkServerClock(response.headers);
            if (response.status === 401) {
                token = await accessToken(target, token);
                response = await supabaseRequest(target, `/rest/v1/rpc/${name}`, args, token, kind);
            }
            if (response.status < 200 || response.status >= 300) {
                const detail = typeof response.body?.message === 'string' ? `: ${response.body.message.slice(0, 100)}` : '';
                throw new SyncError(`Server error (HTTP ${response.status})${detail}`, response.status >= 500 || response.status === 429, response.status);
            }
            return response.body;
        }

        // Repeats and late arrivals are intended to be harmless: push_seen keeps the earlier seen time and set_mark
        // the later click, so two leaders or a batch sent again change nothing (I8).
        async function pushEntries(target, entries) {
            for (let start = 0; start < entries.length; start += PUSH_CHUNK_SIZE) {
                const chunk = entries.slice(start, start + PUSH_CHUNK_SIZE);
                await callRpc(target, 'push_seen', { entries: Object.fromEntries(chunk.map(([key, entry]) => [key, entry.s])) }, 'pushSeen');
            }
            for (const [key, entry] of entries.filter(([, entry]) => entry.m !== undefined)) {
                const answer = await callRpc(target, 'set_mark', { item_key: key, new_mark: markOf(entry), click_time: entry.mt || Date.now() }, 'setMark');
                if (answer === null) metrics.count({ nullMarks: 1 });
            }
        }

        // Changes since the cache cursor; a cache from another database or a cursor that went back stops the pull.
        async function pullChanges(target, kind) {
            const cursor = store.cacheCursor();
            trace(`pull since ${cursor}`);
            const result = await callRpc(target, 'pull', { since: cursor }, kind);
            if (!isPlainObject(result) || !isPlainObject(result.items) || !Number.isInteger(result.cursor)) {
                throw new SyncError('The server answered with an unexpected pull result', false);
            }
            const rows = Object.keys(result.items).length;
            metrics.count({ [`${kind}Rows`]: rows, [`${kind}Empty`]: rows === 0 ? 1 : 0 });
            const database = result.database?.id;
            if (typeof database !== 'string' || !DATABASE_ID_PATTERN.test(database)) {
                throw new SyncError('The server did not report a database id. Run the current supabase/schema.sql in the Supabase SQL editor', false);
            }
            if (store.databaseMismatch(database)) throw new SyncError(DATABASE_MISMATCH_MESSAGE, false, 0, true);
            if (result.cursor < cursor) {
                throw new SyncError('The server was reset or restored: its change number is lower than this browser\'s', false);
            }
            databaseBytes = Number.isFinite(result.db_bytes) ? result.db_bytes : 0;
            return { items: result.items, cursor: result.cursor, database };
        }

        function noteTabVersions(tabs) {
            const ownId = store.tabId();
            if (!ownId) return;
            const others = Object.values(tabs || {})
                .filter(tab => isPlainObject(tab) && Object.keys(tab).length > 0 && tab.seenTabId !== ownId);
            const older = others.some(tab => !tab.scriptVersion);
            const mixed = older || others.some(tab => tab.scriptVersion !== SCRIPT_VERSION);
            if (older !== olderTabOpen || mixed !== mixedVersions) trace(`open tabs: ${mixed ? 'different script versions' : 'one script version'}${older ? ', an older tab without version' : ''}`);
            olderTabOpen = older;
            mixedVersions = mixed;
        }

        function withTabs(callback) {
            gm.getTabs(tabs => {
                noteTabVersions(tabs);
                callback(tabs);
            });
        }

        // The focused tab leads; when no script tab has focus, the open tab that had focus last (D68).
        function decideLeader(callback) {
            const focusedNow = hasFocus();
            const ownId = store.tabId();
            withTabs(tabs => {
                if (focusedNow) {
                    leader = true;
                    callback(true);
                    return;
                }
                let best = { id: ownId, at: store.focusedAt() };
                Object.values(tabs || {}).forEach(tab => {
                    const id = tab?.seenTabId;
                    if (!id || id === ownId) return;
                    const at = Number.isFinite(tab.focusedAt) ? tab.focusedAt : 0;
                    if (at > best.at || (at === best.at && id < best.id)) best = { id, at };
                });
                leader = best.id === ownId;
                callback(leader);
            });
        }

        function recordSyncError(message) {
            gm.setValue(SYNC_LAST_ERROR_KEY, message);
            if (message !== lastSyncWarning) {
                console.warn(`[Cross-Market Seen Item Highlighter] Sync problem: ${message}. Items not yet sent stay in storage.`);
                lastSyncWarning = message;
            }
        }

        function recordRoundSuccess(sent) {
            if (sent) gm.setValue(SYNC_LAST_OK_KEY, Date.now());
            gm.setValue(SYNC_LAST_ROUND_KEY, Date.now());
            [SYNC_LAST_ERROR_KEY, SYNC_RETRY_AT_KEY].forEach(key => { if (gm.getValue(key, null) !== null) gm.deleteValue(key); });
            if (gm.getValue(SYNC_PAUSED_KEY, '')) {
                gm.deleteValue(SYNC_PAUSED_KEY);
                trace('pause ended');
            }
            lastSyncWarning = '';
            stalledKeys = null;
        }

        // Nothing is deleted; the keys read become one key, so a long outage leaves few keys (task 34).
        function failRound(message, error, keys, items) {
            recordSyncError(message);
            metrics.count({ failedRounds: 1 });
            if (error?.pause) gm.setValue(SYNC_PAUSED_KEY, error.message);
            if (keys.length > 1) {
                try {
                    store.foldBatches(keys, items);
                } catch (foldError) {
                    console.error('[Cross-Market Seen Item Highlighter] Folding unsent items failed; their keys are kept.', foldError);
                }
            }
            const retry = error?.retry !== false;
            const delay = error?.status === 429 ? SEND_RETRY_TOO_MANY_MS : Math.round(randomBetween(SEND_RETRY_MIN_MS, SEND_RETRY_MAX_MS));
            if (retry) {
                gm.setValue(SYNC_RETRY_AT_KEY, Date.now() + delay);
                metrics.count({ retriesScheduled: 1 });
                stalledKeys = null;
            } else {
                if (gm.getValue(SYNC_RETRY_AT_KEY, null) !== null) gm.deleteValue(SYNC_RETRY_AT_KEY);
                stalledKeys = new Set(store.batchKeys());
            }
            trace(`round failed: ${message}; ${retry ? `retry in ${Math.round(delay / 1000)} s` : 'no retry for this error'}`);
        }

        // A failed fold leaves the parts as they are; the round itself succeeded.
        function foldCacheParts(database) {
            try {
                store.foldCacheParts(database);
            } catch (error) {
                trace(`cache fold failed: ${error?.message || error}`);
                console.error('[Cross-Market Seen Item Highlighter] Folding the cache parts failed; they are kept as they are.', error);
            }
        }

        // Rows pulled back that this round sent are echoes; sent entries that did not come back changed nothing on the
        // server; the other rows were seen or clicked in another browser.
        function noteReceived(entries, rows) {
            const pulledKeys = Object.keys(rows);
            const sentKeys = new Set(entries.map(([key]) => key));
            const echoes = pulledKeys.filter(key => sentKeys.has(key)).length;
            const received = pulledKeys.length - echoes;
            metrics.count({ sentEntries: entries.length, echoRows: echoes, unchangedEntries: entries.length - echoes, receivedRows: received });
            if (received > 0) gm.setValue(SYNC_LAST_RECEIVED_KEY, { at: Date.now(), count: received });
        }

        function noteUnsentAges(keys) {
            keys.forEach(key => {
                const written = Number(/^batch_(\d+)_/.exec(key)?.[1]);
                if (!Number.isFinite(written)) return;
                const age = Math.max(0, Date.now() - written);
                metrics.count({ unsentAgeSumMs: age, unsentAgeMaxMs: age, unsentAgeCount: 1 });
            });
        }

        // Batch keys a round may read and delete: 7.42 queues wait while an older tab, which may still rewrite them, is open.
        function sendableKeys() {
            const keys = store.batchKeys();
            return olderTabOpen ? keys.filter(key => !key.startsWith(OUTBOX_PREFIX)) : keys;
        }

        // A published @sync-min-version above this version stops every request; stored by the update check (task 42).
        function tooOldText() {
            const minVersion = gm.getValue(UPDATE_CHECK_KEY, null)?.minVersion;
            if (compareVersions(SCRIPT_VERSION, minVersion) !== -1) return '';
            return `This script version is too old for sync: update to ${minVersion} or newer (${UPDATE_HINT})`;
        }

        // One round (D67): read the batch keys, send them, pull, write a cache part, then delete exactly the keys
        // read; keys written meanwhile wait for the next round. A paused sync only pulls.
        async function runRound(reason, { pullAlways = false, send = true } = {}) {
            const target = settings();
            if (!target) return;
            if (tooOldText()) {
                trace(`round (${reason}) skipped: this script version is too old for sync`);
                return;
            }
            if (roundInFlight) {
                trace(`round (${reason}) waits: a round is in flight`);
                if (reason !== 'tick') queuedRound = [reason, { pullAlways, send }];
                return;
            }
            const paused = Boolean(gm.getValue(SYNC_PAUSED_KEY, ''));
            const keys = send && !paused ? sendableKeys() : [];
            if (keys.length === 0 && !pullAlways) return;
            if (!leader) trace(`warning: round (${reason}) in a tab that is not the leader`);
            roundInFlight = true;
            metrics.count({ [roundCounter(reason)]: 1 });
            const items = store.readBatches(keys);
            const entries = Object.entries(items);
            const marks = entries.filter(([, entry]) => entry.m !== undefined).length;
            trace(`round (${reason}): ${plural(keys.length, 'batch key')}, ${plural(entries.length, 'entry')} (${plural(marks, 'mark')})${paused ? ', paused: pull only' : ''}`);
            let step = 'send';
            try {
                await pushEntries(target, entries);
                step = 'pull';
                const pulled = await pullChanges(target, 'pullRound');
                store.applyServerRows(pulled.items, pulled.cursor, pulled.database, true);
                store.deleteKeys(keys);
                noteUnsentAges(keys);
                foldCacheParts(pulled.database);
                recordRoundSuccess(entries.length > 0);
                noteReceived(entries, pulled.items);
                trace(`round ok: ${plural(entries.length, 'entry')} sent, ${plural(Object.keys(pulled.items).length, 'row')} pulled, cursor ${pulled.cursor}`);
            } catch (error) {
                const message = describeSyncError(error);
                failRound(step === 'pull' ? `Pull failed: ${message}` : message, error, keys, items);
            } finally {
                roundInFlight = false;
            }
            changed();
            if (queuedRound) {
                const [nextReason, options] = queuedRound;
                queuedRound = null;
                decideLeader(isLeader => {
                    if (isLeader) runRound(nextReason, options);
                    else trace(`round (${nextReason}) dropped: this tab no longer leads`);
                });
            }
        }

        // A tab that is not the leader writes nothing (I1): pulled rows stay in memory, errors only go to the log.
        async function pullIntoMemory() {
            const target = settings();
            if (!target || tooOldText()) return;
            try {
                const pulled = await pullChanges(target, 'pullLoad');
                store.applyServerRows(pulled.items, pulled.cursor, pulled.database, false);
            } catch (error) {
                trace(`pull at load failed: ${describeSyncError(error)}`);
            }
            changed();
        }

        // Every page pulls once at load (O-h); only the leader keeps what it pulled in storage.
        function pullAtLoad() {
            decideLeader(isLeader => {
                if (!settings()) return;
                if (isLeader) runRound('page load', { pullAlways: true, send: false });
                else pullIntoMemory();
            });
        }

        // Every 3 s: the leader sends while batch keys exist; without a server, paused, or too old, it only folds many keys.
        function syncTick() {
            decideLeader(isLeader => {
                if (!isLeader || roundInFlight) return;
                const keys = sendableKeys();
                if (keys.length === 0) return;
                if (!settings() || gm.getValue(SYNC_PAUSED_KEY, '') || tooOldText()) {
                    if (keys.length > LOCAL_FOLD_KEYS) store.foldBatches(keys);
                    return;
                }
                if (Date.now() < gm.getValue(SYNC_RETRY_AT_KEY, 0)) return;
                if (stalledKeys && keys.every(key => stalledKeys.has(key))) return;
                runRound('tick');
            });
        }

        function focused() {
            store.noteFocus();
            leader = true;
            trace('tab got focus');
            withTabs(() => runRound('focus', { pullAlways: true }));
        }

        function online() {
            trace('browser online');
            decideLeader(isLeader => { if (isLeader) runRound('online'); });
        }

        function sendAll() {
            trace('send all pressed');
            store.flush('send all');
            withTabs(() => runRound('send all', { pullAlways: true }));
        }

        function clockText(ms) {
            const time = new Date(ms);
            return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
        }

        // ", retry in m:ss" while a retry of a failed round is due; empty otherwise.
        function retryText() {
            const left = gm.getValue(SYNC_RETRY_AT_KEY, 0) - Date.now();
            if (!(left > 0)) return '';
            const seconds = Math.ceil(left / 1000);
            return `, retry in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
        }

        // From storage only, so every tab shows the same line (I6).
        function statusLine() {
            const tooOld = tooOldText();
            if (tooOld) return { text: tooOld, className: 'pending' };
            const count = store.unsentCount();
            const error = gm.getValue(SYNC_LAST_ERROR_KEY, '');
            if (error) return { text: `${count > 0 ? `Sync: ${count} not sent - ${error}` : `Sync: ${error}`}${retryText()}`, className: 'pending' };
            if (count > 0) return { text: `Sync: sending ${count}`, className: 'sync-wait' };
            const lastOk = gm.getValue(SYNC_LAST_OK_KEY, 0);
            if (!lastOk) return { text: 'Sync: up to date', className: 'sync-ok' };
            return { text: `Sync: all sent ${clockText(lastOk)}`, className: 'sync-ok' };
        }

        // Both lines come from storage only, so every tab shows the same.
        function receivedText() {
            const received = gm.getValue(SYNC_LAST_RECEIVED_KEY, null);
            if (!isPlainObject(received) || !Number.isFinite(received.at) || !Number.isFinite(received.count)) return 'Received: nothing yet';
            return `Received: ${plural(received.count, 'item')} at ${clockText(received.at)}`;
        }

        function checkedText() {
            const checked = gm.getValue(SYNC_LAST_ROUND_KEY, 0);
            return checked ? `Checked: ${clockText(checked)}` : 'Checked: never';
        }

        function summaryText(target) {
            if (!target) return { text: 'Sync - not set up', className: '' };
            if (tooOldText()) return { text: 'Sync - paused', className: 'pending' };
            if (gm.getValue(SYNC_LAST_ERROR_KEY, '')) return { text: `Sync - failed${retryText()}`, className: 'pending' };
            const lastOk = gm.getValue(SYNC_LAST_OK_KEY, 0);
            if (!lastOk) return { text: 'Sync - ready', className: '' };
            return { text: `Sync - last ${clockText(lastOk)}`, className: '' };
        }

        // The password is used once for the sign-in request and then forgotten; only the session is stored.
        async function signIn(form) {
            const url = form.url.trim().replace(/\/+$/, '');
            const key = form.key.trim();
            const email = form.email.trim();
            if (!SYNC_URL_PATTERN.test(url) || !key || !email || !form.password) {
                return { ok: false, message: 'Enter the project URL (https://<project>.supabase.co, or http://127.0.0.1:<port> for the local test server), the publishable key, the email and the password.' };
            }
            try {
                const response = await supabaseRequest({ url, key }, '/auth/v1/token?grant_type=password', { email, password: form.password }, null, 'signIn');
                const session = response.body;
                if (response.status !== 200 || typeof session?.access_token !== 'string' || typeof session.refresh_token !== 'string') {
                    throw new SyncError(session?.error_description || session?.msg || `HTTP ${response.status}`, false);
                }
                gm.setValue(SYNC_URL_KEY, url);
                gm.setValue(SYNC_PUBLISHABLE_KEY_KEY, key);
                gm.setValue(SYNC_EMAIL_KEY, email);
                gm.setValue(SYNC_SESSION_KEY, { access_token: session.access_token, refresh_token: session.refresh_token, expires_at: session.expires_at });
                gm.deleteValue(SYNC_LAST_ERROR_KEY);
                gm.deleteValue(SYNC_PAUSED_KEY);
                trace(`signed in to ${url}`);
                // A pull first: a cache from another database pauses sync before anything is sent.
                runRound('sign-in', { pullAlways: true, send: false });
                return { ok: true, message: 'Signed in.' };
            } catch (error) {
                trace(`sign-in failed: ${describeSyncError(error)}`);
                return { ok: false, message: `Sign-in failed: ${describeSyncError(error)}` };
            }
        }

        // After Reset local data: forget errors, the pause and the retry time.
        function resetState() {
            [SYNC_LAST_ERROR_KEY, SYNC_PAUSED_KEY, SYNC_RETRY_AT_KEY, SYNC_LAST_OK_KEY, SYNC_LAST_ROUND_KEY, SYNC_LAST_RECEIVED_KEY].forEach(key => gm.deleteValue(key));
            stalledKeys = null;
            lastSyncWarning = '';
            trace('sync state reset');
        }

        function signOut() {
            trace('signed out');
            gm.deleteValue(SYNC_SESSION_KEY);
            gm.deleteValue(SYNC_LAST_ERROR_KEY);
            gm.deleteValue(SYNC_PAUSED_KEY);
            gm.deleteValue(SYNC_RETRY_AT_KEY);
        }

        return {
            isSetUp: () => Boolean(settings()),
            // The server holds a copy when sync is set up, works, and had a successful round within a day.
            serverHasCopy: () => Boolean(settings()) && !gm.getValue(SYNC_LAST_ERROR_KEY, '')
                && Date.now() - gm.getValue(SYNC_LAST_ROUND_KEY, 0) < BACKUP_REMINDER_MS,
            isLeader: () => leader,
            // Shown in every tab that sees an open tab of another script version (task 42).
            versionText: () => (mixedVersions ? 'Reload all tabs: different script versions open' : ''),
            pullAtLoad,
            pullAfterReset: () => runRound('reset', { pullAlways: true, send: false }),
            tick: syncTick,
            focused,
            online,
            sendAll,
            signIn,
            signOut,
            resetState,
            // Only the leader asks, and only while its last round failed and items are unsent (O-f).
            shouldPromptOnLeave: () => Boolean(settings()) && leader && Boolean(gm.getValue(SYNC_LAST_ERROR_KEY, '')) && store.hasBatchKeys(),
            savedSetup: () => ({
                url: gm.getValue(SYNC_URL_KEY, ''),
                key: gm.getValue(SYNC_PUBLISHABLE_KEY_KEY, ''),
                email: gm.getValue(SYNC_EMAIL_KEY, '')
            }),
            status() {
                const target = settings();
                const line = target ? statusLine() : null;
                const summary = summaryText(target);
                const text = `${line?.text ?? 'no status line'} | ${summary.text}`;
                if (text !== lastStatusText) {
                    trace(`status: ${text}`);
                    lastStatusText = text;
                }
                return {
                    line,
                    summary,
                    email: gm.getValue(SYNC_EMAIL_KEY, ''),
                    databaseBytes,
                    received: receivedText(),
                    checked: checkedText()
                };
            },
            onChange: listener => changeListeners.push(listener)
        };
    }

    cleanupLegacyLocalStorage();
    let startAtTop = GM_getValue(START_AT_TOP_KEY, true) !== false;
    if (startAtTop && typeof history !== 'undefined') history.scrollRestoration = 'manual';
    // Tampermonkey functions, passed to the store and the sync client so neither depends on this page.
    const gm = {
        getValue: (key, fallback) => GM_getValue(key, fallback),
        setValue: (key, value) => GM_setValue(key, value),
        deleteValue: key => GM_deleteValue(key),
        listValues: () => GM_listValues(),
        getTab: callback => GM_getTab(callback),
        saveTab: tab => GM_saveTab(tab),
        getTabs: callback => GM_getTabs(callback),
        xmlhttpRequest: details => GM_xmlhttpRequest(details),
        setClipboard: text => GM_setClipboard(text, 'text')
    };
    // Only one page in the browser has focus; it leads (D68).
    function pageHasFocus() {
        return document.visibilityState === 'visible' && typeof document.hasFocus === 'function' && document.hasFocus();
    }
    const trace = createTrace(gm);
    const metrics = createMetrics(gm);
    metrics.prune();
    const store = createStore(gm, trace, metrics);
    const sync = createSync(store, gm, trace, pageHasFocus, metrics);
    // Tampermonkey's own update URL first, so the reminder follows a moved @updateURL.
    const updateInfo = typeof GM_info !== 'undefined' ? GM_info : null;
    const updateUrl = [updateInfo?.scriptUpdateURL, updateInfo?.script?.updateURL, updateInfo?.script?.downloadURL]
        .find(url => typeof url === 'string' && /^https?:\/\//.test(url)) || UPDATE_URL;
    const updates = createUpdateCheck(gm, trace, updateUrl);
    updates.run();
    store.on('ready', () => {
        trace.setTab(store.tabId());
        metrics.setTab(store.tabId());
        sync.pullAtLoad();
    });
    trace(`page loaded: ${location.pathname}${location.search}`);
    // Load-time snapshot: search pages hide these; fixed so cards do not vanish mid-visit.
    const seenAtPageLoad = new Set(store.loadedKeys());
    // Marked by this tab: shown framed, never hidden, until reload.
    const seenThisVisit = new Set();
    const markedThisVisit = new Set();
    const eyeCards = new WeakSet();
    const encounteredThisVisit = new Set();
    const hiddenElements = new Set();
    const reportedInvalidIds = new Set();
    let showHidden = false;
    let panelElements = null;
    let neokyoCardDiagnosticReported = false;
    let neokyoProcessEntryReported = false;
    const neokyoDiagnosticStartedAt = Date.now();
    let lastScanError = '';
    let lastScrollAt = 0;
    let reloadDueAt = 0;
    let reloadTimeoutHandle = null;
    let reloadCountdownInterval = null;
    let ebayAutoReload = isEbaySearch() && GM_getValue(EBAY_AUTO_RELOAD_KEY, false) === true;
    let leavingByScript = false;
    // Server rows hide their cards from the next scan on, unless this tab met the item during this visit.
    store.on('serverItems', keys => {
        keys.forEach(key => { if (!encounteredThisVisit.has(key)) seenAtPageLoad.add(key); });
        updatePanel();
    });
    sync.onChange(updatePanel);

    function formatReloadCountdown(msRemaining) {
        const totalSeconds = Math.max(0, Math.ceil(msRemaining / 1000));
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }

    function updateReloadCountdown() {
        if (!panelElements || !panelElements.countdown) return;
        if (!reloadDueAt) {
            panelElements.countdown.textContent = isEbaySearch() && !ebayAutoReload ? 'Auto refresh: off' : 'Next reload: --:--';
            return;
        }
        const remaining = Math.max(0, reloadDueAt - Date.now());
        panelElements.countdown.textContent = `Next reload: ${formatReloadCountdown(remaining)}`;
    }

    // Tab-title alarm; callers only report how many unseen cards remain on the page.
    const newItemAlarm = (() => {
        let active = false;
        let phase = 0;
        let count = 0;
        let baseTitle = '';
        let blinkTimer = null;

        function render() {
            document.title = `${ALARM_EMOJIS[phase]} (${count}) ${baseTitle}`;
        }

        function blink() {
            render();
            phase = (phase + 1) % ALARM_EMOJIS.length;
            blinkTimer = setTimeout(blink, randomBetween(BLINK_MIN_MS, BLINK_MAX_MS));
        }

        function start() {
            active = true;
            baseTitle = document.title;
            phase = 0;
            blink();
        }

        function stop() {
            active = false;
            clearTimeout(blinkTimer);
            blinkTimer = null;
            document.title = baseTitle;
        }

        return {
            update(unseenCount) {
                count = unseenCount;
                if (count > 0 && !active) start();
                else if (count === 0 && active) stop();
            }
        };
    })();

    function scheduleAutoReload(delay) {
        if (reloadTimeoutHandle) {
            clearTimeout(reloadTimeoutHandle);
        }
        if (reloadCountdownInterval) {
            clearInterval(reloadCountdownInterval);
        }
        reloadDueAt = Date.now() + delay;
        reloadCountdownInterval = setInterval(updateReloadCountdown, 1000);
        updateReloadCountdown();
        reloadTimeoutHandle = setTimeout(tryAutoReload, delay);
    }

    function toggleEbayAutoReload() {
        ebayAutoReload = !ebayAutoReload;
        GM_setValue(EBAY_AUTO_RELOAD_KEY, ebayAutoReload);
        if (ebayAutoReload) {
            scheduleAutoReload(randomBetween(RELOAD_MIN_MS, RELOAD_MAX_MS));
        } else {
            clearTimeout(reloadTimeoutHandle);
            clearInterval(reloadCountdownInterval);
            reloadTimeoutHandle = null;
            reloadCountdownInterval = null;
            reloadDueAt = 0;
        }
        updatePanel();
    }

    function toggleStartAtTop() {
        startAtTop = !startAtTop;
        GM_setValue(START_AT_TOP_KEY, startAtTop);
        if (typeof history !== 'undefined') history.scrollRestoration = startAtTop ? 'manual' : 'auto';
        updatePanel();
    }

    // Waits while the user is scrolling or seen items are not yet saved, so no marks are lost.
    function tryAutoReload() {
        store.flush();
        if (store.pendingCount() > 0 || Date.now() - lastScrollAt < RECENT_SCROLL_MS) {
            scheduleAutoReload(RELOAD_POSTPONE_MS);
            return;
        }
        if (reloadCountdownInterval) {
            clearInterval(reloadCountdownInterval);
            reloadCountdownInterval = null;
        }
        if (reloadTimeoutHandle) {
            clearTimeout(reloadTimeoutHandle);
            reloadTimeoutHandle = null;
        }
        reloadDueAt = 0;
        leavingByScript = true;
        trace('auto reload');
        location.reload();
    }

    if (isNeokyoSearch()) {
        console.info(`[Cross-Market Seen Item Highlighter] Neokyo userscript active on ${location.pathname}; ${store.size()} stored items.`);
    }

    function isValidItemId(id) {
        return id.length <= MAX_ID_LENGTH && ID_PATTERN.test(id);
    }

    // Only items never seen before are recorded (D66), each once per visit.
    function recordEncounter(key) {
        if (encounteredThisVisit.has(key)) return;
        encounteredThisVisit.add(key);
        store.recordEncounter(key);
    }

    function recordMark(key, mark) {
        encounteredThisVisit.add(key);
        markedThisVisit.add(key);
        store.recordMark(key, mark);
    }

    function markSeen(itemId) {
        if (!isValidItemId(itemId)) {
            if (!reportedInvalidIds.has(itemId)) {
                console.warn(`[Cross-Market Seen Item Highlighter] Not saving item ID "${itemId}": it is longer than ${MAX_ID_LENGTH} characters or contains characters that are not allowed.`);
                reportedInvalidIds.add(itemId);
            }
            return;
        }
        recordEncounter(itemKey(itemId));
    }

    // Nothing is sent at close (D49). Only the leader asks, and only while its last round failed and batch keys
    // exist, so a browser close asks at most once (O-f); the script's own reload never asks.
    function promptBeforeLeaving(event) {
        if (leavingByScript || !sync.shouldPromptOnLeave()) {
            trace(`leaving${leavingByScript ? ' by script reload' : ''}, no prompt`);
            return;
        }
        trace('leaving while unsent items wait and sync fails, prompting');
        event.preventDefault();
        event.returnValue = '';
    }

    function downloadBackup() {
        downloadItems(store.allItems());
    }

    function downloadItems(items) {
        const backup = {
            format: BACKUP_FORMAT,
            version: 2,
            exportedAt: new Date().toISOString(),
            itemCount: Object.keys(items).length,
            migratedOrigins: GM_getValue(MIGRATED_ORIGINS_KEY, []),
            items
        };
        const url = URL.createObjectURL(new Blob([JSON.stringify(backup)], { type: 'application/json' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `seen-items-backup-${backup.exportedAt.replace(/[:.]/g, '-')}.json`;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        GM_setValue(LAST_BACKUP_KEY, Date.now());
        updatePanel();
    }

    // Empty when the last download is under a day old or nothing is stored yet.
    function backupReminderText() {
        if (store.size() === 0 || sync.serverHasCopy()) return '';
        const lastBackup = GM_getValue(LAST_BACKUP_KEY, 0);
        if (!lastBackup) return 'Last backup: never';
        const days = Math.floor((Date.now() - lastBackup) / BACKUP_REMINDER_MS);
        if (days < 1) return '';
        return `Last backup: ${days} ${days === 1 ? 'day' : 'days'} ago`;
    }

    function describeInvalidEntry(id, value) {
        if (typeof value !== 'string') {
            const kind = value === null ? 'null' : Array.isArray(value) ? 'an array'
                : typeof value === 'object' ? 'an object' : `a ${typeof value}`;
            return `"${id}": value is ${kind}, not text`;
        }
        const legacyId = LEGACY_ID_PATTERN.exec(id)?.[1];
        if (legacyId !== undefined && legacyId.length > MAX_ID_LENGTH) return `"${id}": longer than ${MAX_ID_LENGTH} characters`;
        const badChar = [...id].find(char => !ID_PATTERN.test(char));
        if (badChar !== undefined) return `"${id}": character "${badChar}" not allowed`;
        if (id.length === 0) return `"${id}": empty ID`;
        return `"${id}": longer than ${MAX_ID_LENGTH} characters`;
    }

    // Valid entries keep their order; fixed legacy IDs are appended unless the fixed ID already exists.
    function sanitizeRegistry(registry) {
        const clean = {};
        const legacy = [];
        const invalid = [];
        Object.entries(registry).forEach(([id, value]) => {
            const legacyId = LEGACY_ID_PATTERN.exec(id)?.[1];
            if (typeof value === 'string' && isValidItemId(id)) clean[id] = value;
            else if (typeof value === 'string' && legacyId !== undefined && isValidItemId(legacyId)) legacy.push([id, value]);
            else invalid.push([id, value]);
        });
        const fixed = legacy.map(([id, value]) => {
            const fixedId = id.match(LEGACY_ID_PATTERN)[1];
            if (!Object.hasOwn(clean, fixedId)) clean[fixedId] = value;
            return [id, fixedId];
        });
        return { clean, fixed, invalid };
    }

    function fixExample(fixed) {
        return fixed.length > 0 ? ` (e.g. "${fixed[0][0]}" -> "${fixed[0][1]}")` : '';
    }

    function listInvalidEntries(lines, source) {
        console.warn(`[Cross-Market Seen Item Highlighter] ${lines.length} invalid entries in ${source}:\n${lines.join('\n')}`);
        const shown = lines.slice(0, MAX_LISTED_PROBLEMS);
        const more = lines.length > shown.length ? `\n...and ${lines.length - shown.length} more (see console)` : '';
        return `${shown.join('\n')}${more}`;
    }

    function parseBackup(text) {
        let backup = null;
        try {
            backup = JSON.parse(text);
        } catch {
            backup = null;
        }
        const valid = backup?.format === BACKUP_FORMAT
            && (backup.version === 2 ? isPlainObject(backup.items) : isPlainObject(backup.registry));
        if (!valid) {
            window.alert('Import failed: this is not a seen-items backup file.');
            return null;
        }
        return backup;
    }

    // Version 1 files list IDs only; their items count as seen at import time.
    function readBackupItems(backup) {
        const now = nowMinute();
        const items = {};
        if (backup.version === 2) {
            const invalid = [];
            Object.entries(backup.items).forEach(([key, entry]) => {
                if (!isValidKey(key) || !isPlainObject(entry)) invalid.push(`"${key}": not a valid item entry`);
                else items[key] = normalizeEntry(entry, now);
            });
            return { items, fixed: [], invalid };
        }
        const { clean, fixed, invalid } = sanitizeRegistry(backup.registry);
        Object.keys(clean).forEach(id => { items[itemKey(id)] = { s: now }; });
        return { items, fixed, invalid: invalid.map(([id, value]) => describeInvalidEntry(id, value)) };
    }

    // Restore merges (D68): the file's items become one new batch key, which the leader sends. Nothing else is
    // written, so other tabs may stay open; dropping items not in the file needs a server delete (task 35).
    function importBackup(text) {
        const backup = parseBackup(text);
        if (!backup) return;
        const { items: incoming, fixed, invalid } = readBackupItems(backup);
        if (invalid.length > 0 && !window.confirm(`${invalid.length} entries in the file are invalid and cannot be fixed:\n\n${listInvalidEntries(invalid, 'the backup file')}\n\nSkip them and continue the restore?`)) {
            return;
        }
        const current = store.allItems();
        const currentCount = Object.keys(current).length;
        const incomingKeys = Object.keys(incoming);
        const matching = incomingKeys.filter(key => Object.hasOwn(current, key)).length;
        const notes = [`Add ${incomingKeys.length - matching} new items. ${matching} incoming items already stored. ${currentCount - matching} existing items are not in the file and will be kept.`];
        if (fixed.length > 0) notes.push(`${fixed.length} legacy IDs will be fixed${fixExample(fixed)}.`);
        if (!window.confirm(notes.join('\n\n'))) return;
        if (incomingKeys.length > 0) {
            try {
                store.writeBatch(incoming, 'restore');
            } catch (error) {
                console.error('[Cross-Market Seen Item Highlighter] Saving the restored items failed.', error);
                window.alert('Failed: the data could not be saved. Stored data was not changed.');
                return;
            }
        }
        window.alert(`Restore complete: ${Object.keys(store.allItems()).length} items stored. Reload to hide imported items on this page.`);
        updatePanel();
    }

    function chooseBackupFile() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'application/json,.json';
        input.addEventListener('change', async () => {
            const file = input.files?.[0];
            if (!file) return;
            if (file.size > MAX_BACKUP_BYTES) {
                window.alert('Import failed: the file is too large to be a seen-items backup.');
                return;
            }
            importBackup(await file.text());
        });
        input.click();
    }

    // Another tab may be the leader and write its cache part again, so this works only in the one open tab (D64).
    function resetLocalData() {
        if (!store.isReady()) {
            window.alert('This tab is not ready yet. Try again in a moment.');
            return;
        }
        gm.getTabs(tabs => {
            const others = Object.values(tabs || {}).filter(tab => tab?.seenTabId !== store.tabId()).length;
            if (others > 0) {
                window.alert(`Close all other tabs and windows of the sites first (${others} other ${others === 1 ? 'tab is' : 'tabs are'} open), then press Reset local data again.`);
                return;
            }
            store.flush();
            const unsent = store.unsentCount();
            const setUp = sync.isSetUp();
            const question = [`Delete the ${plural(store.size(), 'item')} stored in this browser?`];
            if (!setUp) {
                question.push('No server is set up, so they are lost for good unless you made a backup.');
            } else {
                if (unsent > 0) question.push(`${plural(unsent, 'entry')} ${unsent === 1 ? 'is' : 'are'} not sent to the server yet and will be lost.`);
                question.push('The server keeps its data; the items come back from the server. Your sign-in settings are kept.');
            }
            if (!window.confirm(question.join(' '))) return;
            store.resetLocalData();
            sync.resetState();
            seenAtPageLoad.clear();
            if (setUp) sync.pullAfterReset();
            window.alert(`Local data deleted.${setUp ? ' The items are loaded from the server now.' : ''}`);
            updatePanel();
        });
    }

    function applyPanelSide() {
        const side = GM_getValue(PANEL_SIDE_KEY, 'left') === 'right' ? 'right' : 'left';
        panelElements.host.style.left = side === 'left' ? '12px' : '';
        panelElements.host.style.right = side === 'right' ? '12px' : '';
        panelElements.move.textContent = side === 'left' ? 'Move panel right' : 'Move panel left';
    }

    function movePanel() {
        GM_setValue(PANEL_SIDE_KEY, GM_getValue(PANEL_SIDE_KEY, 'left') === 'right' ? 'left' : 'right');
        applyPanelSide();
    }

    function toggleHiddenItems() {
        showHidden = !showHidden;
        hiddenElements.forEach(element => { element.style.display = showHidden ? '' : 'none'; });
        updatePanel();
    }

    function createButton(text, action, onClick) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = text;
        button.setAttribute('data-action', action);
        button.addEventListener('click', onClick);
        return button;
    }

    function createSetupInput(name, placeholder, type, value) {
        const input = document.createElement('input');
        input.type = type;
        input.value = value;
        input.setAttribute('data-action', `setup-${name}`);
        input.setAttribute('placeholder', placeholder);
        input.setAttribute('autocomplete', 'off');
        return input;
    }

    function showSetupMessage(text) {
        if (panelElements) panelElements.setupMessage.textContent = text;
    }

    async function signIn() {
        const inputs = panelElements.setupInputs;
        showSetupMessage('Signing in...');
        const result = await sync.signIn({
            url: inputs.url.value, key: inputs.key.value, email: inputs.email.value, password: inputs.password.value
        });
        if (result.ok) inputs.password.value = '';
        showSetupMessage(result.message);
        updatePanel();
    }

    function signOut() {
        sync.signOut();
        showSetupMessage('Signed out.');
        updatePanel();
    }

    // A click on a text line copies it, for pasting the panel state into a report; the line flashes briefly.
    function makeCopyable(element) {
        element.setAttribute('data-copy', 'true');
        element.setAttribute('title', 'Click to copy');
        element.addEventListener('click', () => {
            if (!element.textContent) return;
            gm.setClipboard(element.textContent);
            element.style.backgroundColor = '#e5f3e8';
            setTimeout(() => { element.style.backgroundColor = ''; }, 600);
        });
    }

    function ensurePanel() {
        if (panelElements || !document.body) return;
        const host = document.createElement('div');
        host.id = 'cross-market-seen-panel';
        host.style.cssText = 'position:fixed;bottom:12px;z-index:2147483646;';
        const root = host.attachShadow({ mode: 'open' });
        const style = document.createElement('style');
        style.textContent = `
            section { box-sizing: border-box; display: flex; flex-direction: column; gap: 6px; width: 210px; padding: 10px; border: 1px solid #777; border-radius: 4px; background: #fff; color: #202020; box-shadow: 0 2px 8px #0003; font: 13px/1.4 Verdana, sans-serif; }
            p { margin: 0; }
            .pending { color: #b00020; }
            .sync-wait { color: #555; }
            .sync-ok { color: #14652c; }
            button { min-height: 32px; padding: 5px 8px; border: 1px solid #777; border-radius: 3px; background: #f5f5f5; color: #202020; font: inherit; cursor: pointer; }
            button:hover { background: #e5f3e8; }
            button:focus-visible { outline: 2px solid #14652c; outline-offset: 2px; }
            summary { min-height: 32px; box-sizing: border-box; padding: 5px 8px; border: 1px solid #777; border-radius: 3px; background: #f5f5f5; cursor: pointer; }
            summary:hover { background: #e5f3e8; }
            summary:focus-visible { outline: 2px solid #14652c; outline-offset: 2px; }
            .data-actions { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
            .storage-view { margin-top: 6px; white-space: pre-wrap; word-break: break-all; font: 11px/1.35 Consolas, monospace; }
            button.small { min-height: 22px; margin-top: 4px; padding: 1px 8px; font-size: 11px; }
            [data-copy] { cursor: copy; }
            input { box-sizing: border-box; width: 100%; min-height: 28px; padding: 4px 6px; border: 1px solid #777; border-radius: 3px; font: inherit; }
        `;
        const panel = document.createElement('section');
        panel.setAttribute('aria-label', 'Seen item registry');
        const total = document.createElement('p');
        const hidden = document.createElement('p');
        const pending = document.createElement('p');
        pending.className = 'pending';
        const storageWarning = document.createElement('p');
        storageWarning.className = 'pending';
        storageWarning.hidden = true;
        storageWarning.textContent = 'Storage write failed - back up and free space';
        const hideWarning = document.createElement('p');
        hideWarning.className = 'pending';
        const countdown = document.createElement('p');
        const syncStatus = document.createElement('p');
        syncStatus.hidden = true;
        const versionWarning = document.createElement('p');
        versionWarning.className = 'pending';
        versionWarning.hidden = true;
        const updateNotice = document.createElement('p');
        updateNotice.hidden = true;
        const sendAllButton = createButton('Send all', 'send-all', () => sync.sendAll());
        sendAllButton.hidden = true;
        const toggle = createButton('Show hidden items', 'toggle-hidden', toggleHiddenItems);
        const startAtTopToggle = createButton('Start pages at top: on', 'toggle-start-at-top', toggleStartAtTop);
        const backup = createButton('Back up data', 'backup', downloadBackup);
        const restore = createButton('Restore data', 'restore', chooseBackupFile);
        const resetLocal = createButton('Reset local data', 'reset-local', resetLocalData);
        const move = createButton('Move panel right', 'move-panel', movePanel);
        const dataMenu = document.createElement('details');
        const dataSummary = document.createElement('summary');
        dataSummary.textContent = 'Locally';
        const dataActions = document.createElement('div');
        dataActions.className = 'data-actions';
        dataActions.append(backup, restore, resetLocal);
        dataMenu.append(dataSummary, dataActions);
        const dbWarning = document.createElement('p');
        dbWarning.className = 'pending';
        dbWarning.hidden = true;
        const backupReminder = document.createElement('p');
        backupReminder.className = 'pending';
        backupReminder.hidden = true;
        const backupNow = createButton('Back up now', 'backup-now', downloadBackup);
        backupNow.hidden = true;
        const syncMenu = document.createElement('details');
        const syncSummary = document.createElement('summary');
        syncSummary.textContent = 'Sync - not set up';
        const signedIn = document.createElement('p');
        const setupMenu = document.createElement('details');
        const setupSummary = document.createElement('summary');
        setupSummary.textContent = 'Setup';
        const saved = sync.savedSetup();
        const setupInputs = {
            url: createSetupInput('url', 'Project URL', 'text', saved.url),
            key: createSetupInput('key', 'Publishable key', 'text', saved.key),
            email: createSetupInput('email', 'Email', 'text', saved.email),
            password: createSetupInput('password', 'Password', 'password', '')
        };
        const signInButton = createButton('Sign in', 'sign-in', signIn);
        const signOutButton = createButton('Sign out', 'sign-out', signOut);
        const setupMessage = document.createElement('p');
        setupMessage.setAttribute('data-action', 'setup-message');
        const setupActions = document.createElement('div');
        setupActions.className = 'data-actions';
        setupActions.append(...Object.values(setupInputs), signInButton, signOutButton, setupMessage);
        setupMenu.append(setupSummary, setupActions);
        const syncReceived = document.createElement('p');
        syncReceived.setAttribute('data-action', 'sync-received');
        const syncChecked = document.createElement('p');
        syncChecked.setAttribute('data-action', 'sync-checked');
        const syncActions = document.createElement('div');
        syncActions.className = 'data-actions';
        syncActions.append(signedIn, syncReceived, syncChecked, setupMenu);
        syncMenu.append(syncSummary, syncActions);
        const storageMenu = document.createElement('details');
        const storageSummary = document.createElement('summary');
        storageSummary.textContent = 'Storage';
        const storageView = document.createElement('div');
        storageView.className = 'storage-view';
        storageView.setAttribute('data-action', 'storage-view');
        const storageCopy = createButton('Copy', 'storage-copy', copyStorageView);
        storageCopy.className = 'small';
        const verboseToggle = createButton('Verbose log: off', 'verbose-toggle', toggleVerboseLog);
        const logDownload = createButton('Download log', 'log-download', downloadLog);
        const logCopy = createButton('Copy log', 'log-copy', () => gm.setClipboard(logText()));
        const logClear = createButton('Clear log', 'log-clear', clearLog);
        [verboseToggle, logDownload, logCopy, logClear].forEach(button => { button.className = 'small'; });
        storageMenu.append(storageSummary, storageView, storageCopy, verboseToggle, logDownload, logCopy, logClear);
        storageMenu.addEventListener('toggle', renderStorageView);
        const metricsMenu = document.createElement('details');
        const metricsSummary = document.createElement('summary');
        metricsSummary.textContent = 'Metrics';
        const metricsView = document.createElement('div');
        metricsView.className = 'storage-view';
        metricsView.setAttribute('data-action', 'metrics-view');
        const metricsCopy = createButton('Copy', 'metrics-copy', copyMetrics);
        const metricsDownload = createButton('Download', 'metrics-download', downloadMetrics);
        [metricsCopy, metricsDownload].forEach(button => { button.className = 'small'; });
        metricsMenu.append(metricsSummary, metricsView, metricsCopy, metricsDownload);
        metricsMenu.addEventListener('toggle', renderMetricsView);
        [total, hidden, pending, storageWarning, countdown, hideWarning, versionWarning, updateNotice, syncStatus, dbWarning, backupReminder, signedIn, syncReceived, syncChecked, setupMessage,
            storageView, metricsView].forEach(makeCopyable);
        panel.append(total, hidden, pending, storageWarning, countdown, hideWarning, dbWarning, backupReminder, backupNow, versionWarning, updateNotice, syncStatus, sendAllButton, toggle);
        const reloadToggle = isEbaySearch() ? createButton('Enable auto refresh', 'toggle-auto-refresh', toggleEbayAutoReload) : null;
        if (reloadToggle) panel.append(reloadToggle);
        panel.append(startAtTopToggle, syncMenu, dataMenu, storageMenu, metricsMenu, move);
        root.append(style, panel);
        document.body.append(host);
        panelElements = {
            host, total, hidden, pending, storageWarning, countdown, hideWarning, dbWarning, backupReminder, backupNow, versionWarning, updateNotice, syncStatus, sendAllButton, toggle,
            reloadToggle, startAtTopToggle, move, syncSummary, signedIn, syncReceived, syncChecked, setupInputs, signInButton, signOutButton, setupMessage,
            storageMenu, storageView, storageCopy, verboseToggle, metricsMenu, metricsView, metricsCopy
        };
        applyPanelSide();
        updateReloadCountdown();
    }

    function ageText(ms) {
        const seconds = Math.max(0, Math.floor(ms / 1000));
        if (seconds < 60) return `${seconds} s`;
        if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
        if (seconds < 48 * 3600) return `${Math.floor(seconds / 3600)} h`;
        return `${Math.floor(seconds / 86400)} days`;
    }

    const countText = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

    // Cache parts, then batch keys in time order, then 7.42 queues; reads every stored key.
    function readStorageLines(callback) {
        gm.getTabs(tabs => {
            const now = Date.now();
            const rank = { cache: 0, batch: 1, queue: 2 };
            const lines = store.describe().sort((a, b) => rank[a.kind] - rank[b.kind] || a.key.localeCompare(b.key)).map(entry => {
                const marks = entry.marks > 0 ? `, ${countText(entry.marks, 'mark')}` : '';
                if (entry.kind === 'cache') return `${entry.key}: ${countText(entry.items, 'item')}${marks}, cursor ${entry.cursor}`;
                const label = entry.kind === 'queue' ? ' (7.42 queue)' : '';
                return `${entry.key}${label}: ${countText(entry.items, 'item')}${marks}, written ${ageText(now - entry.written)} ago`;
            });
            if (store.pendingCount() > 0) lines.push(`not yet written: ${store.pendingCount()}`);
            const open = Object.keys(tabs || {}).length;
            lines.push(`this tab ${store.tabId()}: ${sync.isLeader() ? 'leader' : 'not leader'}, ${countText(open, 'open tab')}`);
            callback(lines);
        });
    }

    // Reads storage only while the Storage group is open.
    function renderStorageView() {
        if (!panelElements?.storageMenu.open) {
            if (panelElements) panelElements.storageView.textContent = '';
            return;
        }
        readStorageLines(lines => { panelElements.storageView.textContent = lines.join('\n'); });
    }

    function copyStorageView() {
        readStorageLines(lines => {
            gm.setClipboard([`Cross-Market Seen Item Highlighter ${SCRIPT_VERSION}, ${new Date().toISOString()}`, `Stored items: ${store.size()}`, ...lines].join('\n'));
            panelElements.storageCopy.textContent = 'Copied';
            setTimeout(() => { panelElements.storageCopy.textContent = 'Copy'; }, 1500);
        });
    }

    function toggleVerboseLog() {
        const on = GM_getValue(DEBUG_VERBOSE_KEY, false) !== true;
        if (!on) trace('verbose log off');
        GM_setValue(DEBUG_VERBOSE_KEY, on);
        if (on) trace(`verbose log on, ${SCRIPT_VERSION}`);
        updatePanel();
    }

    function logTime(ms) {
        const time = new Date(ms);
        const pad = (value, size = 2) => String(value).padStart(size, '0');
        return `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(time.getSeconds())}.${pad(time.getMilliseconds(), 3)}`;
    }

    // All tabs' logs merged by time; lines starting with # describe the file.
    function logText() {
        const lines = [];
        GM_listValues().filter(key => key.startsWith(DEBUG_LOG_PREFIX)).forEach(key => {
            const tab = key.slice(DEBUG_LOG_PREFIX.length);
            const stored = GM_getValue(key, []);
            (Array.isArray(stored) ? stored : []).forEach(([ms, text]) => lines.push({ ms, text: `[${tab}] ${text}` }));
        });
        lines.sort((a, b) => a.ms - b.ms);
        const first = lines[0] ? new Date(lines[0].ms).toISOString() : 'no lines';
        return [
            `# Cross-Market Seen Item Highlighter ${SCRIPT_VERSION} verbose log, exported ${new Date().toISOString()}, first line ${first}`,
            `# This tab: ${store.tabId()}, stored items: ${store.size()}, verbose ${GM_getValue(DEBUG_VERBOSE_KEY, false) === true ? 'on' : 'off'}`,
            ...lines.map(line => `${logTime(line.ms)} ${line.text}`)
        ].join('\n');
    }

    function downloadLog() {
        downloadFile(logText(), 'text/plain', `seen-items-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
    }

    function downloadFile(text, type, name) {
        const url = URL.createObjectURL(new Blob([text], { type }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    // A short label such as "Chrome 131 Windows", so downloads from several browsers can be told apart.
    function browserLabel() {
        const agent = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
        const name = [['Edge', /Edg\/(\d+)/], ['Firefox', /Firefox\/(\d+)/], ['Chrome', /Chrome\/(\d+)/], ['Safari', /Version\/(\d+).*Safari/]]
            .find(([, pattern]) => pattern.test(agent));
        const system = [['Windows', /Windows/], ['Android', /Android/], ['iOS', /iPhone|iPad/], ['macOS', /Mac OS X/], ['Linux', /Linux/]]
            .find(([, pattern]) => pattern.test(agent));
        return `${name ? `${name[0]} ${name[1].exec(agent)[1]}` : 'Unknown browser'} ${system ? system[0] : 'unknown system'}`;
    }

    function metricsTotal(days, fromDay) {
        const total = {};
        Object.entries(days).filter(([day]) => day >= fromDay).forEach(([, tabs]) => Object.values(tabs).forEach(counters => addCounters(total, counters)));
        return total;
    }

    // Panel lines for one period; lines whose numbers are all zero are left out.
    function metricsLines(label, counters) {
        const value = name => counters[name] ?? 0;
        const kb = bytes => (bytes / 1024).toFixed(1);
        const kinds = Object.keys(METRIC_KINDS);
        const sum = suffix => kinds.reduce((total, kind) => total + value(`${kind}${suffix}`), 0);
        const lines = kinds.filter(kind => value(`${kind}Count`) > 0)
            .map(kind => `${METRIC_KINDS[kind]} ${value(`${kind}Count`)}: ${kb(value(`${kind}BytesDown`))} KB down, ${kb(value(`${kind}BytesUp`))} KB up`);
        const requests = sum('Count');
        if (requests > 0) {
            const max = Math.max(...kinds.map(kind => value(`${kind}MaxMs`)));
            lines.push(`requests: avg ${Math.round(sum('Ms') / requests)} ms, max ${max} ms, ${sum('Slow')} slow, ${sum('Failed')} failed`);
        }
        if (value('pullRoundCount') + value('pullLoadCount') > 0) {
            lines.push(`pulls: ${plural(value('pullRoundRows') + value('pullLoadRows'), 'row')}, ${value('pullRoundEmpty') + value('pullLoadEmpty')} empty, `
                + `${value('echoRows')} echo, ${value('receivedRows')} received`);
        }
        if (value('sentEntries') + value('nullMarks') > 0) {
            lines.push(`sent: ${plural(value('sentEntries'), 'entry')}, ${value('unchangedEntries')} unchanged, ${plural(value('nullMarks'), 'null mark')}`);
        }
        const reasons = ROUND_REASONS.filter(reason => value(roundCounter(reason)) > 0);
        const rounds = reasons.reduce((total, reason) => total + value(roundCounter(reason)), 0);
        if (rounds > 0) {
            lines.push(`rounds: ${rounds} (${reasons.map(reason => `${reason} ${value(roundCounter(reason))}`).join(', ')}), `
                + `${value('failedRounds')} failed, ${plural(value('retriesScheduled'), 'retry')}`);
        }
        if (value('unsentAgeCount') > 0) {
            lines.push(`unsent age: avg ${Math.round(value('unsentAgeSumMs') / value('unsentAgeCount') / 1000)} s, max ${Math.round(value('unsentAgeMaxMs') / 1000)} s`);
        }
        if (value('newItems') + value('clicks') + value('batchKeysWritten') > 0) {
            lines.push(`items: ${value('newItems')} new, ${plural(value('clicks'), 'click')}, ${plural(value('batchKeysWritten'), 'batch key')}`);
        }
        if (value('batchFolds') + value('cacheFolds') > 0) {
            lines.push(`folds: ${value('batchFolds')} batch, ${value('cacheFolds')} cache (max ${value('cacheFoldMaxMs')} ms)`);
        }
        return lines.length > 0 ? [`${label}:`, ...lines.map(line => `  ${line}`)] : [`${label}: nothing yet`];
    }

    // Today and the last 7 days, summed over every tab's stored metrics plus what this tab has not written yet.
    function metricsText() {
        const days = metrics.byDay();
        const now = Date.now();
        return [
            ...metricsLines('Today', metricsTotal(days, metricsDay(now))),
            ...metricsLines('Last 7 days', metricsTotal(days, metricsDay(now - 6 * DAY_MS)))
        ].join('\n');
    }

    // Reads storage only while the Metrics group is open.
    function renderMetricsView() {
        if (!panelElements?.metricsMenu.open) {
            if (panelElements) panelElements.metricsView.textContent = '';
            return;
        }
        panelElements.metricsView.textContent = metricsText();
    }

    function copyMetrics() {
        gm.setClipboard(`Cross-Market Seen Item Highlighter ${SCRIPT_VERSION} metrics, ${browserLabel()}, ${new Date().toISOString()}\n${metricsText()}`);
        panelElements.metricsCopy.textContent = 'Copied';
        setTimeout(() => { panelElements.metricsCopy.textContent = 'Copy'; }, 1500);
    }

    // Every stored day; every field of METRIC_FIELDS is present (0 when not counted), so files are easy to compare.
    function downloadMetrics() {
        const filled = counters => Object.fromEntries([...new Set([...Object.keys(METRIC_FIELDS), ...Object.keys(counters)])]
            .map(name => [name, counters[name] ?? 0]));
        const days = {};
        Object.entries(metrics.byDay()).sort(([a], [b]) => a.localeCompare(b)).forEach(([day, tabs]) => {
            const total = {};
            Object.values(tabs).forEach(counters => addCounters(total, counters));
            days[`${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`] = {
                total: filled(total),
                tabs: Object.fromEntries(Object.entries(tabs).map(([tab, counters]) => [tab, filled(counters)]))
            };
        });
        const exportedAt = new Date().toISOString();
        const file = {
            format: METRICS_FORMAT,
            version: 1,
            scriptVersion: SCRIPT_VERSION,
            exportedAt,
            browser: browserLabel(),
            timezoneOffsetMinutes: new Date().getTimezoneOffset(),
            fields: METRIC_FIELDS,
            days
        };
        downloadFile(JSON.stringify(file, null, 1), 'application/json', `seen-items-metrics-${exportedAt.replace(/[:.]/g, '-')}.json`);
    }

    function clearLog() {
        GM_listValues().filter(key => key.startsWith(DEBUG_LOG_PREFIX)).forEach(key => GM_deleteValue(key));
    }

    function updatePanel() {
        if (!panelElements) return;
        panelElements.total.textContent = `Stored items: ${store.size()}`;
        panelElements.hidden.textContent = `Hidden on this page: ${hiddenElements.size}`;
        panelElements.pending.hidden = store.pendingCount() === 0;
        panelElements.pending.textContent = `Not yet saved: ${store.pendingCount()}`;
        panelElements.storageWarning.hidden = !store.writeFailed();
        const hideMarks = store.hideMarkCount();
        panelElements.hideWarning.hidden = hideMarks <= HIDE_MARK_WARNING_COUNT;
        panelElements.hideWarning.textContent = 'Hide-forever list over 20,000 items';
        const syncState = sync.status();
        const status = syncState.line;
        const versionText = sync.versionText();
        panelElements.versionWarning.hidden = !versionText;
        panelElements.versionWarning.textContent = versionText;
        const updateText = updates.updateText();
        panelElements.updateNotice.hidden = !updateText;
        panelElements.updateNotice.textContent = updateText;
        panelElements.syncStatus.hidden = !status;
        panelElements.sendAllButton.hidden = !status;
        if (status) {
            panelElements.syncStatus.textContent = status.text;
            panelElements.syncStatus.className = status.className;
        }
        panelElements.dbWarning.hidden = syncState.databaseBytes <= DATABASE_WARNING_BYTES;
        panelElements.dbWarning.textContent = 'Database over 400 MB of 500 MB';
        const reminder = backupReminderText();
        panelElements.backupReminder.hidden = !reminder;
        panelElements.backupReminder.textContent = reminder;
        panelElements.backupNow.hidden = !reminder;
        panelElements.syncSummary.textContent = syncState.summary.text;
        panelElements.syncSummary.className = syncState.summary.className;
        panelElements.signedIn.hidden = !status;
        panelElements.signedIn.textContent = `Signed in as ${syncState.email}`;
        panelElements.syncReceived.hidden = !status;
        panelElements.syncReceived.textContent = syncState.received;
        panelElements.syncChecked.hidden = !status;
        panelElements.syncChecked.textContent = syncState.checked;
        panelElements.signInButton.hidden = Boolean(status);
        panelElements.signOutButton.hidden = !status;
        panelElements.toggle.textContent = showHidden ? 'Hide seen items' : 'Show hidden items';
        panelElements.toggle.setAttribute('aria-pressed', String(showHidden));
        if (panelElements.reloadToggle) {
            panelElements.reloadToggle.textContent = ebayAutoReload ? 'Disable auto refresh' : 'Enable auto refresh';
            panelElements.reloadToggle.setAttribute('aria-pressed', String(ebayAutoReload));
        }
        panelElements.startAtTopToggle.textContent = `Start pages at top: ${startAtTop ? 'on' : 'off'}`;
        panelElements.startAtTopToggle.setAttribute('aria-pressed', String(startAtTop));
        updateReloadCountdown();
        renderStorageView();
        renderMetricsView();
        panelElements.verboseToggle.textContent = `Verbose log: ${GM_getValue(DEBUG_VERBOSE_KEY, false) === true ? 'on' : 'off'}`;
    }

    function isAtPageBottom() {
        const currentScroll = window.scrollY || window.pageYOffset;
        const windowHeight = window.innerHeight;
        const totalHeight = document.documentElement.scrollHeight;
        return (currentScroll + windowHeight) >= (totalHeight - 15);
    }

    function getTargetListingCards() {
        if (isEbaySearch()) {
            return document.querySelectorAll('ul.srp-results > li.s-card');
        }

        if (isNeokyoSearch()) {
            if (/\/(?:mercari|yahoofleamarket)\/?$/i.test(location.pathname)) {
                const marketplace = /\/mercari\/?$/i.test(location.pathname) ? 'mercari' : 'yahooFleaMarket';
                const productLinks = document.querySelectorAll(`a[href*="/en/product/${marketplace}/"]`);
                return Array.from(new Set(Array.from(productLinks, link =>
                    link.closest('.card') || link.closest('.product-card') || link.parentElement
                ).filter(Boolean)));
            }

            return document.querySelectorAll('.product-card.auction');
        }

        if (isZenMarketSearch()) {
            return document.querySelectorAll('a.product-item.product-link[href*="product.aspx"], a.product-item.product-link[href*="auction.aspx"]');
        }

        // First, check if standard top-level list wrappers exist on the current page layout
        let listItems = document.querySelectorAll('#content_inner form > div > ul > li, #content_inner form > ul > li, #top main section ul > li');
        if (listItems && listItems.length > 0) {
            return listItems;
        }
        // Fall back to alternative card grid classes ONLY if the outer list items do not exist
        return document.querySelectorAll('.g-itemCard, .yahooAuctionItemCard, div[class*="itemCard"]');
    }

    function getItemId(href) {
        if (isEbaySearch()) {
            try {
                const itemUrl = new URL(href, location.href);
                const match = itemUrl.pathname.match(/^\/itm\/(?:[^/]+\/)?(\d+)\/?$/i);
                return (itemUrl.hostname === 'ebay.com' || itemUrl.hostname === 'www.ebay.com') && match
                    ? `ebay_${match[1]}` : null;
            } catch (error) {
                return null;
            }
        }

        if (isNeokyoSearch()) {
            try {
                const itemUrl = new URL(href, location.href);
                const match = itemUrl.pathname.match(/^\/en\/product\/(?:yahoo|mercari|yahooFleaMarket)\/([a-zA-Z0-9_-]+)\/?$/i);
                return match ? match[1] : null;
            } catch (error) {
                return null;
            }
        }

        if (isZenMarketSite()) {
            try {
                const itemUrl = new URL(href, location.href);
                const itemCode = itemUrl.searchParams.get('itemCode');
                if (!['/product.aspx', '/auction.aspx'].includes(itemUrl.pathname.toLowerCase()) || !itemCode) return null;

                return itemCode;
            } catch (error) {
                return null;
            }
        }

        const match = href.match(ORIGINAL_SEARCH_REGEX);
        return (match && match[1]) ? match[1] : null;
    }

    function paintSeenItem(card) {
        card.style.border = '4px dashed #e74c3c';
        card.style.backgroundColor = '#fdf2f2';
    }

    function paintMarkedItem(card) {
        card.style.border = '4px solid #8b5a2b';
        card.style.backgroundColor = '#f3e9dc';
    }

    function hideSeenItem(card, marked = false) {
        const wrapper = isZenMarketSearch() ? card.closest('.product')
            : isNeokyoSearch() ? card.closest('.col-lg-3, .col-md-4, .col-xs-6') : null;
        const target = wrapper || card;
        if (marked) paintMarkedItem(card);
        else paintSeenItem(card);
        hiddenElements.add(target);
        target.style.display = showHidden ? '' : 'none';
    }

    function crossedEyeIcon() {
        const namespace = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(namespace, 'svg');
        [['viewBox', '0 0 24 24'], ['width', '16'], ['height', '16'], ['fill', 'none'], ['stroke', '#333'],
            ['stroke-width', '2'], ['stroke-linecap', 'round']].forEach(([name, value]) => svg.setAttribute(name, value));
        ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z', 'M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6z', 'M3 3l18 18'].forEach(d => {
            const path = document.createElementNS(namespace, 'path');
            path.setAttribute('d', d);
            svg.append(path);
        });
        return svg;
    }

    function ensureEyeButton(card, key) {
        if (eyeCards.has(card)) return;
        eyeCards.add(card);
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('data-action', 'hide-forever');
        button.setAttribute('title', 'Hide forever');
        button.setAttribute('aria-label', 'Hide forever');
        button.style.cssText = 'position:absolute;top:4px;right:4px;z-index:5;width:24px;height:24px;padding:3px;'
            + 'border:1px solid #777;border-radius:3px;background:#fffd;cursor:pointer;line-height:0;';
        button.append(crossedEyeIcon());
        button.addEventListener('click', event => toggleHideMark(card, key, event));
        if (window.getComputedStyle?.(card)?.position === 'static') card.style.position = 'relative';
        card.append(button);
    }

    // Card links must not open the item; the card hides at once and stays hidden until reload.
    function toggleHideMark(card, key, event) {
        event.preventDefault();
        event.stopPropagation();
        const marked = store.isHideMarked(key);
        recordMark(key, marked ? MARK_NONE : 'hide');
        hideSeenItem(card, !marked);
        store.flush('click');
        updatePanel();
    }

    function processZenMarketItemPage() {
        if (!isZenMarketItemPage()) return false;

        const pageText = `${document.title} ${document.body?.innerText || ''}`.toLowerCase();
        if (/just a moment|performing security verification|verify you are human/.test(pageText)) return true;

        const itemId = getItemId(location.href);
        if (!itemId || store.has(itemKey(itemId))) return true;

        console.info(`[Cross-Market Seen Item Highlighter] Marked ZenMarket item ${itemId} as seen.`);
        markSeen(itemId);
        store.flush();

        return true;
    }

    function getBuyeeRecommendationItemId(card) {
        const links = card.querySelectorAll('a[href]');
        for (const link of links) {
            const rawHref = typeof link.getAttribute === 'function' ? link.getAttribute('href') : link.href;
            if (!rawHref) continue;
            try {
                const absoluteHref = new URL(rawHref, location.href).href;
                const itemId = getItemId(absoluteHref);
                if (itemId) return itemId;
            } catch (error) {
                continue;
            }
        }
        return null;
    }

    function processBuyeeItemRecommendations() {
        if (!isBuyeeItemPage()) return false;

        const userReachedBottom = isAtPageBottom();
        const currentItemId = getItemId(location.href);
        const cards = document.querySelectorAll('.recommendItem__list .recommendItem__items');
        cards.forEach(card => {
            const itemId = getBuyeeRecommendationItemId(card);
            if (!itemId) return;
            const key = itemKey(itemId);
            if (seenAtPageLoad.has(key) || seenThisVisit.has(key) || store.has(key)) {
                paintSeenItem(card);
                return;
            }

            if (itemId === currentItemId) return;

            const position = card.getBoundingClientRect();
            const hasCompletelyLeftScreen = position.bottom < 0;
            const visibleAtBottomSweep = userReachedBottom && position.top < window.innerHeight;

            if (hasCompletelyLeftScreen || visibleAtBottomSweep) {
                markSeen(itemId);
                seenThisVisit.add(key);
                paintSeenItem(card);
            }
        });

        store.flush();

        return true;
    }

    function processStateEngine() {
        if (isNeokyoSearch() && !neokyoProcessEntryReported) {
            console.info(`[Cross-Market Seen Item Highlighter] Neokyo scan callback entered on ${location.pathname}.`);
            neokyoProcessEntryReported = true;
        }

        store.refresh();

        if (processZenMarketItemPage()) return;
        if (processBuyeeItemRecommendations()) return;
        if (!isSearchPage()) return;

        ensurePanel();
        const cards = getTargetListingCards();
        const userReachedBottom = isAtPageBottom();

        if (isNeokyoSearch() && !neokyoCardDiagnosticReported
            && (cards.length > 0 || Date.now() - neokyoDiagnosticStartedAt >= 5000)) {
            const cardLinks = Array.from(document.querySelectorAll('a[href*="/en/product/"]'));
            const sampleLink = cardLinks[0];
            const sampleId = sampleLink ? getItemId(sampleLink.href) : null;
            const previouslySeenCount = cardLinks.filter(link => {
                const id = link ? getItemId(link.href) : null;
                return id && store.has(itemKey(id));
            }).length;
            console.info(`[Cross-Market Seen Item Highlighter] Neokyo scan: ${cards.length} cards, ${cardLinks.length} Mercari product links, sample ID ${sampleId || 'none'}, ${previouslySeenCount} already stored.`);
            neokyoCardDiagnosticReported = true;
        }

        let unseenCount = 0;
        cards.forEach(card => {
            const linkSelector = isEbaySearch() ? 'a[href*="/itm/"]'
                : isNeokyoSearch() ? 'a[href*="/en/product/"]' : 'a[href*="/item/"]';
            const link = card.tagName === 'A' ? card : card.querySelector(linkSelector);
            if (!link) return;

            const href = link.href || "";
            const itemId = getItemId(href);

            if (!itemId) return;
            if (isBuyeeSite() && ['jdirectitems', 'auction', 'item', 'search', 'mercari'].includes(itemId)) return;
            const key = itemKey(itemId);
            if (isValidItemId(itemId)) ensureEyeButton(card, key);

            if (seenAtPageLoad.has(key) || markedThisVisit.has(key)) {
                hideSeenItem(card, store.isHideMarked(key));
                return;
            }

            if (seenThisVisit.has(key)) {
                paintSeenItem(card);
                return;
            }
            if (store.has(key)) return;

            const position = card.getBoundingClientRect();
            const hasCompletelyLeftScreen = (position.bottom < 0);
            const visibleAtBottomSweep = (userReachedBottom && position.top < window.innerHeight);

            if (hasCompletelyLeftScreen || visibleAtBottomSweep) {
                markSeen(itemId);
                seenThisVisit.add(key);
                paintSeenItem(card);
                window.dispatchEvent(new CustomEvent('buyeeItemSeen', { detail: { id: itemId } }));
                console.log(itemId + " added as hidden");
            } else {
                unseenCount++;
            }
        });

        newItemAlarm.update(unseenCount);
        store.flush();
        updatePanel();
    }

    function runStateEngineSafely() {
        try {
            processStateEngine();
            lastScanError = '';
        } catch (error) {
            const errorKey = `${error?.name || 'Error'}: ${error?.message || error}`;
            if (errorKey !== lastScanError) {
                console.error(`[Cross-Market Seen Item Highlighter] Scan failed on ${location.pathname}:`, error);
                lastScanError = errorKey;
            }
        }
    }

    setTimeout(runStateEngineSafely, 300);
    setTimeout(runStateEngineSafely, 800);
    window.addEventListener('scroll', () => { lastScrollAt = Date.now(); });
    window.addEventListener('scroll', runStateEngineSafely);
    window.addEventListener('beforeunload', promptBeforeLeaving);
    window.addEventListener('online', () => sync.online());
    window.addEventListener('focus', () => sync.focused());
    window.addEventListener('blur', () => trace('tab lost focus'));
    window.addEventListener('pagehide', () => metrics.write(true));
    document.addEventListener('visibilitychange', () => {
        trace(`tab ${document.visibilityState}`);
        if (document.visibilityState === 'hidden') metrics.write(true);
    });
    setInterval(runStateEngineSafely, 1500);
    setInterval(sync.tick, SYNC_TICK_MS);
    setInterval(function checkForUpdate() { updates.run(); }, UPDATE_CHECK_TICK_MS);
    setInterval(function writeMetrics() { metrics.write(false); }, METRICS_CHECK_MS);
    store.start(pageHasFocus());
    if (isSearchPage() && (!isEbaySearch() || ebayAutoReload)) scheduleAutoReload(randomBetween(RELOAD_MIN_MS, RELOAD_MAX_MS));
})();
