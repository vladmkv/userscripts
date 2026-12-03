# Seen-Item Sync: Design, Decisions and Operations

Companion: [PLAN_UserscriptsSync.md](PLAN_UserscriptsSync.md) (open tasks).
Date: 2026-12-02, script 7.48 (`Cross-Market-Seen-Item-Highlighter.user.js`).
This note describes the current system only. Earlier designs, superseded decisions, the Devlog and the
simulation history are in git (history of `kb/PLAN_UserscriptsManualSync.md`, removed 2026-12-01, and of
this file). Truth sources, in this order: the script, `supabase/schema.sql`, `tools/`, `tests/`. When this
note and the code disagree, the code wins; then fix this note.
Related: [NOTE_Userscripts.md](NOTE_Userscripts.md) (other highlighter behaviour),
[PLAN_UserscriptsIdentity.md](PLAN_UserscriptsIdentity.md) (market-qualified keys),
[NOTE_ItemCollector.md](NOTE_ItemCollector.md) (separate collector track).

## 1. Purpose and scope

- The user browses market search pages by hand (Buyee, ZenMarket, Neokyo, eBay) in many tabs, in several
  browsers on several PCs. The highlighter hides items already seen and items the user hid with the eye
  button.
- Sync makes the seen items and the hide marks the same in every browser, through one Supabase project
  (Free plan) that only this user signs in to.
- Local first: the script works without a server and offline; sync only adds what other browsers saw.
- Nothing is deleted automatically, locally or on the server (D57). Only Reset local data (this browser)
  and `supabase/drop-all.sql` (the whole server, by hand) delete items.
- Out of scope: the item collector, market-qualified keys (task 13), forgetting old items (needs task 35).
- Size (2026-12-01): 43,253 items on the server; about 100 new items per session, at most about 1,000 a
  day (user estimate 2026-11-17).

## 2. Glossary

| Term | Meaning |
| --- | --- |
| item | One listing on a market site. |
| item key | The stored id of an item: `<market>/<id>`; the market part is empty for now, so `/<id>`; eBay items are `/ebay_<number>`. Valid when it matches `^[a-z0-9]{0,20}/[a-zA-Z0-9_:-]{1,100}$` (D28, D32). |
| entry | What is stored per item key: `{ s, m, mt }`. `s` = first-seen time in whole minutes since 1970 (D6). `m` = mark: `hide`; locally `none` for a removed mark (the server stores null); other lowercase values are kept and ignored (D38). `mt` = click time of the mark in milliseconds, clock of the clicking browser. |
| merge rule | Used everywhere (view, round, backup, fold): the smaller `s` wins (first seen); of two marks the one with the larger `mt` wins (`mergeEntry`). |
| storage | Tampermonkey's per-script storage (`GM_getValue`, `GM_setValue`, `GM_deleteValue`, `GM_listValues`): shared by every tab of one browser on all four sites; a write replaces the whole value of one key; there is no compare-and-set. |
| tab object | Tampermonkey's per-tab value (`GM_getTab`, `GM_saveTab`); `GM_getTabs` lists the objects of all open tabs. Here: `{ seenTabId, focusedAt, scriptVersion }`. |
| batch key | Storage key `batch_<ms>_<random>`, value `{ items }`: the new items of one scan, one eye click, a Restore, a fold or the one-time migration. Written once, never changed (I2). |
| cache part | Storage key `cache_<cursor, 9 digits>_<random>`, value `{ cursor, database, items }`: rows received from the server. Only the leader writes cache parts. The 7.42 key `cache` is read as a cache part. Write-once because two tabs can lead at the same time for about a second (focus switch, tab-list lag C3; five tabs wrote parts within 1 s on 12-01 16:13:24-25, before 7.47); one rewritten key would lose the other tab's rows. Small parts also avoid rewriting the whole cache on every pull (C9). |
| view | What a tab knows: all cache parts and batch keys merged, plus rows it pulled into memory and the items of its current scan not yet written. Keys other tabs write later join the view at the tab's next scan (`store.refresh`). |
| leader | The focused script tab; when no script tab has focus, the open tab with the latest `focusedAt` (D68). Each tab decides for itself (`decideLeader`). Only the leader sends, writes cache parts and deletes keys. |
| round | The leader reads the batch keys, sends them, pulls, writes a cache part, then deletes exactly the batch keys it read (`runRound`). |
| fold | Write the merged content of several keys as one new key, then delete them. Batch fold: after a failed round, or more than 50 batch keys without a working server. Cache fold: more than 8 cache parts. |
| pull | The call `pull(since)`: every row changed after the cursor. Load pull: the pull every script page makes once at load. |
| cursor | The change number up to which the cache is complete: the largest cursor of the cache parts. |
| change number | A per-user counter on the server (`sync_user.last_change`), raised by one for every `push_seen` and `set_mark` call; every changed row stores the number of its change. |
| database id | A random uuid in the one-row table `sync_meta`, returned by `pull`, stored in every cache part. A cache from another database pauses sync (D64). |
| set up | Project URL, publishable key and a session are stored; otherwise nothing is requested. |
| pause | `sync_paused` is set (server clock off, or database mismatch): rounds only pull, ticks only fold. |
| status line | The `Sync: ...` line on search pages, computed from storage only (I6). |
| Send all | Panel button: writes this tab's unsaved items, then runs a round with a pull at once. |
| Reset local data | Locally-group button: deletes this browser's cache parts and batch keys, keeps the sign-in, pulls everything again. |
| verbose log | Per-tab trace in `debug_log_<tab id>` (newest 3,000 lines), off by default; Storage group. |
| metrics | Usage counters per tab and local day in `metrics_<YYYYMMDD>_<tab id>`; Metrics group. |
| 7.42 queue | Storage key `outbox_<id>` of versions up to 7.42; read and sent like a batch key. |
| stand-in | `tools/supabase-local/server.mjs`: the server on this PC (127.0.0.1:54321). Fake Supabase: the same code inside tests (`tests/supabase-fake.mjs`). |
| Dn, In, Cn, task n | Decision (section 13), invariant (section 8), Chrome check (section 12), task in the plan. |

## 3. Architecture overview

```
 scan (300 ms, 800 ms, every 1.5 s, every scroll)     eye click         Restore, migration
   | records only never-seen items (D66)                  |                     |
   v                                                      v                     v
 batch_<ms>_<random>  <-- written once by any tab ----------------------------------+
   |
   | leader: tick every 3 s while batch keys exist; also focus, Send all, online
   v
 round: push_seen (5,000 items per call), set_mark (one per click)  ----> Supabase sync_item
   |                                                                          |
   | pull(since cursor) <------------------------------------------------------+
   v
 cache_<cursor>_<random> (leader only), then delete exactly the batch keys read
   |
 every tab: view = cache parts + batch keys; a load pull of a non-leader stays in memory
```

Code map (one file, D51, D58):

| Part | Function | Holds |
| --- | --- | --- |
| Storage | `createStore(gm)` | batch keys, cache parts, view, folds, migration, tab object, Reset |
| Sync client | `createSync(store, gm)` | session, requests, leader rule, rounds, load pull, status texts, sign-in |
| Verbose log | `createTrace(gm)` | `debug_log_<tab id>` |
| Metrics | `createMetrics(gm)` | `metrics_<day>_<tab id>` |
| Update reminder | `createUpdateCheck(gm)` | `update_check`, `update_check_at` |
| Page code | `processStateEngine`, `processBuyeeItemRecommendations`, `processZenMarketItemPage`, `ensurePanel`, `updatePanel`, `importBackup`, `resetLocalData`, `promptBeforeLeaving` | scans, panel, backup, leave prompt |

Page types:

