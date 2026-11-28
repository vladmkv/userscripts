// ==UserScript==
// @name         Cross-Market Seen Item Highlighter
// @namespace    http://tampermonkey.net
// @version      7.42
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
// @grant        GM_addValueChangeListener
// @grant        GM_getTab
// @grant        GM_saveTab
// @grant        GM_getTabs
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      supabase.co
// @connect      127.0.0.1
// @connect      localhost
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
    const SNAPSHOT_KEY = 'seen_items_previous';
    // Items are kept in the server cache plus one outbox per tab; only the owning tab writes its outbox.
    const CACHE_KEY = 'cache';
    const OUTBOX_PREFIX = 'outbox_';
    const MIGRATED_OUTBOX_KEY = 'outbox_migrated';
    const STORAGE_MIGRATED_KEY = 'seen_storage_migrated_at';
    const MINUTE_MS = 60000;
    const FIRST_VALID_MINUTE = 26297280; // 2020-01-01 UTC
    const CLOCK_TOLERANCE_MINUTES = 10;
    const MARKET_PATTERN = /^[a-z0-9]{0,20}$/;
    const MARK_PATTERN = /^[a-z]{1,20}$/;
    // Mark value of an item whose mark was removed; it must outrank older marks in other outboxes.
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
    const SYNC_URL_KEY = 'sync_url';
    const SYNC_PUBLISHABLE_KEY_KEY = 'sync_publishable_key';
    const SYNC_SESSION_KEY = 'sync_session';
    const SYNC_LAST_OK_KEY = 'sync_last_ok_at';
    const SYNC_LAST_ERROR_KEY = 'sync_last_error';
    const SEND_DELAY_MS = 3000;
    const SEND_MAX_DELAY_MS = 15000;
    // Random, so tabs that failed together do not all retry at the same moment.
    const SEND_RETRY_MIN_MS = 10000;
    const SEND_RETRY_MAX_MS = 20000;
    // HTTP 429: the server asks for fewer requests.
    const SEND_RETRY_TOO_MANY_MS = 60000;
    const REQUEST_TIMEOUT_MS = 30000;
    const SESSION_MARGIN_SECONDS = 60;
    const PUSH_CHUNK_SIZE = 5000;
    const ORPHAN_MIN_AGE_MS = 30000;
    const ORPHAN_CHECK_MS = 60000;
    const SEND_REQUEST_KEY = 'send_request';
    const UNSENT_COUNT_MAX_AGE_MS = 5000;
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

    // The later seen time wins; of two marks, the later click wins.
    function mergeEntry(items, key, entry) {
        const current = items[key];
        const merged = { ...current, s: Math.max(current?.s ?? 0, entry.s) };
        if (entry.m !== undefined && (current?.m === undefined || (entry.mt ?? 0) >= (current.mt ?? 0))) {
            merged.m = entry.m;
            if (entry.mt === undefined) delete merged.mt;
            else merged.mt = entry.mt;
        }
        items[key] = merged;
    }

    // Valid items of one stored cache or outbox value. Nothing is dropped for its age (D57).
    function readItems(value, now) {
        const items = {};
        if (!isPlainObject(value?.items)) return items;
        Object.entries(value.items).forEach(([key, entry]) => {
            if (isValidKey(key)) items[key] = normalizeEntry(entry, now);
        });
        return items;
    }

    function plural(count, word) {
        return `${count} ${count === 1 ? word : word.endsWith('y') ? `${word.slice(0, -1)}ies` : `${word}s`}`;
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

    // Item storage: the server cache plus one outbox per tab, kept in Tampermonkey storage. It knows nothing
    // about pages or the server; gm holds the Tampermonkey storage and tab functions it needs.
    function createStore(gm, trace = () => {}) {
        const knownKeys = new Set();
        // Latest known mark per item: { m, mt }; mt 0 means the mark came from the cache or the server.
        const currentMarks = new Map();
        // Changes not yet written to this tab's outbox.
        const pendingWrites = new Map();
        const subscribedKeys = new Set();
        const listeners = { ready: [], ownChange: [], serverItems: [] };
        let ownOutboxKey = null;
        let ownItems = {};
        let writeRetryAt = 0;
        let writeRetryDelay = 5000;
        let lastWriteError = '';
        let unsentCount = 0;
        let ownUnsentCount = 0;
        let unsentCountAt = 0;

        const emit = (name, ...args) => listeners[name].forEach(listener => listener(...args));
        const isOutboxKey = key => key.startsWith(OUTBOX_PREFIX);
        const isItemStoreKey = key => key === CACHE_KEY || isOutboxKey(key);
        const invalidateUnsentCount = () => { unsentCountAt = 0; };

        // At page load, empty outboxes (usually from closed tabs whose entries were sent) are removed.
        function readAllItems(deleteEmptyOutboxes = false) {
            const now = nowMinute();
            const items = {};
            gm.listValues().filter(isItemStoreKey).forEach(storeKey => {
                const stored = readItems(gm.getValue(storeKey, null), now);
                if (deleteEmptyOutboxes && isOutboxKey(storeKey) && Object.keys(stored).length === 0) {
                    gm.deleteValue(storeKey);
                    trace(`deleted empty ${storeKey} at load`);
                    return;
                }
                Object.entries(stored).forEach(([key, entry]) => mergeEntry(items, key, entry));
            });
            return items;
        }

        // GM_setValue returns nothing, so success is confirmed by reading every entry back.
        function writeOutbox(storeKey, items, extra = {}) {
            gm.setValue(storeKey, { last: Date.now(), ...extra, items });
            const saved = gm.getValue(storeKey, null)?.items;
            const keys = Object.keys(items);
            if (!isPlainObject(saved) || Object.keys(saved).length !== keys.length
                || keys.some(key => saved[key]?.s !== items[key].s || saved[key]?.m !== items[key].m || saved[key]?.mt !== items[key].mt)) {
                throw new Error(`${storeKey} did not read back as written`);
            }
        }

        function cacheCursor() {
            const cursor = gm.getValue(CACHE_KEY, null)?.cursor;
            return Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
        }

        // The id of the server database the cache was pulled from; null for a cache without one.
        function cacheDatabase() {
            const database = gm.getValue(CACHE_KEY, null)?.database;
            return typeof database === 'string' && database ? database : null;
        }

        // True when the cache holds anything from a server: a cursor, or items pulled or confirmed.
        function cacheInUse() {
            const stored = gm.getValue(CACHE_KEY, null);
            return cacheCursor() > 0 || (isPlainObject(stored?.items) && Object.keys(stored.items).length > 0);
        }

        // The base is the server change number this tab knew when its outbox started; a resend by another
        // tab sends it so the server can drop marks that were changed after it.
        function writeOwnOutbox(items) {
            const stored = gm.getValue(ownOutboxKey, null);
            writeOutbox(ownOutboxKey, items, { base: Number.isInteger(stored?.base) ? stored.base : cacheCursor() });
        }

        // One-time copy of the pre-sync registry; every item counts as seen at migration time.
        function migrateLegacyRegistry() {
            if (gm.getValue(STORAGE_MIGRATED_KEY, null) !== null) return;
            const legacy = gm.getValue(REGISTRY_KEY, {});
            const { clean, fixed, invalid } = sanitizeRegistry(isPlainObject(legacy) ? legacy : {});
            const now = nowMinute();
            const items = Object.fromEntries(Object.keys(clean).map(id => [itemKey(id), { s: now }]));
            try {
                if (Object.keys(items).length > 0) writeOutbox(MIGRATED_OUTBOX_KEY, items);
                gm.setValue(STORAGE_MIGRATED_KEY, Date.now());
                console.info(`[Cross-Market Seen Item Highlighter] Moved ${Object.keys(items).length} stored items to the new format (${fixed.length} legacy IDs fixed, ${invalid.length} invalid entries skipped); ${REGISTRY_KEY} is kept unchanged.`);
            } catch (error) {
                console.error('[Cross-Market Seen Item Highlighter] Moving stored items to the new format failed; it will be retried on the next page load.', error);
            }
        }

        function noteMark(key, entry) {
            if (entry.m === undefined) return;
            const current = currentMarks.get(key);
            if (!current || (entry.mt ?? 0) >= current.mt) currentMarks.set(key, { m: entry.m, mt: entry.mt ?? 0 });
        }

        function addKnownKeys(value) {
            Object.entries(readItems(value, nowMinute())).forEach(([key, entry]) => {
                knownKeys.add(key);
                noteMark(key, entry);
            });
        }

        // Keys other tabs add or change after load count as stored; a remote change to this tab's own
        // outbox can only be a restore in another tab, which replaces what this tab holds.
        function subscribe(storeKey, readNow) {
            if (subscribedKeys.has(storeKey)) return;
            subscribedKeys.add(storeKey);
            if (readNow) addKnownKeys(gm.getValue(storeKey, null));
            gm.addValueChangeListener(storeKey, (changedKey, oldValue, newValue, remote) => {
                if (!remote) return;
                invalidateUnsentCount();
                if (changedKey === ownOutboxKey) {
                    ownItems = readItems(newValue, nowMinute());
                    trace(`own queue replaced by another tab, now ${plural(Object.keys(ownItems).length, 'entry')}`);
                } else {
                    addKnownKeys(newValue);
                }
            });
        }

        // Only this tab writes its outbox, so nothing from other tabs needs merging.
        function flush() {
            if (pendingWrites.size === 0 || !ownOutboxKey || Date.now() < writeRetryAt) return;
            const entries = [...pendingWrites];
            const items = { ...ownItems };
            entries.forEach(([key, entry]) => mergeEntry(items, key, entry));
            try {
                writeOwnOutbox(items);
                ownItems = items;
                entries.forEach(([key, entry]) => { if (pendingWrites.get(key) === entry) pendingWrites.delete(key); });
                writeRetryAt = 0;
                writeRetryDelay = 5000;
                lastWriteError = '';
                invalidateUnsentCount();
                trace(`queue: wrote ${plural(entries.length, 'change')}, now ${plural(Object.keys(items).length, 'entry')}`);
                emit('ownChange');
            } catch (error) {
                writeRetryAt = Date.now() + writeRetryDelay;
                writeRetryDelay = Math.min(writeRetryDelay * 2, 60000);
                const errorKey = `${error?.name || 'Error'}: ${error?.message || error}`;
                trace(`queue: writing ${plural(entries.length, 'change')} failed (${errorKey}), retry in ${writeRetryAt - Date.now()} ms`);
                if (errorKey !== lastWriteError) {
                    console.error(`[Cross-Market Seen Item Highlighter] Saving ${entries.length} seen items failed; will retry.`, error);
                    lastWriteError = errorKey;
                }
            }
        }

        // The tab object survives reloads, so a reloaded tab keeps its outbox.
        function start() {
            gm.getTab(tab => {
                if (!tab.seenOutboxId) {
                    tab.seenOutboxId = Math.random().toString(36).slice(2, 10);
                    gm.saveTab(tab);
                }
                ownOutboxKey = OUTBOX_PREFIX + tab.seenOutboxId;
                ownItems = readItems(gm.getValue(ownOutboxKey, null), nowMinute());
                trace(`own queue ${ownOutboxKey}: ${plural(Object.keys(ownItems).length, 'entry')} at load`);
                subscribe(ownOutboxKey, false);
                flush();
                emit('ready');
            });
        }

        // Entries changed since they were sent stay for the next send.
        function removeConfirmed(confirmed) {
            const items = { ...ownItems };
            let removed = 0;
            confirmed.forEach(([key, sent]) => {
                const current = items[key];
                if (current && current.s === sent.s && current.m === sent.m && current.mt === sent.mt) {
                    delete items[key];
                    removed++;
                }
            });
            const changed = confirmed.length - removed;
            if (removed === 0) {
                if (changed > 0) trace(`queue: kept ${plural(changed, 'entry')} changed while being sent`);
                return;
            }
            invalidateUnsentCount();
            try {
                if (Object.keys(items).length === 0) gm.deleteValue(ownOutboxKey);
                else writeOwnOutbox(items);
                ownItems = items;
                trace(`queue: removed ${removed} confirmed${changed > 0 ? `, kept ${changed} changed while being sent` : ''}, now ${plural(Object.keys(items).length, 'entry')}`);
            } catch (error) {
                console.error('[Cross-Market Seen Item Highlighter] Removing sent items from the outbox failed; they will be sent again.', error);
            }
        }

        // Server rows replace cache entries; the cursor is the last change number the cache is complete up to.
        function applyServerRows(rows, cursor, database) {
            const now = nowMinute();
            const items = readItems(gm.getValue(CACHE_KEY, null), now);
            const received = Object.entries(rows).filter(([key]) => isValidKey(key)).map(([key, row]) => [key, normalizeEntry(row, now)]);
            received.forEach(([key, entry]) => { items[key] = entry; });
            writeOutbox(CACHE_KEY, items, { cursor, database });
            trace(`cache: ${plural(received.length, 'row')} from the server, cursor ${cursor}, now ${plural(Object.keys(items).length, 'item')}`);
            received.forEach(([key, entry]) => {
                knownKeys.add(key);
                if (entry.m !== undefined) noteMark(key, entry);
                else if (currentMarks.get(key)?.mt === 0) currentMarks.delete(key);
            });
            emit('serverItems', received.map(([key]) => key));
        }

        // Entries the server confirmed are server data now; the cursor stays, so a later pull still returns them.
        function mergeConfirmed(confirmed) {
            const items = readItems(gm.getValue(CACHE_KEY, null), nowMinute());
            confirmed.forEach(([key, entry]) => {
                const current = items[key];
                const merged = { s: Math.max(current?.s ?? 0, entry.s) };
                const mark = entry.m !== undefined ? markOf(entry) : current?.m;
                if (mark) merged.m = mark;
                items[key] = merged;
            });
            writeOutbox(CACHE_KEY, items, { cursor: cacheCursor(), database: cacheDatabase() ?? undefined });
            trace(`cache: merged ${confirmed.length} confirmed, now ${plural(Object.keys(items).length, 'item')}`);
        }

        // Replaces this tab's outbox. Result: 'ok', 'not-ready', 'restored-previous' (saving failed, the old
        // outbox is back) or 'failed' (putting the old outbox back failed as well).
        function commitOwnItems(items) {
            if (!ownOutboxKey) return 'not-ready';
            const previous = ownItems;
            try {
                writeOwnOutbox(items);
                ownItems = items;
                pendingWrites.clear();
                Object.keys(items).forEach(key => knownKeys.add(key));
                invalidateUnsentCount();
                emit('ownChange');
                return 'ok';
            } catch (error) {
                console.error('[Cross-Market Seen Item Highlighter] Saving failed; putting previous data back.', error);
            }
            try {
                writeOwnOutbox(previous);
                return 'restored-previous';
            } catch (error) {
                console.error('[Cross-Market Seen Item Highlighter] Putting previous data back failed.', error);
                return 'failed';
            }
        }

        function keepSnapshot(items) {
            try {
                writeOutbox(SNAPSHOT_KEY, items);
                return true;
            } catch (error) {
                console.error('[Cross-Market Seen Item Highlighter] Could not keep a snapshot; stored data was not touched.', error);
                return false;
            }
        }

        // After a restore only this tab's outbox remains; the cache and other outboxes are removed.
        function removeOtherStores() {
            gm.listValues().filter(key => isItemStoreKey(key) && key !== ownOutboxKey).forEach(key => gm.deleteValue(key));
            knownKeys.clear();
            Object.keys(ownItems).forEach(key => knownKeys.add(key));
            invalidateUnsentCount();
        }

        migrateLegacyRegistry();
        const loadedItems = readAllItems(true);
        Object.entries(loadedItems).forEach(([key, entry]) => {
            knownKeys.add(key);
            noteMark(key, entry);
        });
        gm.listValues().filter(isItemStoreKey).forEach(key => subscribe(key, false));

        return {
            start,
            on: (name, listener) => listeners[name].push(listener),
            loadedKeys: () => Object.keys(loadedItems),
            size: () => knownKeys.size,
            has: key => knownKeys.has(key),
            isHideMarked: key => currentMarks.get(key)?.m === 'hide',
            hideMarkCount: () => [...currentMarks.values()].filter(mark => mark.m === 'hide').length,
            // Picks up keys that other tabs created after this page loaded.
            refresh: () => gm.listValues().filter(isItemStoreKey).forEach(key => subscribe(key, true)),
            recordEncounter(key) {
                knownKeys.add(key);
                pendingWrites.set(key, { s: nowMinute() });
            },
            // A click replaces any unsaved state of the item, so only the last of several clicks is stored.
            recordMark(key, mark) {
                knownKeys.add(key);
                const entry = { s: nowMinute(), m: mark, mt: Date.now() };
                pendingWrites.set(key, entry);
                noteMark(key, entry);
            },
            flush,
            pendingCount: () => pendingWrites.size,
            isReady: () => ownOutboxKey !== null,
            hasUnsent: () => pendingWrites.size > 0 || Object.keys(ownItems).length > 0,
            ownEntries: () => Object.entries(ownItems),
            removeConfirmed,
            otherOutboxes: () => gm.listValues().filter(key => isOutboxKey(key) && key !== ownOutboxKey)
                .map(key => ({ key, id: key.slice(OUTBOX_PREFIX.length), last: gm.getValue(key, null)?.last ?? 0 })),
            readOutbox(key) {
                const stored = gm.getValue(key, null);
                return {
                    entries: Object.entries(readItems(stored, nowMinute())),
                    base: Number.isInteger(stored?.base) ? stored.base : undefined,
                    last: stored?.last
                };
            },
            // With last given, the outbox is deleted only if nobody wrote it since it was read.
            deleteOutbox(key, last) {
                if (last !== undefined && gm.getValue(key, null)?.last !== last) {
                    trace(`kept ${key}: written again while it was being sent`);
                    return;
                }
                gm.deleteValue(key);
                invalidateUnsentCount();
                trace(`deleted ${key}`);
            },
            // Entries in every outbox of this browser, recomputed at most every few seconds (or now with fresh).
            countUnsent(fresh = false) {
                if (fresh) invalidateUnsentCount();
                if (Date.now() - unsentCountAt > UNSENT_COUNT_MAX_AGE_MS) {
                    const now = nowMinute();
                    const counts = gm.listValues().filter(isOutboxKey)
                        .map(key => [key, Object.keys(readItems(gm.getValue(key, null), now)).length]);
                    const total = counts.reduce((sum, [, count]) => sum + count, 0);
                    if (total !== unsentCount || unsentCountAt === 0) {
                        trace(`unsent count ${total} (${counts.map(([key, count]) => `${key}${key === ownOutboxKey ? ' this tab' : ''}: ${count}`).join(', ') || 'no queues'})`);
                    }
                    unsentCount = total;
                    ownUnsentCount = counts.find(([key]) => key === ownOutboxKey)?.[1] ?? 0;
                    unsentCountAt = Date.now();
                }
                return unsentCount;
            },
            // Entries in this tab's own outbox, from the same scan as countUnsent.
            countOwnUnsent() {
                this.countUnsent();
                return ownUnsentCount;
            },
            tabId: () => (ownOutboxKey ? ownOutboxKey.slice(OUTBOX_PREFIX.length) : null),
            cacheCursor,
            cacheDatabase,
            cacheInUse,
            applyServerRows,
            mergeConfirmed,
            allItems() {
                const items = readAllItems();
                pendingWrites.forEach((entry, key) => mergeEntry(items, key, entry));
                return items;
            },
            ownItemsWithPending() {
                const items = { ...ownItems };
                pendingWrites.forEach((entry, key) => mergeEntry(items, key, entry));
                return items;
            },
            commitOwnItems,
            keepSnapshot,
            removeOtherStores,
            // Deletes the cache, every queue (this tab's too) and the Restore snapshot. The caller makes sure no
            // other tab is open: they would write their queues again.
            resetLocalData() {
                gm.listValues().filter(isItemStoreKey).forEach(key => gm.deleteValue(key));
                gm.deleteValue(SNAPSHOT_KEY);
                ownItems = {};
                pendingWrites.clear();
                knownKeys.clear();
                currentMarks.clear();
                writeRetryAt = 0;
                invalidateUnsentCount();
                trace('local data reset');
            },
            // Read-only overview of every stored key, for the panel's Storage view.
            describe() {
                const now = nowMinute();
                return gm.listValues().filter(isItemStoreKey).map(key => {
                    const stored = gm.getValue(key, null);
                    const entries = Object.values(readItems(stored, now));
                    return {
                        key,
                        own: key === ownOutboxKey,
                        id: isOutboxKey(key) ? key.slice(OUTBOX_PREFIX.length) : null,
                        items: entries.length,
                        marks: entries.filter(entry => markOf(entry)).length,
                        last: Number.isFinite(stored?.last) ? stored.last : 0,
                        cursor: key === CACHE_KEY ? cacheCursor() : undefined
                    };
                });
            }
        };
    }

    class SyncError extends Error {
        constructor(message, retry = true, status = 0) {
            super(message);
            this.retry = retry;
            this.status = status;
        }
    }

    function describeSyncError(error) {
        return error instanceof SyncError ? error.message : `Unexpected error: ${error?.message || error}`;
    }

    // Sync client: sends this browser's outboxes to the server and pulls server changes into the store. It uses
    // only the store interface; gm holds the Tampermonkey request, tab list and settings functions it needs.
    function createSync(store, gm, trace = () => {}) {
        let sendTimerHandle = null;
        let firstUnsentAt = 0;
        let sendInFlight = false;
        let sendAgain = false;
        let lastSyncWarning = '';
        let lastStatusText = '';
        let databaseBytes = 0;
        let loadPull = Promise.resolve();
        let pullsInFlight = 0;
        const adoptingKeys = new Set();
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

        function supabaseRequest(target, path, body, token) {
            return new Promise((resolve, reject) => {
                const headers = { 'Content-Type': 'application/json', apikey: target.key };
                if (token) headers.Authorization = `Bearer ${token}`;
                gm.xmlhttpRequest({
                    method: 'POST',
                    url: target.url + path,
                    headers,
                    data: JSON.stringify(body),
                    timeout: REQUEST_TIMEOUT_MS,
                    onload: response => {
                        let parsed = null;
                        try {
                            parsed = response.responseText ? JSON.parse(response.responseText) : null;
                        } catch (error) {
                            parsed = null;
                        }
                        resolve({ status: response.status, body: parsed, headers: response.responseHeaders || '' });
                    },
                    onerror: () => reject(new SyncError('Network error')),
                    ontimeout: () => reject(new SyncError('Request timed out'))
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
            const response = await supabaseRequest(target, '/auth/v1/token?grant_type=refresh_token', { refresh_token: stored.refresh_token });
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

        // A server clock more than 10 minutes away from this one pauses sending until a pull at load is within tolerance again.
        function checkServerClock(headers) {
            const serverTime = Date.parse(/^date:\s*(.+?)\s*$/im.exec(headers)?.[1] ?? '');
            if (!Number.isFinite(serverTime)) return;
            const offsetMinutes = Math.round((Date.now() - serverTime) / MINUTE_MS);
            if (Math.abs(offsetMinutes) <= CLOCK_TOLERANCE_MINUTES) return;
            const message = `Clock is off by ${Math.abs(offsetMinutes)} minutes. Sync paused`;
            gm.setValue(SYNC_PAUSED_KEY, message);
            throw new SyncError(message, false);
        }

        async function callRpc(target, name, args) {
            let token = await accessToken(target, null);
            let response = await supabaseRequest(target, `/rest/v1/rpc/${name}`, args, token);
            checkServerClock(response.headers);
            if (response.status === 401) {
                token = await accessToken(target, token);
                response = await supabaseRequest(target, `/rest/v1/rpc/${name}`, args, token);
            }
            if (response.status < 200 || response.status >= 300) {
                const detail = typeof response.body?.message === 'string' ? `: ${response.body.message.slice(0, 100)}` : '';
                throw new SyncError(`Server error (HTTP ${response.status})${detail}`, response.status >= 500 || response.status === 429, response.status);
            }
            return response.body;
        }

        // Encounters go in batches; marks go one by one. Own marks carry no base because this tab's click is its
        // newest intent; a closed tab's marks carry the base it stored.
        async function pushEntries(target, entries, confirm, base) {
            const encounters = entries.filter(([, entry]) => entry.m === undefined);
            const marks = entries.filter(([, entry]) => entry.m !== undefined);
            for (let start = 0; start < encounters.length; start += PUSH_CHUNK_SIZE) {
                const chunk = encounters.slice(start, start + PUSH_CHUNK_SIZE);
                await callRpc(target, 'push_seen', { entries: Object.fromEntries(chunk.map(([key, entry]) => [key, entry.s])) });
                confirm(chunk);
            }
            for (const [key, entry] of marks) {
                const args = { item_key: key, new_mark: markOf(entry) };
                if (base !== undefined) args.base = base;
                await callRpc(target, 'set_mark', args);
                confirm([[key, entry]]);
            }
        }

        function armSendTimer(delay) {
            if (sendTimerHandle) clearTimeout(sendTimerHandle);
            sendTimerHandle = setTimeout(runScheduledSend, delay);
        }

        // Debounced: 3 s after the last change, but at most 15 s after the first unsent one.
        function scheduleSendAfterChange() {
            if (!settings() || store.ownEntries().length === 0) return;
            const now = Date.now();
            if (!firstUnsentAt) firstUnsentAt = now;
            armSendTimer(Math.max(0, Math.min(SEND_DELAY_MS, firstUnsentAt + SEND_MAX_DELAY_MS - now)));
        }

        function runScheduledSend() {
            sendTimerHandle = null;
            sendOwnOutbox();
        }

        function recordSyncError(message) {
            gm.setValue(SYNC_LAST_ERROR_KEY, message);
            if (message !== lastSyncWarning) {
                console.warn(`[Cross-Market Seen Item Highlighter] Sync problem: ${message}. Items not yet sent stay in the outboxes.`);
                lastSyncWarning = message;
            }
        }

        // Every other open tab sends its own queue when this key changes (Tampermonkey delivers it to hidden tabs too).
        function askOpenTabsToSend(reason) {
            trace(`send request sent (${reason})`);
            gm.setValue(SEND_REQUEST_KEY, `${Date.now()}-${Math.random()}`);
        }

        // After a failure, the first success also wakes the other tabs, whose retry timers may be slowed in the background.
        function recordSendSuccess() {
            const recovered = gm.getValue(SYNC_LAST_ERROR_KEY, null) !== null;
            gm.setValue(SYNC_LAST_OK_KEY, Date.now());
            if (recovered) gm.deleteValue(SYNC_LAST_ERROR_KEY);
            if (gm.getValue(SYNC_RETRY_AT_KEY, null) !== null) gm.deleteValue(SYNC_RETRY_AT_KEY);
            lastSyncWarning = '';
            if (recovered) askOpenTabsToSend('first success after a failure');
        }

        function mergeIntoCache(confirmedEntries) {
            if (confirmedEntries.length === 0) return;
            try {
                store.mergeConfirmed(confirmedEntries);
            } catch (error) {
                console.error('[Cross-Market Seen Item Highlighter] Updating the cache after sending failed; the next pull restores it.', error);
            }
        }

        // Once per page load: changes since the cached cursor. Sends wait for the latest pull (loadPull), so a
        // database mismatch is found before anything is sent.
        function pullAtLoad() {
            pullsInFlight++;
            loadPull = pullFromServer().finally(() => { pullsInFlight--; });
            return loadPull;
        }

        async function pullFromServer() {
            const target = settings();
            if (!target) return;
            try {
                const cursor = store.cacheCursor();
                trace(`pull since ${cursor}`);
                const result = await callRpc(target, 'pull', { since: cursor });
                if (!isPlainObject(result) || !isPlainObject(result.items) || !Number.isInteger(result.cursor)) {
                    throw new SyncError('The server answered with an unexpected pull result', false);
                }
                const database = result.database?.id;
                if (typeof database !== 'string' || !DATABASE_ID_PATTERN.test(database)) {
                    throw new SyncError('The server did not report a database id. Run the current supabase/schema.sql in the Supabase SQL editor', false);
                }
                if (store.cacheInUse() && store.cacheDatabase() !== database) {
                    gm.setValue(SYNC_PAUSED_KEY, DATABASE_MISMATCH_MESSAGE);
                    throw new SyncError(DATABASE_MISMATCH_MESSAGE, false);
                }
                if (result.cursor < cursor) {
                    throw new SyncError('The server was reset or restored: its change number is lower than this browser\'s', false);
                }
                store.applyServerRows(result.items, result.cursor, database);
                databaseBytes = Number.isFinite(result.db_bytes) ? result.db_bytes : 0;
                const pauseEnded = Boolean(gm.getValue(SYNC_PAUSED_KEY, ''));
                gm.deleteValue(SYNC_PAUSED_KEY);
                if (String(gm.getValue(SYNC_LAST_ERROR_KEY, '')).startsWith('Pull failed')) gm.deleteValue(SYNC_LAST_ERROR_KEY);
                changed();
                if (pauseEnded) {
                    trace('pause ended');
                    sendOwnOutbox();
                    askOpenTabsToSend('pause ended');
                }
            } catch (error) {
                trace(`pull failed: ${describeSyncError(error)}`);
                recordSyncError(`Pull failed: ${describeSyncError(error)}`);
            }
        }

        async function sendOwnOutbox() {
            if (pullsInFlight > 0) await loadPull;
            if (sendInFlight) {
                if (!sendAgain) trace('send own queue: a send is in flight, will send again after it');
                sendAgain = true;
                return;
            }
            const target = settings();
            if (!target || !store.isReady()) return;
            if (gm.getValue(SYNC_PAUSED_KEY, '')) {
                trace('send own queue: skipped, sync is paused');
                return;
            }
            store.flush();
            const entries = store.ownEntries();
            if (entries.length === 0) return;
            const marks = entries.filter(([, entry]) => entry.m !== undefined).length;
            trace(`send own queue: ${plural(entries.length, 'entry')} (${entries.length - marks} encounters, ${plural(marks, 'mark')})`);
            sendInFlight = true;
            firstUnsentAt = 0;
            const confirmedEntries = [];
            let succeeded = false;
            try {
                await pushEntries(target, entries, confirmed => {
                    store.removeConfirmed(confirmed);
                    confirmedEntries.push(...confirmed);
                });
                trace(`send ok: ${confirmedEntries.length} confirmed`);
                recordSendSuccess();
                succeeded = true;
            } catch (error) {
                recordSyncError(describeSyncError(error));
                const retry = error?.retry !== false && !sendTimerHandle;
                const delay = error?.status === 429 ? SEND_RETRY_TOO_MANY_MS : Math.round(randomBetween(SEND_RETRY_MIN_MS, SEND_RETRY_MAX_MS));
                if (retry) {
                    armSendTimer(delay);
                    gm.setValue(SYNC_RETRY_AT_KEY, Date.now() + delay);
                }
                trace(`send failed: ${describeSyncError(error)}; ${confirmedEntries.length} confirmed before the failure; ${retry ? `retry in ${Math.round(delay / 1000)} s` : error?.retry === false ? 'no retry for this error' : 'a send timer is already armed'}`);
            } finally {
                sendInFlight = false;
            }
            changed();
            mergeIntoCache(confirmedEntries);
            if (sendAgain) {
                sendAgain = false;
                if (succeeded) armSendTimer(0);
            }
        }

        // A closed tab's outbox is sent by whichever tab finds it, then deleted unless its owner wrote it again meanwhile.
        async function sendClosedOutbox(storeKey) {
            if (pullsInFlight > 0) await loadPull;
            const target = settings();
            if (!target || adoptingKeys.has(storeKey) || gm.getValue(SYNC_PAUSED_KEY, '')) return;
            const { entries, base, last } = store.readOutbox(storeKey);
            if (entries.length === 0) {
                store.deleteOutbox(storeKey);
                return;
            }
            trace(`send closed queue ${storeKey}: ${plural(entries.length, 'entry')}, base ${base}`);
            adoptingKeys.add(storeKey);
            const confirmedEntries = [];
            try {
                await pushEntries(target, entries, confirmed => confirmedEntries.push(...confirmed), base);
                trace(`send closed queue ${storeKey} ok: ${confirmedEntries.length} confirmed`);
                recordSendSuccess();
                store.deleteOutbox(storeKey, last);
            } catch (error) {
                trace(`send closed queue ${storeKey} failed: ${describeSyncError(error)}`);
                recordSyncError(describeSyncError(error));
            } finally {
                adoptingKeys.delete(storeKey);
            }
            changed();
            mergeIntoCache(confirmedEntries);
        }

        // Outboxes of tabs that are no longer open; a recent write may only mean the tab list lags.
        function adoptClosedOutboxes(skipAgeGuard) {
            if (!settings()) return;
            gm.getTabs(tabs => {
                const openIds = new Set(Object.values(tabs || {}).map(tab => tab?.seenOutboxId).filter(Boolean));
                const now = Date.now();
                const others = store.otherOutboxes();
                const closed = others.filter(outbox => !openIds.has(outbox.id));
                const ready = closed.filter(outbox => skipAgeGuard || now - outbox.last > ORPHAN_MIN_AGE_MS);
                if (others.length > 0) {
                    trace(`other queues: ${others.map(outbox => `${outbox.key} ${openIds.has(outbox.id) ? 'open' : 'closed'} ${Math.round((now - outbox.last) / 1000)} s`).join(', ')}; adopting ${ready.length}`);
                }
                ready.forEach(outbox => sendClosedOutbox(outbox.key));
            });
        }

        function runOrphanCheck() {
            adoptClosedOutboxes(false);
            setTimeout(runOrphanCheck, ORPHAN_CHECK_MS);
        }

        // Sends this tab's outbox and the closed tabs' at once, and asks every other open tab to send its own.
        function sendAll() {
            trace('send all pressed');
            store.flush();
            sendOwnOutbox();
            adoptClosedOutboxes(true);
            askOpenTabsToSend('send all');
        }

        // The browser is online again: send at once; a failure here arms a new retry.
        function sendWhenOnline() {
            trace('browser online');
            if (sendTimerHandle) clearTimeout(sendTimerHandle);
            sendTimerHandle = null;
            sendOwnOutbox();
        }

        function clockText(ms) {
            const time = new Date(ms);
            return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`;
        }

        // ", retry in m:ss" while a retry of a failed send is due; empty otherwise.
        function retryText() {
            const left = gm.getValue(SYNC_RETRY_AT_KEY, 0) - Date.now();
            if (!(left > 0)) return '';
            const seconds = Math.ceil(left / 1000);
            return `, retry in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
        }

        function statusLine() {
            const count = store.countUnsent();
            const own = store.countOwnUnsent();
            const notSent = `Sync: ${own} not sent${count > own ? ` (+${count - own} in other tabs)` : ''}`;
            const error = gm.getValue(SYNC_LAST_ERROR_KEY, '');
            if (error) return { text: `${count > 0 ? `${notSent} - ${error}` : `Sync: ${error}`}${retryText()}`, className: 'pending' };
            if (count > 0) return { text: notSent, className: 'sync-warn' };
            const lastOk = gm.getValue(SYNC_LAST_OK_KEY, 0);
            if (!lastOk) return { text: 'Sync: up to date', className: 'sync-ok' };
            return { text: `Sync: all sent ${clockText(lastOk)}`, className: 'sync-ok' };
        }

        function summaryText(target) {
            if (!target) return { text: 'Sync - not set up', className: '' };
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
                const response = await supabaseRequest({ url, key }, '/auth/v1/token?grant_type=password', { email, password: form.password });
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
                pullAtLoad();
                scheduleSendAfterChange();
                adoptClosedOutboxes(false);
                askOpenTabsToSend('sign-in');
                trace(`signed in to ${url}`);
                return { ok: true, message: 'Signed in.' };
            } catch (error) {
                trace(`sign-in failed: ${describeSyncError(error)}`);
                return { ok: false, message: `Sign-in failed: ${describeSyncError(error)}` };
            }
        }

        // After Reset local data: forget errors, the pause, the retry time and any pending send.
        function resetState() {
            [SYNC_LAST_ERROR_KEY, SYNC_PAUSED_KEY, SYNC_RETRY_AT_KEY, SYNC_LAST_OK_KEY].forEach(key => gm.deleteValue(key));
            if (sendTimerHandle) clearTimeout(sendTimerHandle);
            sendTimerHandle = null;
            firstUnsentAt = 0;
            lastSyncWarning = '';
            trace('sync state reset');
        }

        function signOut() {
            trace('signed out');
            gm.deleteValue(SYNC_SESSION_KEY);
            gm.deleteValue(SYNC_LAST_ERROR_KEY);
            gm.deleteValue(SYNC_PAUSED_KEY);
            gm.deleteValue(SYNC_RETRY_AT_KEY);
            if (sendTimerHandle) clearTimeout(sendTimerHandle);
            sendTimerHandle = null;
        }

        store.on('ready', () => {
            scheduleSendAfterChange();
            runOrphanCheck();
        });
        store.on('ownChange', scheduleSendAfterChange);
        gm.addValueChangeListener(SEND_REQUEST_KEY, (key, oldValue, newValue, remote) => {
            if (!remote) return;
            trace('send request received');
            sendOwnOutbox();
        });

        return {
            isSetUp: () => Boolean(settings()),
            pullAtLoad,
            sendOwn: sendOwnOutbox,
            sendAll,
            sendWhenOnline,
            signIn,
            signOut,
            resetState,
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
                    databaseBytes
                };
            },
            onChange: listener => changeListeners.push(listener)
        };
    }

    cleanupLegacyLocalStorage();
    // Tampermonkey functions, passed to the store and the sync client so neither depends on this page.
    const gm = {
        getValue: (key, fallback) => GM_getValue(key, fallback),
        setValue: (key, value) => GM_setValue(key, value),
        deleteValue: key => GM_deleteValue(key),
        listValues: () => GM_listValues(),
        addValueChangeListener: (key, listener) => GM_addValueChangeListener(key, listener),
        getTab: callback => GM_getTab(callback),
        saveTab: tab => GM_saveTab(tab),
        getTabs: callback => GM_getTabs(callback),
        xmlhttpRequest: details => GM_xmlhttpRequest(details),
        setClipboard: text => GM_setClipboard(text, 'text')
    };
    const trace = createTrace(gm);
    const store = createStore(gm, trace);
    const sync = createSync(store, gm, trace);
    store.on('ready', () => trace.setTab(store.tabId()));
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
    store.start();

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

    // Records an encounter once per visit; a new encounter also refreshes the item's seen time.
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

    // Chrome delivers requests started when the tab becomes hidden or just before it unloads, but not from pagehide.
    // The prompt appears only while sync is set up and something is unsent; the script's own reload never asks.
    function sendBeforeLeaving(event) {
        if (!sync.isSetUp() || !store.hasUnsent()) {
            trace('leaving: nothing unsent in this tab');
            return;
        }
        trace(`leaving with unsent entries${leavingByScript ? ' (script reload, no prompt)' : ', prompting'}`);
        sync.sendOwn();
        if (leavingByScript) return;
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
        if (store.size() === 0) return '';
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

    function importBackup(text, mode) {
        const backup = parseBackup(text);
        if (!backup) return;
        const { items: incoming, fixed, invalid } = readBackupItems(backup);
        const action = mode === 'merge' ? 'merge' : 'restore';
        if (invalid.length > 0 && !window.confirm(`${invalid.length} entries in the file are invalid and cannot be fixed:\n\n${listInvalidEntries(invalid, 'the backup file')}\n\nSkip them and continue the ${action}?`)) {
            return;
        }
        const current = store.allItems();
        const currentCount = Object.keys(current).length;
        const incomingKeys = Object.keys(incoming);
        const matching = incomingKeys.filter(key => Object.hasOwn(current, key)).length;
        const candidate = mode === 'merge' ? store.ownItemsWithPending() : {};
        incomingKeys.forEach(key => mergeEntry(candidate, key, incoming[key]));
        const preview = mode === 'merge'
            ? `Add ${incomingKeys.length - matching} new items. ${matching} incoming items already stored. ${currentCount - matching} existing items are not in the file and will be kept.`
            : `Replace all ${currentCount} stored items with the ${incomingKeys.length} items from the file. ${currentCount - matching} stored items are not in the file and will be lost.`;
        const notes = [preview];
        if (fixed.length > 0) notes.push(`${fixed.length} legacy IDs will be fixed${fixExample(fixed)}.`);
        if (!window.confirm(notes.join('\n\n'))) return;
        const saved = mode === 'merge' ? commitOwnItems(candidate, current) : replaceAllItems(candidate, current);
        if (saved) {
            const label = mode === 'merge' ? 'Merge' : 'Restore';
            window.alert(`${label} complete: ${Object.keys(store.allItems()).length} items stored. Reload to hide imported items on this page.`);
        }
        updatePanel();
    }

    // Writes this tab's outbox; on failure the store puts the previous outbox back, or the data is offered as a download.
    function commitOwnItems(items, current) {
        const result = store.commitOwnItems(items);
        if (result === 'ok') return true;
        if (result === 'not-ready') {
            window.alert('Failed: this tab is not ready yet. Stored data was not changed.');
        } else if (result === 'restored-previous') {
            window.alert('Failed: the data could not be saved. Previous data was put back.');
        } else if (window.confirm('Failed: the data could not be saved, and putting the previous data back also failed.\n\nOK = download the previous data as a backup file. Restore it later with "Restore data".')) {
            downloadItems(current);
        }
        return false;
    }

    // Keeps a snapshot, writes the file's items to this tab's outbox, then removes the cache and other outboxes.
    function replaceAllItems(items, current) {
        if (!store.keepSnapshot(current)) {
            window.alert('Failed: the new data could not be saved. Stored data was not changed.');
            return false;
        }
        if (!commitOwnItems(items, current)) return false;
        store.removeOtherStores();
        console.info(`[Cross-Market Seen Item Highlighter] Restore saved. Previous items kept in ${SNAPSHOT_KEY} until the next restore.`);
        return true;
    }

    function chooseBackupFile(mode) {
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
            importBackup(await file.text(), mode);
        });
        input.click();
    }

    // Other tabs would write their queues and known items again, so this works only in the one open tab.
    function resetLocalData() {
        if (!store.isReady()) {
            window.alert('This tab is not ready yet. Try again in a moment.');
            return;
        }
        gm.getTabs(tabs => {
            const others = Object.values(tabs || {}).filter(tab => tab?.seenOutboxId !== store.tabId()).length;
            if (others > 0) {
                window.alert(`Close all other tabs and windows of the sites first (${others} other ${others === 1 ? 'tab is' : 'tabs are'} open), then press Reset local data again.`);
                return;
            }
            store.flush();
            const unsent = store.countUnsent(true);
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
            if (setUp) sync.pullAtLoad();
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
            .sync-warn { color: #8a5a00; }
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
        const hideWarning = document.createElement('p');
        hideWarning.className = 'pending';
        const countdown = document.createElement('p');
        const syncStatus = document.createElement('p');
        syncStatus.hidden = true;
        const sendAllButton = createButton('Send all', 'send-all', () => sync.sendAll());
        sendAllButton.hidden = true;
        const toggle = createButton('Show hidden items', 'toggle-hidden', toggleHiddenItems);
        const backup = createButton('Back up data', 'backup', downloadBackup);
        const restore = createButton('Restore data', 'restore', () => chooseBackupFile('replace'));
        const merge = createButton('Merge data', 'merge', () => chooseBackupFile('merge'));
        const resetLocal = createButton('Reset local data', 'reset-local', resetLocalData);
        const move = createButton('Move panel right', 'move-panel', movePanel);
        const dataMenu = document.createElement('details');
        const dataSummary = document.createElement('summary');
        dataSummary.textContent = 'Locally';
        const dataActions = document.createElement('div');
        dataActions.className = 'data-actions';
        dataActions.append(backup, restore, merge, resetLocal);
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
        const syncActions = document.createElement('div');
        syncActions.className = 'data-actions';
        syncActions.append(signedIn, setupMenu);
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
        [total, hidden, pending, countdown, hideWarning, syncStatus, dbWarning, backupReminder, signedIn, setupMessage, storageView]
            .forEach(makeCopyable);
        panel.append(total, hidden, pending, countdown, hideWarning, dbWarning, backupReminder, backupNow, syncStatus, sendAllButton, toggle);
        const reloadToggle = isEbaySearch() ? createButton('Enable auto refresh', 'toggle-auto-refresh', toggleEbayAutoReload) : null;
        if (reloadToggle) panel.append(reloadToggle);
        panel.append(syncMenu, dataMenu, storageMenu, move);
        root.append(style, panel);
        document.body.append(host);
        panelElements = {
            host, total, hidden, pending, countdown, hideWarning, dbWarning, backupReminder, backupNow, syncStatus, sendAllButton, toggle, reloadToggle, move,
            syncSummary, signedIn, setupInputs, signInButton, signOutButton, setupMessage, storageMenu, storageView, storageCopy, verboseToggle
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

    // The cache, then this tab's outbox, open tabs, closed tabs; reads every stored key.
    function readStorageLines(callback) {
        gm.getTabs(tabs => {
            const openIds = new Set(Object.values(tabs || {}).map(tab => tab?.seenOutboxId).filter(Boolean));
            const now = Date.now();
            const rank = entry => (entry.id === null ? 0 : entry.own ? 1 : openIds.has(entry.id) ? 2 : 3);
            const lines = store.describe().sort((a, b) => rank(a) - rank(b) || a.key.localeCompare(b.key)).map(entry => {
                const marks = entry.marks > 0 ? `, ${countText(entry.marks, 'mark')}` : '';
                if (entry.id === null) return `${entry.key}: ${countText(entry.items, 'item')}${marks}, cursor ${entry.cursor}`;
                const role = entry.own ? 'this tab' : openIds.has(entry.id) ? 'open tab' : 'closed tab';
                return `${entry.key} (${role}): ${countText(entry.items, 'item')}${marks}, written ${ageText(now - entry.last)} ago`;
            });
            if (store.pendingCount() > 0) lines.push(`not yet written: ${store.pendingCount()}`);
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
        const url = URL.createObjectURL(new Blob([logText()], { type: 'text/plain' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `seen-items-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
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
        const hideMarks = store.hideMarkCount();
        panelElements.hideWarning.hidden = hideMarks <= HIDE_MARK_WARNING_COUNT;
        panelElements.hideWarning.textContent = 'Hide-forever list over 20,000 items';
        const syncState = sync.status();
        const status = syncState.line;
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
        panelElements.signInButton.hidden = Boolean(status);
        panelElements.signOutButton.hidden = !status;
        panelElements.toggle.textContent = showHidden ? 'Hide seen items' : 'Show hidden items';
        panelElements.toggle.setAttribute('aria-pressed', String(showHidden));
        if (panelElements.reloadToggle) {
            panelElements.reloadToggle.textContent = ebayAutoReload ? 'Disable auto refresh' : 'Enable auto refresh';
            panelElements.reloadToggle.setAttribute('aria-pressed', String(ebayAutoReload));
        }
        updateReloadCountdown();
        renderStorageView();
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
        store.flush();
        updatePanel();
    }

    function processZenMarketItemPage() {
        if (!isZenMarketItemPage()) return false;

        const pageText = `${document.title} ${document.body?.innerText || ''}`.toLowerCase();
        if (/just a moment|performing security verification|verify you are human/.test(pageText)) return true;

        const itemId = getItemId(location.href);
        if (!itemId) return true;

        if (!store.has(itemKey(itemId))) {
            console.info(`[Cross-Market Seen Item Highlighter] Marked ZenMarket item ${itemId} as seen.`);
        }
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
            if (seenAtPageLoad.has(key)) {
                paintSeenItem(card);
                recordEncounter(key);
                return;
            }
            if (seenThisVisit.has(key) || store.has(key)) {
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
                recordEncounter(key);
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
    window.addEventListener('beforeunload', sendBeforeLeaving);
    window.addEventListener('online', () => sync.sendWhenOnline());
    document.addEventListener('visibilitychange', () => {
        trace(`tab ${document.visibilityState}`);
        if (document.visibilityState === 'hidden') sync.sendOwn();
    });
    setInterval(runStateEngineSafely, 1500);
    sync.pullAtLoad();
    if (isSearchPage() && (!isEbaySearch() || ebayAutoReload)) scheduleAutoReload(randomBetween(RELOAD_MIN_MS, RELOAD_MAX_MS));
})();