| Page | Panel, status line, Send all | Auto reload | Records seen items |
| --- | --- | --- | --- |
| Search pages (Buyee item and Mercari search, ZenMarket search, Neokyo Yahoo, Mercari and Yahoo Flea Market search, eBay `/sch/`) | yes | every 5-10 min (eBay only with its toggle) | cards scrolled fully above the screen, and every visible card while at the page bottom |
| Buyee item pages (auction, Mercari, PayPay) | no | no | recommendation cards below the item, by the same two rules |
| ZenMarket product and auction pages | no | no | the item itself |

Every script page takes part in the leader rule, ticks and makes a load pull; Send all and the status line
exist only on search pages.

## 4. Client storage keys (7.46)

| Key | Value | Written by | Read by | Deleted by |
| --- | --- | --- | --- | --- |
| `batch_<ms>_<random>` | `{ items: { <item key>: { s } or { s, m, mt } } }` | any tab: a scan with new items, an eye click, Send all (unsaved items); Restore; the leader's fold; the migration | every tab (view, unsent count); the leader (round) | the leader after the round that sent it, or by a fold; Reset local data |
| `cache_<cursor>_<random>` | `{ cursor, database, items: { <item key>: entry } }` | the leader after a pull with rows or a higher cursor; the cache fold | every tab | the leader's cache fold; Reset local data |
| `cache` (7.42) | as a cache part | 7.42 tabs | as a cache part | cache fold; Reset local data |
| `outbox_<id>` (7.42) | `{ last, base, items }` | 7.42 tabs | as a batch key | the leader after a round; never while an open tab has no `scriptVersion`; Reset local data |
| `seen_items_previous` (7.42 Restore snapshot) | registry copy | 7.42 | nobody | Reset local data |
| `buyee_item_registry` (pre-sync registry `{ <id>: "hide" }`) | object | versions before 7.34 | the one-time migration | never (kept for a downgrade) |
| `seen_storage_migrated_at` | ms | the migration | the migration | never |
| `buyee_item_registry_migrated_origins` | origins whose page localStorage was imported | old versions | Buyee cleanup; Backup (`migratedOrigins`) | never |
| `buyee_item_registry_legacy_cleanup_origins` | origins cleaned | a Buyee tab after removing the old page localStorage copy | the same cleanup | never |
| `sync_url`, `sync_publishable_key`, `sync_email` | text | Sign in | sync client, setup form | never (Sign out keeps them) |
| `sync_session` | `{ access_token, refresh_token, expires_at }` (seconds) | Sign in; any tab that refreshes | sync client | Sign out |
| `sync_last_ok_at` | ms of the last successful round that sent entries | the leader | status line, Sync title | Reset local data |
| `sync_last_round_at` | ms of the last successful round | the leader | Checked line, backup reminder | Reset local data |
| `sync_last_error` | text | the leader, failed round | status line, Sync title, leave prompt, backup reminder | next successful round, Sign in, Sign out, Reset local data |
| `sync_retry_at` | ms | the leader, failed round that retries | tick, countdown text | successful round, a failure without retry, Sign out, Reset local data |
| `sync_paused` | reason text | the leader, failed round with a pause | rounds, tick | successful round, Sign in, Sign out, Reset local data |
| `sync_last_received` | `{ at, count }` | the leader, when a round pulled rows it did not send | Received line | Reset local data |
| `last_backup_download_at` | ms | Back up data, Back up now | backup reminder | never |
| `update_check_at` | ms | any tab, before it checks | update check | never |
| `update_check` | `{ at, latest, minVersion }` | the tab whose check succeeded | Update line, too-old rule | never |
| `seen_item_panel_side`, `seen_item_ebay_auto_reload`, `seen_item_start_at_top` | `left`/`right`, bool, bool (default on) | panel buttons | page code | never |
| `debug_verbose` | bool | Verbose log toggle | `createTrace` | never |
| `debug_log_<tab id>` | `[[ms, text], ...]`, newest 3,000 | that tab | Download log, Copy log | Clear log |
| `metrics_<YYYYMMDD>_<tab id>` | counters | that tab: at most once a minute (checked every 15 s), at once when hidden or left | Metrics group, Download | any tab at load, when older than 30 days |
| tab object (not a key) | `{ seenTabId, focusedAt, scriptVersion }` | each tab, its own (at start and on focus) | leader rule, version check, Reset local data (tab count) | Tampermonkey, when the tab closes |

Not in GM storage: Buyee pages once kept a page-localStorage copy `buyee_item_registry`; the cleanup
removes it once per migrated origin (`cleanupLegacyLocalStorage`).

## 5. Sync client behaviour

### 5.1 Recording

- A scan records an item only if no key of the view holds it (D66): items known at page load, or written
  by another tab since, are not recorded again. Each scan first reads keys it has not read yet
  (`store.refresh`; keys never change, so each key is read once).
- A scan's new items go to one new batch key at its end (`flush`); an eye click goes to its own batch key
  with `{ s, m, mt }`. A click time is above every earlier click on that item in this tab, so a later
  click always wins locally (`recordMark`).
- A failed batch write keeps the items in memory for the next scan and shows the red line
  `Storage write failed - back up and free space`; there is no read-back after `GM_setValue` (D68).
- Pages start at the top (`history.scrollRestoration = 'manual'` at script start, toggle `Start pages at
  top`, default on), so nothing the browser scrolled past by itself is recorded (D68).
- Cards follow the card rules in section 5.1.1.

#### 5.1.1 Card rules (D13, made explicit 2026-12-02)

C0: no card vanishes or changes size during a visit, except by the user's own eye click. Reason: a card
that vanishes on or above the screen moves the cards below it up, so unread cards can leave the top and
count as scrolled past; a shorter page can reach the bottom and the bottom sweep records every visible
card. Exception: K4 (known risk, task 50). A change to any rule below needs the user's approval and a
changed test.

Search pages (`processStateEngine`):

| # | Card's item | Shown as | With Show hidden items on | Test |
|---|---|---|---|---|
| K1 | known at page load (`seenAtPageLoad`) | hidden | red dashed; brown if eye-marked | `items are kept however long ago they were seen, marked or not`; `show hidden items shows marked cards in brown and the eye unmarks them` |
| K2 | scrolled past on this page (`seenThisVisit`) | red dashed, visible until reload, then K1 | red dashed | `eBay search marks scrolled items, frames them, and hides them after reload` |
| K3 | eye-clicked on this page (`markedThisVisit`) | hidden at once (user action, allowed by C0) | brown | `clicking the eye hides the card at once and stores a hide mark` |
| K4 | pulled from the server by this tab after load, not met on this page (`serverItems`) | hidden from the next scan (exception to C0) | red dashed | `pull at load: the leader writes the server items as a cache part ... and hides the card without a reload`; `leader: a tab that is not the leader keeps the rows of its load pull in memory only` |
| K5 | written to storage by other tabs after load | unchanged until reload, then K1 | unchanged | `late shared-storage updates do not hide or frame cards in this visit` |
| K6 | unknown, not scrolled past | plain; counted by the tab-title alarm | plain | `unseen items cycle a two-color alarm emoji in the tab title until all are seen` |

Item pages, recommendation cards (`processBuyeeItemRecommendations`):

| # | Card's item | Shown as | Test |
|---|---|---|---|
| R1 | known, including items other tabs wrote after load | red dashed, never hidden | `Buyee detail recommendations frame IDs saved by another tab after page load without writing in that visit` |

Example (2026-12-02): a Buyee search loaded at 10:50:42; another tab recorded one of its items at
10:51:46; the card stayed plain (K5) until the next auto reload hid it (K1).

### 5.2 Leader rule and triggers

Each tab decides by itself whether it leads (`decideLeader`): it leads if
`document.visibilityState === 'visible' && document.hasFocus()`; otherwise the open tab with the latest
`focusedAt` in `GM_getTabs` leads (tie: the smaller tab id). Two leaders can exist for a moment (a tab
switch while a round waits for the server); this is harmless by I8 (D67, D68).

| Trigger | Tabs | Action (function) |
| --- | --- | --- |
| Script start | every tab | scroll restoration; delete metrics keys older than 30 days; one-time migration; read every key; update check if due; save the tab object (`focusedAt` if focused); then the load pull (`store.start`, `pullAtLoad`) |
| Load pull | every page, when set up | leader: round `page load`, pull only, writes a cache part; other tabs: pull into memory, errors only to the log (`pullIntoMemory`) |
| Tick, every 3 s (`SYNC_TICK_MS`) | every tab | leader with sendable batch keys: round `tick`, unless the retry time has not come or the keys are stalled (below); not set up, paused or too old: fold when more than 50 keys (`syncTick`) |
| Window focus | the focused tab | save `focusedAt`, become leader, round `focus` with a pull (`focused`) |
| `online` event | the leader | round `online` (sends if batch keys exist) |
| Send all | the pressing tab | write unsaved items, round `send all` with a pull; ignores the retry time (`sendAll`) |
| Sign in | that tab | store settings, clear error and pause, round `sign-in`, pull only: a mismatch pauses before anything is sent |
| Reset local data | the only open tab | round `reset`, pull only |
| Auto reload (search pages) | that tab | write unsaved items; postpone 1 min while items are unsaved or after a scroll in the last 30 s (`tryAutoReload`) |
| `beforeunload` | every tab | prompt only in the leader, only while sync is set up, the last round failed and batch keys exist; never for the script's own reload (`promptBeforeLeaving`, D69) |

A tab runs one round at a time. A round asked for by focus, Send all, online, sign-in or reset while one
is in flight runs right after it if the tab still leads, and is dropped otherwise (the leader's own rounds send
the keys; 7.47, found by the real-client simulation, task 39); ticks just wait.

Every pull is a delta, never a full download: the client sends the cache cursor (`pullChanges`,
`pull since <cursor>` in the log) and the server returns only rows with `changed > since`, plus the cursor,
the database id and the size. An empty pull is a header of about 180 bytes down and 13 bytes up (measured
2026-12-02: 765 load pulls, 138.3 KB down, 9.7 KB up). A full pull (about 1.5 MB for 43,000 items) happens
only with an empty cache: first sign-in or Reset local data. What remains per pull is the round trip
(about 1 s on average, in the background, nothing on the page waits for it). Load pulls are most of all
requests (71 %) and mostly empty (92 % of pulls), because 29 tabs auto-reload every 5-10 min; kept as is
(D70).

### 5.3 Round (`runRound`)

1. Stop if not set up, or if this version is too old for sync (5.5).
2. Keys = every batch key, except while paused (none), and except `outbox_*` while an open tab has no
   `scriptVersion` (it may still rewrite its queue).
3. Merge them; send `push_seen` with `{ <item key>: s }` in chunks of 5,000, then one `set_mark` per entry
   with a mark (`new_mark` null for `none`, `click_time` = `mt`).
4. `pull(since cursor)`; check the answer shape, the database id, and that the cursor did not go back.
5. Write the rows as a new cache part (when there are rows or the cursor rose); delete exactly the keys of
   step 2; cache fold above 8 parts (a failed cache fold keeps every part).
6. Record success: `sync_last_ok_at` (only if entries were sent), `sync_last_round_at`; delete
   `sync_last_error`, `sync_retry_at`, `sync_paused`; `sync_last_received` when rows came that this round
   did not send.

Failure in step 3 or 4: nothing is deleted; `sync_last_error` is set (prefix `Pull failed: ` for step 4);
the keys read are folded into one when more than one; then either a retry (below) or a stall: without a
retry the ticks wait until a new batch key appears; focus, Send all and reloads still run rounds.

| Error text (`SyncError`) | Cause | Retry | Pause |
| --- | --- | --- | --- |
| `Network error` | request failed | 10-20 s | no |
| `Request timed out` | no answer in 30 s | 10-20 s | no |
| `Server error (HTTP <n>): <message>` | status outside 200-299 | 5xx: 10-20 s; 429: 60 s; other: none | no |
| `Sign in again` | no stored refresh token | none | no |
| `Sign in again: the session could not be refreshed` | refresh answered 400 or 401 | none | no |
| `Session refresh failed (HTTP <n>)` | other refresh failure | 10-20 s | no |
| `Clock is off by <n> minutes. Sync paused` | server `Date` header more than 10 min away | none | yes, until a pull is within tolerance |
| `This browser's data belongs to another database. Use Reset local data in the Locally group` | a cache part holds anything from another database, or holds data without an id | none | yes, until Reset local data |
| `The server did not report a database id. Run the current supabase/schema.sql in the Supabase SQL editor` | pull without `database.id` | none | no |
| `The server was reset or restored: its change number is lower than this browser's` | pull cursor below the cache cursor | none | no |
| `The server answered with an unexpected pull result` | wrong answer shape | none | no |
| `Unexpected error: <message>` | a bug | 10-20 s | no |

Retry times are random so tabs and browsers do not retry together. The retry time is shared in
`sync_retry_at`, so every tab shows the countdown.

### 5.4 Session and requests

- All requests are `GM_xmlhttpRequest` POSTs with `apikey: <publishable key>` and, for RPCs,
  `Authorization: Bearer <access token>`; 30 s timeout (D30). Paths: `/auth/v1/token?grant_type=password`,
  `/auth/v1/token?grant_type=refresh_token`, `/rest/v1/rpc/<name>`.
- The session is reread from storage before each RPC; it is refreshed when it expires within 60 s, or once
  after a 401 (then the RPC is repeated once). Refresh tokens work once: if a refresh fails while another
  tab stored a newer, fresh session, that one is used (D31).
- Every RPC answer's `Date` header feeds the clock check (D17).
- Setup accepts `https://<project>.supabase.co`, or `http://127.0.0.1:<port>` / `http://localhost:<port>`
  for the stand-in. The password is sent once and not stored (D20). Sign out deletes the session, error,
  pause and retry time and keeps URL, key and email.
- The only other request is the update check (5.5).

### 5.5 Versions: update reminder, minimum version, mixed tabs (task 42)

- Update check (`createUpdateCheck`): at load and every 60 s, if `update_check_at` is at least 6 h old,
  any tab writes `update_check_at` and GETs the first 4 KB (`Range: bytes=0-4095`, 15 s timeout) of the
  update URL (`GM_info.scriptUpdateURL`, `script.updateURL`, `script.downloadURL`, else the built-in
  raw.githubusercontent.com URL). It stores `{ at, latest, minVersion }` from `@version` and the optional
  header line `// @sync-min-version x.y`. A failure goes only to the verbose log.
- Too old: when `minVersion` is above the running version, every round and load pull is skipped, the
  status line is red and the Sync title reads `Sync - paused` (`sync_paused` is not used, because a
  successful pull would clear it).
- Mixed tabs: every tab saves `scriptVersion` in its tab object; a tab that sees an open tab with another
  version, or none, shows `Reload all tabs: different script versions open`. While an open tab has no
  `scriptVersion` (7.45 or older), rounds, ticks and folds leave `outbox_*` keys alone. An empty tab object is
  skipped: Tampermonkey lists a tab before its script's first save (Chrome check C3, `undefined@undefined`
  in 18 of 64 lists), so restored tabs looked like older ones for a few seconds after a browser start
  (7.48).
- Known gap (user 2026-12-02): an empty tab object is not a guarantee that the tab's script has not
  started. If Tampermonkey drops a running tab's save, its object stays `{}`, and other tabs ignore it for
  good, both in this check and in the leader rule (which has skipped objects without `seenTabId` since
  7.43). Effects: if that tab runs another version, no red line; while it has focus, another tab may also
  lead (harmless, D68). No data is lost. Not detected today; the planned self-check is task 49. Our own
  code saving the object is covered by the test "each tab saves its script version".

## 6. Panel lines (search pages, `ensurePanel`, `updatePanel`)

Top of the panel, in order:

| Line or control | Shown | Exact text |
| --- | --- | --- |
| item count | always | `Stored items: <n>` |
| hidden count | always | `Hidden on this page: <n>` |
| unsaved | red, while this tab holds items not yet written | `Not yet saved: <n>` |
| storage write failure | red, while the last batch write failed | `Storage write failed - back up and free space` |
| reload countdown | always | `Next reload: mm:ss`; eBay with auto refresh off: `Auto refresh: off` |
| hide marks | red, above 20,000 hide marks (D29) | `Hide-forever list over 20,000 items` |
| database size | red, above 400 MB in this tab's last pull (D27) | `Database over 400 MB of 500 MB` |
| backup reminder | red, see rule below; with a `Back up now` button | `Last backup: never` or `Last backup: <n> day(s) ago` |
| version warning | red, mixed tabs | `Reload all tabs: different script versions open` |
| update | newer version published | `Update available: <latest> (this tab runs <own>) - Tampermonkey: Check for userscript updates` |
| status line | only when set up | see the next table |
| `Send all` | only when set up | button |
| toggles | always | `Show hidden items` / `Hide seen items`; eBay: `Enable auto refresh` / `Disable auto refresh`; `Start pages at top: on` / `off` |

Status line (`statusLine`), first matching row wins:

| State | Text | Colour |
| --- | --- | --- |
| `@sync-min-version` above the running version | `This script version is too old for sync: update to <min> or newer (Tampermonkey: Check for userscript updates)` | red |
| `sync_last_error` set | `Sync: <n> not sent - <error>`, or `Sync: <error>` when nothing is unsent; plus `, retry in m:ss` while a retry is due | red |
| batch keys exist (n = distinct items in them, 7.42 queues included) | `Sync: sending <n>` | grey |
| set up, never sent | `Sync: up to date` | green |
| otherwise | `Sync: all sent HH:MM` (time of `sync_last_ok_at`) | green |

Groups (collapsed `details`):

| Group | Title or content |
| --- | --- |
| Sync | title `Sync - not set up` / `Sync - paused` (too old, red) / `Sync - failed[, retry in m:ss]` (red) / `Sync - ready` (never sent) / `Sync - last HH:MM`; lines `Signed in as <email>`, `Received: <n> items at HH:MM` or `Received: nothing yet`, `Checked: HH:MM` or `Checked: never`; nested `Setup`: Project URL, Publishable key, Email, Password, `Sign in` or `Sign out`, a message line (`Signing in...`, `Signed in.`, `Sign-in failed: <reason>`, `Signed out.`) |
| Locally | `Back up data`, `Restore data`, `Reset local data` |
| Storage | read only, read while open: one line per cache part (items, marks, cursor), batch key and 7.42 queue (items, marks, age), `not yet written: <n>`, `this tab <id>: leader|not leader, <n> open tabs`; buttons `Copy`, `Verbose log: on|off`, `Download log`, `Copy log`, `Clear log` |
| Metrics | `Today` and `Last 7 days`, summed over tabs; `Copy`, `Download` |

Then `Move panel right` / `Move panel left`. A click on any text line copies it.

Backup reminder rule (`backupReminderText`): hidden when no item is stored, or while the server holds a
copy (set up, no `sync_last_error`, a successful round within 24 h); otherwise `never` without a download,
or the age in whole days once the last download is at least one day old (D19, task 40).

## 7. Server (`supabase/schema.sql`)

### 7.1 Tables

| Table | Columns | Notes |
| --- | --- | --- |
| `sync_user` | `user_id` uuid primary key (references `auth.users`, on delete cascade), `last_change` bigint | the change counter per user |
| `sync_item` | `user_id`, `key` (check: item key pattern), `seen_at` integer (minutes, first seen), `mark` text (`^[a-z]{1,20}$` or null), `mark_time` bigint (click ms, 0 = never clicked), `changed` bigint; primary key `(user_id, key)`; index `(user_id, changed)` | one row per item |
| `sync_meta` | `id` uuid (random), `created_at`, `schema_version` (1); one row (unique index on `true`) | the database id |
| `heartbeat` | `id` (always 1), `at` | keep-alive only |

### 7.2 Functions

| Function | Runs as | Rule |
| --- | --- | --- |
| `sync_next_change() returns bigint` | invoker | refuses an unsigned caller; creates the caller's `sync_user` row if needed and raises `last_change` by one; the row lock orders one user's writes, so a pull never skips a number that commits later |
| `push_seen(entries jsonb) returns bigint` | invoker | `entries` = `{ <key>: <minutes> }`; every value must be a number of 1-12 digits from 26297280 (2020-01-01) to now + 10 min, else an exception; inserts new rows; an existing row changes only when the new time is earlier (first seen wins); returns the change number used (a number is used even when nothing changes) |
| `set_mark(item_key text, new_mark text, click_time bigint) returns bigint` | invoker | `new_mark` null clears the mark; `click_time` in ms from 2020-01-01 to now + 10 min; returns null when the stored `mark_time` is at least `click_time` (a repeat or an older click); otherwise sets mark and `mark_time` (a new item is created with `seen_at` = now; a known item keeps its seen time) and returns the change number |
| `pull(since bigint) returns jsonb` | invoker | `{ cursor, items: { <key>: { s, m, mt } }, database: { id, created_at, schema_version }, db_bytes }` for the caller's rows with `changed > since`; one statement, so cursor and items come from the same snapshot |
| `keep_alive() returns timestamptz` | definer | upserts the heartbeat row; callable with the publishable key alone |

All functions use `set search_path = ''`. Execute rights: the four sync functions for `authenticated` only
(revoked from `public`, `anon`); `keep_alive` for `anon` and `authenticated`.

### 7.3 Security model

- The publishable key is public by design (it sits in every browser's storage). Alone it allows sign-in
  attempts and `keep_alive`.
- Users are Supabase Auth email/password users added in the dashboard; sign-ups are switched off in the
  dashboard (to confirm, task 46). One account per browser (D39).
- Row policies (D65): `sync_user` and `sync_item` grant `select, insert, update` to `authenticated` with
  the policy `user_id = auth.uid()`; no delete right (D57); `sync_meta` is readable by signed-in users;
  `heartbeat` is closed except through `keep_alive`. The sync functions run as the caller, so even a
  function bug cannot reach another user's rows. Cost: a signed-in user can also write their own rows
  directly through the table API (own data only, accepted).
- Secrets: URL, key, email and password are in no file of the repo. The tools read `SYNC_URL`, `SYNC_KEY`,
  `SYNC_EMAIL`, `SYNC_PASSWORD` (and `SYNC_TEST_EMAIL`, `SYNC_TEST_PASSWORD`, `SUPABASE_ACCESS_TOKEN`)
  from the environment or ask, and store and print nothing.
- Push guard (2026-12-03): the local pre-push hook `.git/hooks/pre-push` runs `tools/secret-check/scan.mjs
  --pre-push` and stops the push on a Supabase publishable or secret key (prefix plus 20 characters), an
  access token (`sbp_`), a JWT, or a personal string (project id, email, test-password piece) from the
  local list `.git/info/secret-strings`, plus any `SYNC_*` value set in that terminal. Added lines and
  commit messages count, removed lines do not. Hook and list live in `.git`, so a new clone needs both
  again (hook body: `exec node "$(git rev-parse --show-toplevel)/tools/secret-check/scan.mjs" --pre-push`).
  `--all` scanned every ref on 2026-12-03: clean.

### 7.4 Limits (Free plan as recorded; dates are when recorded)

| Limit | Value | Our size | Recorded |
| --- | --- | --- | --- |
| Database size | 500 MB, old row versions included | warning above 400 MB (D27); real size not yet measured | 2026-11-18 |
| Egress | 5 GB per month; no API request quota listed | full pull of 42,000 items = 1.46 MB (35 bytes per item); all manual tool runs about 4 MB | 2026-11-29 |
| Pause after inactivity | 1 week | keep-alive (D22), not set up yet | 2026-11-18 |
| Statement time for a signed-in request | about 8 s (anonymous about 3 s, unverified) | push of 5,000 items accepted within 5 s (contract test) | 2026-11-29 |
| Access token | about 1 h; refresh token single use | refresh in 5.4 | 2026-11-18 |
| Item id length | 100 characters (D28) | Yahoo 10-11, Mercari 12-22, eBay about 17 | 2026-11-18 |
| Tampermonkey storage | not a practical limit (Tampermonkey normally has unlimited extension storage, unverified) | about 1.6 MB of cache at 35,000 items (C9) | 2026-11-26 |

## 8. Invariants

Each has tests; names are test titles in `tests/userscripts.test.cjs` unless another file is named.

| # | Invariant | Tested by |
| --- | --- | --- |
| I1 | Item data is written only as new batch keys (by a scan, an eye click, Send all, Restore, the leader's fold, the one-time migration) and as cache parts by the leader. A tab that is not the leader writes no other item data. Exceptions without item data: user actions in that tab (settings, sign-in, Back up time, toggles, Reset local data), its own tab object, its own verbose log and metrics keys, `update_check_at` and `update_check`, the Buyee cleanup marker. Note: scans run in hidden tabs too; the code has no visibility check (task 37). | "leader: a tab that is not the leader keeps the rows of its load pull in memory only"; "restore works while other tabs are open and writes nothing but its new batch key"; "metrics: each tab writes only its own key ..." |
| I2 | A batch key is written once and never changed. | "write-once: scans, clicks and folds each write a new batch key and no batch key is written twice"; "newly seen items go to one new batch key per scan; other keys are left alone"; `tests/batch-model-sim.test.mjs` and `tests/real-client-sim.test.mjs` check it at every storage write |
| I3 | Only the leader sends, pulls into storage, writes cache parts and deletes keys. | "leader: the focused tab leads; another tab sends nothing, writes no cache part, and leads once it gets focus"; "leader: with no script tab focused, the open tab focused last leads; when it closes, the next one does"; "round: a round asked for while one is in flight runs right after it, but only while the tab still leads"; real-client-sim |
| I4 | Every known item is at all times in a batch key or a cache part (write first, delete after). Exception: the items of the current scan, and items whose batch write failed, are in that tab's memory only until the next scan. | "round: a batch key written while the round waits for the server is kept ..."; "round: a failure folds the keys it read into one new key ..."; "round: a fold whose write fails keeps every key it read"; "cache fold: above 8 parts the leader writes their union as one part first, then deletes them"; "cache fold: a fold whose write fails deletes no part ..."; batch-model-sim; real-client-sim |
| I5 | Any tab may read any key. | "store: works without a page; two tabs share items through storage"; "items written by another tab after load count as stored and are not marked again" |
| I6 | The status line comes from storage only and is the same in every tab. | "status line: from storage only and the same in every tab: ..." |
| I7 | A tab that runs a round without being the leader writes the line `warning: round (<reason>) in a tab that is not the leader` to its verbose log (a bug self-check, not shown to the user). | "I7: a round in a tab that is not the leader writes a warning line to that tab's verbose log" |
| I8 | Every server write is repeat-safe and order-independent: `push_seen` keeps the earlier seen time, `set_mark` the later click; a duplicate or late send changes nothing. | `tests/sql.test.mjs`: "push inserts, keeps the earlier (first seen) time ...", "set_mark: the later click wins ...", "a late click from another browser never undoes a newer one, whatever the arrival order"; `tests/real-project-contract.test.mjs`; batch-model-sim mutations `last-seen-time`, `no-click-time` |
| I9 | Only never-seen items and eye clicks are recorded (D66). | "items already known at page load are not recorded or sent again; new items and clicks still are"; real-client-sim |

## 9. Compatibility rules (task 42, user 2026-12-01)

Several workstations run the script; they share only the server API. Tabs of one browser share the
local storage, and a tab keeps the script version it loaded until it is reloaded. No change may break a
running client without the user's approval.

| Change type | Examples | What it needs |
| --- | --- | --- |
| Additive | a new RPC function; a new parameter with a default; a new field in a result; a new storage key that older versions ignore | its own tests; the release order below |
| Compatible behaviour change | same call shapes and result types, a rule older clients can live with (2026-12-01: `push_seen` keeps the earlier instead of the larger seen time) | a note in the plan; `tests/client-contract.test.mjs` stays green |
| Breaking | a removed or renamed function or parameter; a new parameter without a default (2026-12-01: `set_mark` got `click_time` without a default, so 7.42 clients get HTTP 404 for every mark and keep those marks unsent); a changed result type or field meaning; a local storage format older versions cannot read; a client that stops reading an older storage key | the next list |

A breaking change needs:
1. The user's approval, recorded as a D-entry with the reason.
2. A compatibility table: old client x new server, new client x old server, mixed tabs in one browser;
   each row says what happens to data and what the user sees.
3. A way to stop or warn old clients: the update reminder, or `// @sync-min-version x.y` in the
   published file.
4. `tests/client-contract.test.mjs` changes only with that D-entry: a client whose calls stop working is
   removed there, with the D-entry named in the commit.

Local storage: a new version keeps reading every older key format (pre-sync registry, 7.42 `cache` and
`outbox_*`, batch keys, cache parts); a format is dropped only with the user's approval. A new version
does not delete or rewrite keys an older open tab may still write.

Release order:
1. Additive server SQL first (SQL editor); the clients in `tests/client-contract.test.mjs` must pass
   against it.
2. Then push the client with a higher `@version`; Tampermonkey updates every workstation, and the update
   reminder shows the new version in older tabs.
3. Raise `@sync-min-version` only later, with the user's approval, when old clients must stop syncing.
4. Every released client version from 7.43 on adds its RPC call shapes to `tests/client-contract.test.mjs`
   (today: the 7.45 calls, which 7.46 still makes).

## 10. Operations

Run every command from the repository root. Behind a company proxy that re-signs HTTPS, Node needs
`node --use-system-ca ...` (otherwise UNABLE_TO_GET_ISSUER_CERT_LOCALLY). The real-project tools are run by
the user, with the secrets in environment variables of that terminal; never paste them into chat or files.

### 10.1 One-time setup of a project (also in the README, D23)

1. supabase.com: create a Free project in the nearest region (Data API on; row level security on).
2. Authentication, Users: Add user (email, password, auto confirm).
3. Authentication, Sign In / Providers: turn off "Allow new users to sign up".
4. SQL Editor: paste and run `supabase/schema.sql`.
5. Project Settings, API Keys: copy the project URL and the publishable key (`sb_publishable_...`).
6. Check: `node tools/real-project-check/check.mjs` (10.3).
7. Fill it from a backup if wanted (10.5), set up the keep-alive (10.8).
8. Each browser: panel, `Sync - not set up`, `Setup`: URL, key, email, password, `Sign in`.

### 10.2 Rebuild: drop-all plus schema

For a project whose data need not be kept (done 2026-12-01 on the real project). Before: Send all and a
Back up in every browser. In the SQL editor run `supabase/drop-all.sql` (drops the four tables and five
functions; users and keys stay), then `supabase/schema.sql`. Result: an empty database with a new
database id. Every browser then shows the database-mismatch pause until Reset local data (10.6); fill the
server first (10.5) so the browsers get their items back. `supabase/migrate-to-row-policies.sql` and
`tools/apply-database-changes/apply.mjs` only upgrade a project created before D65 (2026-11-29); a project
built from the current `schema.sql` needs neither.

### 10.3 Real-project check (`tools/real-project-check/check.mjs`)

12 PASS/FAIL lines, read only except the keep-alive write: the four tables are closed to a stranger,
`push_seen`, `set_mark` and `pull` need a sign-in, `keep_alive` works without one, a wrong password is
refused, sign-in works, `pull` answers with a cursor, items and a database id, the server clock is within
10 minutes. Uses `SYNC_URL`, `SYNC_KEY`, `SYNC_EMAIL`, `SYNC_PASSWORD`. Last run: 2026-12-01, 12 of 12.

### 10.4 Contract test (`tools/real-project-check/contract.mjs`)

Ten checks with dummy data at real scale (default 42,000 items, `--items N`): the account is empty, every
push of up to 5,000 items is accepted within 5 s, a full pull returns every item and the cursor and is
fast enough, resending changes no row, a mark is set and pulled, repeating a click answers null, clearing
a mark is pulled, an older click arriving late is refused, the database id stays the same. Needs a TEST
user (`SYNC_TEST_EMAIL`, `SYNC_TEST_PASSWORD`; it refuses a login equal to `SYNC_EMAIL` and an account with
data). Remove the dummy rows by deleting the test user in the dashboard (rows go by `on delete cascade`).
About 24 requests and 1.5 MB. Runs in `npm test` against the stand-in. Real run: 2026-11-29, 10 of 10
(schema before the 2026-12-01 rebuild).

### 10.5 Population from a backup (`tools/populate-database/populate.mjs <backup.json> [--go]`)

Without `--go` it signs in, reads the server and compares (read only). With `--go` it sends the items the
server lacks or holds with a later seen time, in chunks of 5,000, reads again and prints
`OK: the server has every valid item of the file.` or the differences. Marks are counted, not sent (re-click
them); invalid entries are skipped and counted; a rerun sends nothing. 2026-12-01: 43,253 items from the
2026-11-30 backup in 9 requests; 1 hide mark not sent.

### 10.6 Reset local data and the database-change rule (D63, D64)

Rule: to change the database of a browser, its local data goes first. Close every other tab and window of
the four sites (Reset refuses with `Close all other tabs and windows of the sites first (<n> other tabs are
open), then press Reset local data again.`, because a leader there would write its cache part back), then
Locally, Reset local data. It asks with the item count and the unsent count (and warns that the items are
gone for good when no server is set up); then it deletes every cache part, batch key, 7.42 queue and the
7.42 Restore snapshot, clears `sync_last_error`, `sync_paused`, `sync_retry_at`, `sync_last_ok_at`,
`sync_last_round_at`, `sync_last_received`, keeps URL, key, email and session, and pulls everything again.
Unsent items are lost; press Send all first when the server is reachable.

### 10.7 Backup and restore

- Back up data (also `Back up now`): downloads `seen-items-backup-<time>.json`, format
  `cross-market-seen-items-backup` version 2: `{ exportedAt, itemCount, migratedOrigins, items }`, the
  merged view (cache parts, batch keys, rows pulled into memory, unsaved items).
- Restore data = merge (D68): after a preview (`Add <n> new items. <m> incoming items already stored. <k>
  existing items are not in the file and will be kept.`), the file's items become one new batch key, which
  the leader sends. Works with other tabs open. Version 1 files (ids only) import with seen time = now.
  Files above 20 MB are refused. Replacing (dropping items not in the file) needs a server delete (task 35).

### 10.8 Keep-alive (D22): not yet set up (task 44)

A daily job outside the browser calls `keep_alive` with the publishable key only:
`POST https://<project>.supabase.co/rest/v1/rpc/keep_alive`, header `apikey: <publishable key>`, body `{}`.
Windows: a script outside the repo, e.g. `$env:USERPROFILE\supabase-keepalive.ps1`, with
`Invoke-RestMethod -Method Post -Uri '<url>/rest/v1/rpc/keep_alive' -Headers @{ apikey = '<key>' }
-ContentType 'application/json' -Body '{}'`, registered once with `Register-ScheduledTask` (daily trigger,
`New-ScheduledTaskSettingsSet -StartWhenAvailable`, so a missed start runs when the PC is on). Linux
alternative: a systemd user timer with `OnCalendar=daily`, `Persistent=true` and `curl -fsS -X POST`.
Check: `heartbeat.at` changes daily in the Table Editor. If the project pauses anyway, nothing is lost:
resume it in the dashboard; sync shows errors until then.

### 10.9 Metrics (task 41)

Metrics group, Download: `seen-items-metrics-<time>.json`, format `cross-market-highlighter-metrics`
version 1: `{ scriptVersion, exportedAt, browser, timezoneOffsetMinutes, fields, days: { <YYYY-MM-DD>:
{ total, tabs: { <tab id>: counters } } } }`; every field of `METRIC_FIELDS` is present, missing = 0;
counters with `Max` in the name keep the maximum. Counted: requests per kind (`pushSeen`, `setMark`,
`pullRound`, `pullLoad`, `refresh`, `signIn`) with characters up and down, time, slow (over 2 s) and
failed; pull rows and empty pulls; `sentEntries`, `echoRows` (own items pulled back), `unchangedEntries`
(the server had them), `receivedRows` (from other browsers), `nullMarks`; rounds by reason, failed rounds,
retries; unsent age (batch key write to deletion); new items, clicks, batch keys written, batch and cache
folds. Report: `node tools/metrics-report/report.mjs [--json] <download.json>...` merges files by browser
and day (the same tab in two downloads counts once, larger value per counter) and prints derived ratios.

### 10.10 Update reminder and version check

Publishing a new `@version` (push to GitHub `main`) updates every workstation through Tampermonkey; the
reminder (5.5) tells older tabs. To stop old clients from syncing, add `// @sync-min-version x.y` to the
published header (user approval, section 9). If the repository ever stops being public, both
Tampermonkey's update and the reminder need a public file URL elsewhere (task 43).

### 10.11 Local tools and tests

| Tool | Command | Use |
| --- | --- | --- |
| Tests | `npm install` once, then `npm test` (281 tests on 2026-12-01, about 20-25 s; filter output with `'^\S+ (tests|pass|fail|todo) \d+'`) | never calls Supabase |
| Stand-in | `npm run supabase-local` (127.0.0.1:54321, key `local-publishable-key`, `me@example.com` / `local-password`; data in `tools/supabase-local/data`, git-ignored; `/__mock/offline/on`, `/__mock/offline/off`, `/__mock/status`) | try sync in Chrome without a cloud project |
| Model simulation | `node tools/batch-model-sim/sim.mjs [--seeds 50] [--minutes 30] [--profile normal|stress] [--browsers 2] [--mutation name]`; mutations `delete-before-confirm`, `last-seen-time`, `no-click-time`, `single-cache-key` | the design B model (not the script): 0 violations in 40 seeded runs of 15 min with 2 and 3 browsers, outages and cut requests; each mutation caught (stress profile) |
| Real-client simulation | `node tests/real-client-sim.mjs [--seeds 5] [--minutes 10] [--first 1] [--mutation name]`; in `npm test` 5 seeds x 7 min (env `REAL_SIM_SEEDS`, `REAL_SIM_MINUTES`); mutations `delete-before-confirm`, `max-seen-merge`, `tick-without-leader`, `re-record-known`, `queued-round-anywhere` (source patches in memory) | the real script in two fake browsers with many tabs against the fake Supabase, the model's hard cases on a virtual clock; checks I1-I4, I7, I9 during the run and the model's final checks; limitations in the file header |
| Chrome checks | `node tools/chrome-checks/server.mjs` (127.0.0.1:8787, `results.jsonl`) plus `tools/chrome-checks/Sync-Chrome-Checks.user.js` 0.3 | measurements C1-C11 (section 12); remove the script after use |
| Secret check | `node tools/secret-check/scan.mjs --pre-push` (the hook), `--all`, or `--range <revisions>` | stops a push that adds a key, token, JWT or personal string (section 7.3) |

Test files: `tests/userscripts.test.cjs` (script in vm, fake storage, tabs, fake Supabase), `tests/sql.test.mjs`
(schema in PGlite, D40), `tests/client-contract.test.mjs`, `tests/real-project-check.test.mjs`,
`tests/real-project-contract.test.mjs`, `tests/populate-database.test.mjs`,
`tests/apply-database-changes.test.mjs`, `tests/metrics-report.test.mjs`, `tests/batch-model-sim.test.mjs`,
`tests/real-client-sim.test.mjs`, `tests/supabase-local.test.mjs`, `tests/database-pool.test.mjs`,
`tests/secret-check.test.mjs`.

## 11. Known problem and reading list

The setting is a classic one: crash-prone processes (tabs) share a storage that offers only atomic read
and write of one key, no compare-and-set, and delayed delivery between them. Read/write registers have
consensus number 1 (Herlihy 1991), so no algorithm can guarantee exactly one leader; with message delays
and crashes this is the FLP impossibility (1985). The standard answer, which this design follows, is to
make a second leader harmless instead of impossible:

| Part of the design | Known pattern |
| --- | --- |
| Batch keys sent and deleted after the server confirms | transactional outbox, at-least-once delivery, idempotent consumer |
| Seen items, first-seen time, later click wins | CRDTs: grow-only set, min register, last-writer-wins register |
| Write-once keys merged and compacted (batch keys, cache parts) | log-structured storage with immutable segments and compaction (LSM tree) |
| Leader by focus, duplicates tolerated | leader election without fencing; the `broadcast-channel` npm library documents that two leaders can exist for a moment without Web Locks |

Comparison with Google Docs (general knowledge, not checked against sources): every tab is its own client;
a central server orders all edits (operational transformation); edits are sent within milliseconds; a tab
with unsent edits shows a leave prompt; offline storage is per site, so Web Locks and BroadcastChannel are
available. Differences here: 4 sites (no shared same-origin primitives), items batched for seconds, and
unsent items wait in shared storage for the next leader instead of a prompt per tab.

Reading list:

| Source | Why |
| --- | --- |
| Kleppmann et al., Local-first software: https://www.inkandswitch.com/essay/local-first | local data first, server as a peer |
| Kleppmann, How to do distributed locking: https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html | why leases and leaders need fencing, and why we tolerate two leaders instead |
| microservices.io, Transactional outbox: https://microservices.io/patterns/data/transactional-outbox.html | batch keys |
| microservices.io, Idempotent consumer: https://microservices.io/patterns/communication-style/idempotent-consumer.html | `push_seen`, `set_mark` (I8) |
| https://crdt.tech/ | merge rules |
| Designing Data-Intensive Applications, http://dataintensive.net/ (chapters 3, 5, 8-9) | storage engines, replication, faults, consistency and consensus |
| Herlihy 1991, Wait-free synchronization: https://cs.brown.edu/people/mph/Herlihy91/p124-herlihy.pdf | consensus number 1 of read/write registers |
| Fischer, Lynch, Paterson 1985: https://groups.csail.mit.edu/tds/papers/Lynch/jacm85.pdf | FLP impossibility |
| MDN Web Locks API: https://developer.mozilla.org/en-US/docs/Web/API/Web_Locks_API | the per-site lock we cannot use across 4 sites |

## 12. Measured platform facts

Chrome checks (one PC, Chrome with Tampermonkey, the 4 sites; `tools/chrome-checks/`):

| # | Date | Result | Consequence |
| --- | --- | --- | --- |
| C1 | 11-26 | a write reaches other tabs' change listeners in 2-11 ms median, at most about 75 ms, hidden tabs too | cross-tab storage is effectively immediate |
| C2 | 11-26 | new keys appear in other tabs' `GM_listValues` after about 0.9 s hidden, 25-43 s minimized | the delay is the hidden-tab timer, not storage |
| C3 | 11-26 | `GM_getTabs` updates within about 1 s; after a browser restart all tab ids are new | tab ids are short-lived; leader rule may lag 1 s |
| C4 | 11-26 | the leave prompt appears on tab close, window close, reload and navigation | a prompt cannot tell a browser close from a tab close (D49) |
| C5 | 11-26 | requests from `pagehide`: none arrived; from `beforeunload` and on becoming hidden: arrived; storage written in `pagehide`: kept | nothing is sent at close; storage written at change time is safe |
| C6 | 11-26 | minimized: a 3 s timer fired every 25-60 s, a 60 s timer after 47-73 s | ticks of a hidden leader run about once a minute |
| C7 | 11-26 | `Date` header readable (whole seconds); a null body parses to null; a 30 s `timeout` fires after 30.2 s | clock check and timeout work |
| C8 | 11-26 | no page came from the back/forward cache (22 `pageshow`, none persisted) | not a practical case |
| C9 | 11-26 | 7,000 items (327 KB): write 11-22 ms, read 17-20 ms; 35,000 items (1.6 MB): write 59-71 ms, read 68-83 ms | why cache parts are write-once and small |
| C10 | 11-27 | own keys (one writer each): 0 of 3,264 writes lost; a shared key with read-modify-write every 20-80 ms: 3.6 % lost; cache-like merges of a 1 MB key on a common signal: 67 % lost | never read-modify-write a key with several writers |
| C11 | 11-28 | 12 min hidden: no tab frozen or discarded; change listeners fire within at most 171 ms; hidden tabs answer requests (median 620-660 ms); after 5 min hidden, 3 of 4 tabs ran a 10 s timer once a minute; a tab-object change reaches others within about 1 s | not covered: minimized browser, PC asleep, longer than 12 min |
| Requests | 11-26 | median transit through Tampermonkey to localhost about 130 ms | |

Tampermonkey documentation (read 2026-11-24 and 2026-11-29):
- Storage is per script, shared by every tab on every matched site, survives a browser restart;
  `GM_listValues` lists all keys; no compare-and-set.
- `GM_addValueChangeListener(key, cb)` needs the key name in advance (batch keys have new names, so live
  updates would need a fixed signal key; task 32).
- The tab object is documented only as "persistent as long as this tab is open".
- Message passing (`window.postMessage(data, 'tampermonkey:*')`, 5.6+) is best effort.
- Ruled out: `navigator.locks`, IndexedDB and local SQLite are per site (4 copies); a shared hidden iframe
  is split per top-level site by Chrome's storage partitioning.

## 13. Decisions in force

Superseded decisions were removed on 2026-12-01; see git history of kb/PLAN_UserscriptsManualSync.md.
Dates are 2026, month-day; numbers are the original ones.

| # | Date | Decision | Reason |
| --- | --- | --- | --- |
| D1 | 11-17 | Scope: the highlighter's seen items and hide marks for manual browsing, separate from the item collector. | Ship sync without waiting for the collector. |
| D4 | 11-18 | No separate migration step: at first load the pre-sync registry is copied once into a batch key with seen time = now (`migrateLegacyRegistry`, marker `seen_storage_migrated_at`); any invalid stored time, including the legacy value `"hide"`, counts as now (`normalizeEntry`). | One rule covers legacy and corrupt values. |
| D6 | 11-18 | Seen times are whole minutes since the Unix epoch (8 digits); click times are milliseconds. | Exact in JSON, JavaScript and Postgres. |
| D13 | 11-18 | A page's cards do not change for items other tabs or browsers add after it loaded; they apply at the next load. Rows this tab pulls itself hide their cards from the next scan. | No repaint; live updates are task 32. Card rules with their tests: section 5.1.1. |
| D17 | 11-18 | Clock tolerance 10 minutes: a server `Date` header further away pauses sending until a pull is within tolerance; the server refuses times more than 10 minutes ahead. | Times are compared across PCs. |
| D19 | 11-18, 12-01 | Backup reminder: red line and Back up now once the last download is a day old (`never` when items exist); hidden while the server holds a copy (task 40). | User wants a reminder, no popup; no nagging while sync works. |
| D20 | 11-18 | Sign-in: the password is used once; only the session is stored; ask again when it cannot be refreshed. | The password is never stored. |
| D21 | 11-18 | The script calls only the RPC functions `push_seen`, `set_mark`, `pull` (plus sign-in and refresh); no delete call exists. Table access: D65. | A buggy client cannot delete. |
| D22 | 11-18 | Keep-alive: `heartbeat` table and `keep_alive()`, called daily by a scheduled job outside the browser (Windows Task Scheduler; systemd timer as an alternative). Not set up yet. | Free projects pause after a week without activity. |
| D23 | 11-18 | Supabase setup steps go in the README. | User choice. |
| D24 | 11-18 | Test first for every task. | User choice. |
| D27 | 11-18 | No hard size limit; panel warning above 400 MB database size (80 % of the Free 500 MB), from `db_bytes` in the pull answer. | Warnings over caps. |
| D28 | 11-18 | Item ids longer than 100 characters are refused when recorded and imported; the server's key check refuses them too. | Catches bad page parses. |
| D29 | 11-18 | Panel warning above 20,000 hide marks. | Safety net against runaway marking. |
| D30 | 11-18 | Every sync request has a 30 s timeout, counted as a failed round. | `GM_xmlhttpRequest` has no default timeout. |
| D31 | 11-18 | Before refreshing, reread the stored session; if a refresh fails while another tab stored a newer session, use that. | Refresh tokens work once. |
| D32 | 11-18 | Item keys `<market>/<id>`, valid when they match `^[a-z0-9]{0,20}/[a-zA-Z0-9_:-]{1,100}$`; the market stays empty until task 13. | Markets can be added later without a format change. |
| D33 | 11-18, 12-01 | Panel: counts, reload countdown and red warning lines only while true, then status line and Send all (only when set up) and toggles; collapsed groups `Sync - <state>` (user, Received, Checked, nested Setup), `Locally` (Back up, Restore, Reset local data), `Storage`, `Metrics`; then Move panel. Search pages only. | User: group sync items, keep rare ones collapsed. |
| D34 | 11-18 | Card button: crossed eye in the card's top-right corner, tooltip "Hide forever"; a click marks and hides the card at once without opening the item; with Show hidden items, marked cards are brown and a click removes the mark; no button on item pages. | User choice. |
| D38 | 11-18 | Unknown lowercase mark values are kept and ignored. | Older versions keep working when marks are added. |
| D39 | 11-18 | One account per browser; no account switching in the client. Per-user rows and sign-in stay. | The user is the only user. |
| D40 | 11-18 | The SQL is tested locally with PGlite plus a small emulation of Supabase roles, `auth.uid()` and grants (`tests/sql.test.mjs`); truly concurrent writers are not covered. | Fast, repeatable tests for the database too. |
| D41 | 11-24 | Backups are files only: no server-side snapshots, no cloud restore (removed by D64). | User: backups by file only. |
| D42 | 11-24 | Per-record sync: one server row per item, writes applied by server functions, reads as changes since a change number. | The whole-registry snapshot design needed a client workaround for every new requirement. |
| D44 | 11-26 | The SQL lives in `supabase/schema.sql`; tests and setup read it there. | Tests must not depend on notes. |
| D45 | 11-26 | `package.json` with PGlite as a development dependency; tests run with `npm test`. | Database tests live with the code. |
| D49 | 11-26, 11-30 | Nothing is sent when a tab, window or browser closes; unsent items stay in batch keys for the next leader. Before switching PCs: Send all and wait for green. | C5: close-time requests do not arrive; C4: a prompt cannot tell a browser close from a tab close. |
| D51 | 11-26 | Sync code lives inside the highlighter (one published file); tests run one script instance per simulated tab on shared fake storage. | One install; the existing harness. |
| D55 | 11-26 | Sending basics: set up = URL, key and session; push in chunks of 5,000, one `set_mark` per click; refresh the session when it expires within 60 s or after a 401 and repeat once; retry after random 10-20 s (HTTP 429: 60 s) only for network errors, timeouts, 5xx, 429 and refresh failures other than 400/401; other errors wait for a new batch key, Send all, focus or reload. | Permanent errors must not loop. |
| D55a | 11-26 | Tests drive the client with a fake Supabase (`tests/supabase-fake.mjs`: schema.sql in PGlite, sign-in, single-use refresh tokens, expiry, `Date` header, offline and lost-response switches), `fakeBrowser()` (several instances, remote change notices, `GM_getTabs`) and `scan(...)`. | D51. |
| D56 | 11-26 | Client basics: the cursor is the highest change number pulled; a pull whose cursor went back means a server reset: error, nothing written; pulled rows reach the page at once; setup accepts a `https://<project>.supabase.co` URL or the local stand-in. | Needed for safe pulls. |
| D57 | 11-26 | No automatic deletion: nothing is purged by age, locally or on the server; no item cap; Restore keeps every entry. Forgetting old items becomes a user action later. | User wants to keep everything and decide himself. |
| D58 | 11-26 | Structure: `createStore(gm)` and `createSync(store, gm)` contain no page code and no direct `GM_*` calls; the page uses only their interfaces. | Testable without a page; one file (D51). |
| D59 | 11-26 | Each database has an id plus metadata (created at, schema version), returned by `pull` and stored in every cache part. | A cursor from another database must never be reused. |
| D62 | 11-28 | Moving to the real database is a one-time manual procedure (no database-switch feature); the data is moved by `tools/populate-database`. | It happens once; the real database was the larger risk. |
| D63 | 11-28 | Rule: to change the database of a browser, its local data goes first (Reset local data). One backup fills a new database once by script; then every browser signs in and pulls. Items seen only in one browser and missing from the backup are lost (accepted). | Simplest rule; the server is the one source of truth. |
| D64 | 11-28 | Server snapshots removed. A cache part that holds anything (cursor above 0 or any item) from another database, or without an id, pauses sync until Reset local data. Reset local data refuses while other tabs are open, asks with the counts, deletes cache parts, batch keys and 7.42 keys, clears error, pause and retry, keeps the sign-in, then pulls. | Fewer flows, one rule (D63). |
| D65 | 11-29 | Row ownership is enforced by the database: row policies `user_id = auth.uid()` on `sync_user` and `sync_item` (select, insert, update; no delete), `sync_meta` readable when signed in, sync functions `security invoker`; only `keep_alive` is `security definer`. | A guarantee from the database instead of from function code; allows more users on one project. |
| D66 | 11-29 | Re-encounters are not recorded: only never-seen items and eye clicks are written and sent. | Re-encounters made sends grow with every page load; nothing reads a last-seen time (D57). |
| D67 | 11-29, 11-30 | Unsent items and many tabs: write-once batch keys plus one leader (sections 3-5, invariants I1-I9). Rejected: per-tab queues with adoption, one key per item, one shared queue key, no local queue. | No orphans, no timing guards, no lost update on any storage key, less code. |
| D68 | 11-30 | Leader = focused script tab, else the open tab focused last; duplicate and late sends accepted, every server write repeat-safe (I8); `set_mark` carries the click time and the later click wins; `s` is the first-seen time and the server keeps the earlier; no send on blur or close; status line from storage only; only the leader writes cache parts, every tab reads keys it has not read yet at each scan (`store.refresh`; corrected 12-02, the entry said "at load and on focus"); fold on a failed round; Backup = merged view; Restore = merge as one batch key (replace needs task 35); pages start at the top (toggle, on by default); no read-back after `GM_setValue`: catch the error, red line; UI-dependent parts get a Chrome check first (task 37). | Removes the orphan, prompt, re-encounter and cache-race problems of 7.42. |
| D69 | 12-01 | Fixed 3 s tick, a round only when batch keys exist; write-once cache parts; one batch key per scan; only the leader prompts at leave, only while the last round failed; poll on focus now, push later (task 38); every script page pulls at its load (memory only unless leader); no focus check inside a round. | The task 39 model simulation: 0 violations; the focus check neither needed nor clearly cheaper. |
| D70 | 12-02 | Keep a load pull on every page, as a delta from the cache cursor (section 5.2). Rejected: skip the load pull when another tab pulled within the last 60 s (needs a shared timestamp written by tabs that do not lead, against I1). Only server push (task 38) would remove the polls. | Free plan has no request quota; about 5 MB a month at the measured rate (0.1 % of the egress quota); review with a week of metrics from both browsers (task 45). |
