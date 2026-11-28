# Seen-Item Sync and Weekly Purge: Handoff Plan

Companions: [NOTE_Userscripts.md](NOTE_Userscripts.md) (implemented behavior, last full review at v7.24),
[NOTE_UserscriptsSync.md](NOTE_UserscriptsSync.md) (earlier sync design, superseded where it conflicts),
[NOTE_ItemCollector.md](NOTE_ItemCollector.md) (future collector system, separate track).
Date: 2026-11-17. Status (2026-11-27): sync client built and tested (7.40 local, 7.35 published); see Handoff.
Repository: `.agent-tmp/userscripts` (https://github.com/vladmkv/userscripts).

## Scope

Complete the manual-browsing part independently of the future collector:
1. Sync the highlighter's seen-item registry between two Chrome/Tampermonkey browsers, the cheapest way
   that works reliably.
2. Purge items not encountered on any page for over a week.
3. Treat all existing stored items as new: assign them today's timestamp on migration.

Out of scope: the collector, per-query streams, marketplace-qualified IDs (draft in
[PLAN_UserscriptsIdentity.md](PLAN_UserscriptsIdentity.md)), discovered-vs-viewed state.
[PLAN_UserscriptsSync.md](PLAN_UserscriptsSync.md) is superseded for this scope; do not implement its
journals, change revisions, eviction cutoffs, or 100,000-item retention.

Working rules: source edits, cloud setup, Git writes, and publishing each need explicit user approval.
ASCII only, minimal changes, reuse existing helpers and the existing test harness.

## Glossary

Use these terms in this plan, in code comments and in chat; define a new term here before using it.

Data
- **item**: one listing on a market site. **Item key**: the item's id as stored (`/` plus id), the key in
  every item map.
- **entry**: what is stored per item key: `{ s, m, mt }`. `s` = seen time (first encounter of the item,
  in minutes since 1970). `m` = mark (`hide`, or `none` for a removed mark); `mt` = mark time (minutes).
- **encounter**: the script finds the item on a page; the first encounter sets `s`.
- **storage**: Tampermonkey's per-script storage (`GM_getValue`/`GM_setValue`), shared by every tab of
  the browser. **Storage key**: one named value in it. A write replaces the whole value of one key.
- **read-modify-write**: read a key, change the value in memory, write it back. **Lost update**: two tabs
  do read-modify-write on the same key at nearly the same time; the later write erases the earlier one.
- **race window**: the time in which a lost update can happen: read time + write time + delivery delay
  (C9: about 70 ms each way at 35,000 items; C1: delivery at most 75 ms; together about 0.2 s).

Tabs
- **tab**: one open page where the script runs. **Tab id**: random id kept in the tab object
  (`seenOutboxId`); it survives a reload of that tab.
- **tab object**: Tampermonkey's per-tab value (`GM_getTab`/`GM_saveTab`); every tab can read all open
  tabs' objects with `GM_getTabs`.
- **open tab / closed tab**: in / not in `GM_getTabs`.
- **visible / hidden**: the page's `document.visibilityState`. **Throttled**: Chrome delays timers of
  hidden tabs (aligned to whole seconds; after 5 min hidden, to whole minutes). **Frozen / discarded**:
  Chrome stops a background tab's script entirely / unloads the tab to save memory. **Minimized**: the
  whole browser window is minimized; all its tabs are hidden and throttled harder (C6: a 60 s timer fired
  after 47-73 s).
- **most recently used tab**: the open tab with the latest last-shown time (D60). **Last-shown time**: when
  the tab last became visible, saved in its tab object (D60, not built).
- **single-writer rule**: every storage key has exactly one tab that writes it (D43). Exceptions:
  adoption of closed tabs' queues, deletion of empty queues at load, Restore.

Local store
- **queue** (code: outbox): storage key `outbox_<tab id>`: `{ last, base, items }`, the tab's entries not
  yet confirmed by the server. **Own queue**: the queue of this tab; only this tab writes it. **Closed
  queue**: a queue whose tab is closed. **Migrated queue**: `outbox_migrated`, the items moved from the
  pre-sync registry (7.33 and older).
- **last write time** (`last`): time the owner last wrote its queue. **base**: the cache cursor when the
  queue was created; sent with marks from closed queues so the server can refuse a mark older than its own
  (D50).
- **cache**: storage key `cache`: entries received from the server (all browsers' items) plus the cursor;
  today also this browser's own confirmed entries merged in after each send (`mergeConfirmed`, to be
  removed by D60).
- **cursor**: the highest change number the cache is complete up to.
- **view**: what the page shows: cache plus all queues merged (larger `s`; later mark time wins).
- **unsent**: entries in queues. The status line counts them.

Server
- **server**: the Supabase project, or the local stand-in. **Database**: the server's data; a database
  id (task 15) will tell two databases apart.
- **change number**: a number the server gives every change, rising by one per change for the user.

Sending and pulling (all done by the tabs)
- **set up**: URL, publishable key and session are stored; without them nothing is sent. **Sign-in**:
  entering URL, publishable key, email and password in the Sync group; stores the session and starts sync
  (pull, send, adoption, please-send signal); the password is not kept.
- **send**: a tab posts its queue: `push_seen` (seen times, chunks of 5,000), then `set_mark` (one per
  mark). **Confirmed**: the server answered OK for that entry; confirmed entries leave the queue.
- **pull**: a tab asks the server for all changes after the cache cursor (`pull(since)`). **Pull answer**:
  the rows plus the new cursor. **Unanswered pull**: the request is out but no answer has arrived (network
  slow, tab or browser closed). Nothing is written until the answer arrives, so an unanswered pull changes
  nothing; the next pull asks from the same cursor again.
- **cache writer** (D60, not built): the one tab allowed to write the cache: the most recently used tab.
  Others send it a **pull request** (not a Git pull request; written to their own key).
- **adoption** (take over): a tab sends a closed queue for its closed tab and deletes it afterwards.
  Triggers: adoption check, Send all, sign-in. **Adoption check** (code: `runOrphanCheck`): every open
  tab, at load and then every 60 s, adopts the closed queues whose last write time is over 30 s ago (sign-in
  waits the same; Send all does not wait); a failed adoption is not retried, the next check tries again.
  **Double adoption**: two tabs send the same closed queue at once; the guard (`adoptingKeys`) works only
  inside one tab; harmless because sending again is safe, but it wastes requests.
- **please-send signal** (code: send request): storage key `send_request`; writing it asks every open tab
  to send its own queue. Writers: Send all; since 7.38 also sign-in and the first success after a failure;
  since 7.40 the end of a pause.
- **retry**: a failed send of the own queue is tried again after a random 10-20 s (network error, timeout,
  5xx, session refresh failure) or 60 s (HTTP 429); other errors are not retried. Due time in
  `sync_retry_at`. **Retry timer**: the tab's timer for the next retry; only the tab whose send failed
  arms it, every tab shows its countdown from `sync_retry_at`. **Online event**: the browser's `online`
  event, fired in every tab when the network comes back; each tab sends its own queue at once and cancels
  its retry timer (7.40). **Last error**: storage key `sync_last_error`, the last failure message, shown
  in the status line; deleted by the next successful send.
  **Pause**: `sync_paused`, set when the server clock is more than 10 min off; ends when a pull at load is
  within tolerance, which then sends the own queue and writes the please-send signal (7.40).

Panel and tools
- **status line**: `Sync: ...` at the top of the panel; while entries are unsent `Sync: N not sent (+M in
  other tabs)`: N = this tab's own queue, M = all other queues (other open tabs, closed queues, migrated
  queue; the bracket is left out when M = 0). **Send all**: button: sends the own queue, adopts every
  closed queue at once and writes the please-send signal. **Storage group**: read-only list of storage
  keys (copy button).
  **Verbose log**: per-tab trace in `debug_log_<tab id>` (newest 3,000 lines), downloadable.
- **backup / restore**: download / load a JSON file of all entries (format v2; v1 old exports load too).
- **local stand-in**: `tools/supabase-local/server.mjs`, the server on this PC (127.0.0.1:54321).
  **Fake Supabase**: the same code used inside tests (`tests/supabase-fake.mjs`).
- **Chrome check Cn**: a measurement in `tools/chrome-checks/Sync-Chrome-Checks.user.js`; results go to
  the **log server** `tools/chrome-checks/server.mjs` (127.0.0.1:8787, file `results.jsonl`).
- **mutation check**: break the new code on purpose, see the new test fail, revert.
- **Dn** decision, **task n** plan task, **Fn** simulation finding.

## Handoff (2026-11-27)

Goal: sync the highlighter's seen items and marks between the user's browsers (2 PCs, many tabs) through
Supabase; local first (works without a server), nothing is ever deleted automatically (D57), backup and
restore of everything including old v1 exports.

Where things stand (repo `.agent-tmp/userscripts`, branch `main`):
- Published: 7.35 (origin/main). Local and not pushed: 9 commits: 7.36 retry countdown, 7.37 click to
  copy any panel line, 7.38 please-send signal on sign-in and recovery, 7.39 verbose log, auction test
  fixes, a flaky-test fix, plan updates, Chrome checks 0.3 (C10, C11). The user declined to push 7.39 so
  far; ask before pushing.
- Tests: last full run 213 tests, 210 pass, 0 fail, 3 todo (2 database-switch scenarios and the SQL
  database-id test, task 15).
- Verified by the user in Chrome against the local stand-in: upgrade (42,536 items in the migrated
  queue), sign-in, sending, retry countdown, Storage group. Not verified in Chrome: the real Supabase
  project (task 6), C10, C11.
- Running: the local stand-in (node, PID 6664, 127.0.0.1:54321, data in `tools/supabase-local/data`);
  setup values URL `http://127.0.0.1:54321`, key `local-publishable-key`, email `me@example.com`,
  password `local-password`. Stop it only when the user asks.

Decisions (dates in the Decisions table): D55-D56 client; D57 no automatic deletion; D58 store/sync
factories; D59 server wins for marks on a database switch, database id plus metadata; D60 (2026-11-27) one cache writer = most recently used tab, pull requests, confirmed
entries stay tagged in their queue until the cursor covers them. Single-writer rule confirmed by the
user 2026-11-27 (storage keys with one writer are safe; the cache is the one key with several writers).

Open (need the user):
- 7.40, asked for but details unconfirmed: status line shows this tab's count plus `(+N in other tabs)`;
  retry after a random 10-20 s instead of 60 s for network and server errors; the `online` event sends at
  once; the end of a pause sends the please-send signal.
- Task 8 (invalid cloud data, server reset recovery, cloud snapshots UI) not decided.

Next steps, each with its check:
1. User runs C11, then C10 in Chrome (paste the check script into Tampermonkey, `node
   tools/chrome-checks/server.mjs`, 3-5 matched tabs, press the button in one tab, keep it visible, others
   hidden; C11 takes 12 min). Check: `C11-summary` and `C10-summary` lines in
   `tools/chrome-checks/results.jsonl`; record them in "Chrome checks".
2. 7.40 after the user confirms the details. Check: new tests fail before, pass after (mutation check).
3. Tasks 19 and 20 (D60), test first, steps listed in task 19. Check: the multi-tab tests listed there.
4. Task 15 fix (database id, cache hand-over, `baseDb`). Check: the 3 todo tests pass.
5. Push and README (task 11) when the user approves.

Key files: `Cross-Market-Seen-Item-Highlighter.user.js` (`createTrace`, `createStore`, `createSync`,
page code), `tests/userscripts.test.cjs`, `tests/supabase-fake.mjs`, `supabase/schema.sql`,
`tests/sql.test.mjs`, `tools/supabase-local/server.mjs`, `tools/chrome-checks/`, this plan (Tasks 14-20
near the end, Decisions table near the top).

Constraints and pitfalls: test first, one local commit per step, no push without approval; ASCII only;
the user wants plain words and this glossary's terms; files are CRLF; `npm test` output has the "i" info
symbol, filter with `'^\S+ (tests|pass|fail|todo) \d+'`; never run a mutation, its test and its revert in
one parallel tool batch; `await syncScan(...)` waits for the load-time pull, plain `scan(...)` does not;
tab ids are random, so sort expected key lists in tests.

First message for the new chat: "Continue the seen-item sync: read the Glossary and Handoff in
.agent-tmp/userscripts/kb/PLAN_UserscriptsManualSync.md. Use only glossary terms. Start with 7.40: confirm
its details with me, then test first, local commits only."

## Decisions

Current decisions only; the Devlog keeps the dated history, including superseded choices. Details are
in the sections named in the last column.

| # | Date | Decision | Reason | Details |
| --- | --- | --- | --- | --- |
| D1 | 11-17 | Scope is manual browsing only, separate from the collector. | Ship sync and purge without waiting for the collector. | Scope |
| D2 | 11-17 | Purge `seen` entries not encountered for 7 days. | Bounds the registry to about one week (at most about 7,000 IDs). | Local format and purge |
| D3 | 11-17 | Existing IDs get the current time on upgrade; about 7 days later unseen ones are purged at once. | User choice; simplest migration. | Local format and purge |
| D4 | 11-18 | Migration has no separate step: validation turns legacy `"hide"` values and the flat registry into `seen` with now. | One rule covers legacy and corrupt values. | Local format and purge |
| D5 | 11-18 | Registry shape `{ seen: { key: minutes }, marks: { key: "hide" or "show" } }`. No entry in `marks` means unmarked. | One state per item; `hide` and `show` share one logic. | Local format and purge |
| D6 | 11-18 | Timestamps are whole minutes since the Unix epoch (8 digits). | Exact in JSON, JavaScript, and Postgres; precise enough for a 7-day purge. | Local format and purge |
| D7 | 11-18 | An ID marked `hide` is purged (with its mark) only after 180 days without being encountered, instead of 7. Set by a crossed-eye button on each card. | Items that return after a week must stay hidden, but marks must not live forever. | Tasks 2-3 |
| D8 | 11-18 | A `show` mark is dropped when its ID is purged (7 days); no UI for now. | Star feature from an older prototype not in the repo. | Local format and purge |
| D9 | 11-18 | Merge: `seen` takes the max time per ID from everyone (observations, add-only). `marks` take the server state, then this browser's pending changes on top (user state, last sync wins). | Observations and user choices need different rules; the revision check already orders server states. | Sync Safety |
| D10 | 11-18 | Marking and unmarking sync as explicit changes: each click overwrites the item's entry in a local pending map (`"hide"`, `"show"`, or `"none"`); only the last state per item is sent. Deleted `seen` IDs still do not sync. | Any number of clicks and browsers; no removal records, no per-mark times. | Sync Safety |
| D11 | 11-17 | Sync through Supabase, one row per user. | Free, and a conditional write prevents lost updates. | Sync options, Supabase Design |
| D12 | 11-18 | Sync only on a "Sync now" button for now; automatic sync is future task 12. | Simplest first step. | Sync options |
| D13 | 11-18 | IDs from the other browser apply on the next reload. | No repaint of the current page. | Sync options |
| D14 | 11-17 | A save succeeds only if the row's revision is unchanged; otherwise reread, merge, retry (at most 3, random 1-3 s delay), then warn. | No locks, no deadlock, no lost update. | Sync Safety, Supabase Design |
| D15 | 11-17 | Local multi-tab fix with `unconfirmedWrites`. | Cheap; not observed so far. | Sync Safety |
| D16 | 11-17 | Invalid cloud data stops sync with a persistent error; Download server data, then explicit Overwrite server (no backup rotation). | User decides with the data in hand. | Sync Safety |
| D17 | 11-17 | Clock tolerance 10 minutes; larger differences from the server `Date` header stop the sync. | Harmless against a 7-day purge. | Sync Safety |
| D18 | 11-18 | Two cloud backup slots, rotated at most once per 24 h; Restore from cloud backup merges them. | A good copy survives at least 24 h after a bad upload; older backups are useless after the purge. | Sync Safety |
| D19 | 11-18 | Backup reminder: panel line and "Back up now" button once the last download is over 1 day old. | User wants a reminder, no popup. | Sync Safety |
| D20 | 11-18 | Login: password entered once, only the session token stored; ask again when it cannot be refreshed. | Password never stored. | Supabase Design |
| D21 | 11-18 | Script calls only two database functions; the table itself is not reachable through the API. | A buggy client cannot touch backups, other rows, or delete. | Supabase Design |
| D22 | 11-18 | Keep-alive: `heartbeat` table and `keep_alive()` function, pinged daily by Windows Task Scheduler (Ubuntu systemd timer as an alternative). | Free projects pause after 1 week inactive. | Supabase Design |
| D23 | 11-18 | Supabase setup steps go in the README. | User choice. | Task 11 |
| D24 | 11-18 | Test first for every task. | User choice. | Test-First Rule |
| D25 | 11-18 | Backup rotation runs inside `sync_write` on the database clock (O1). | Clients cannot overwrite backups; no extra upload on rotation days. | Supabase Design |
| D26 | 11-18 | Server rejects registries that are not `{seen: object, marks: object}` or whose mark values are not short lowercase words (`^[a-z]{1,20}$`); `backup2_at` added; no reset function (O2). | A buggy client cannot store garbage; new mark values need no SQL change. | Supabase Design |
| D27 | 11-18 | No hard size limit on the registry. Warn only near real limits: panel warning when the database exceeds 400 MB (80% of the Free 500 MB), from `db_bytes` returned by `sync_read`. | User prefers warnings to hard caps; the 500 MB quota is the nearest real limit (3 copies per row). | Limits |
| D28 | 11-18 | Item IDs (the part after `/`, D32) longer than 100 characters are refused by the script like IDs with invalid characters; cloud data containing them is invalid cloud data (D16). | Catches bad page parses before they spread. | Limits |
| D29 | 11-18 | Panel warning when more than 20,000 items are marked `hide`. | Safety net; marks expire after 180 days (D7). | Limits |
| D30 | 11-18 | Every Supabase request has a 30 s timeout, counted as a sync failure. | `GM_xmlhttpRequest` has no default timeout. | Limits |
| D31 | 11-18 | Before refreshing the session, reread the stored session; if another tab already refreshed it, use that. | Refresh tokens are single use. | Limits |
| D32 | 11-18 | Keys are `<market>/<id>`, valid if they match `^[a-z0-9]{0,20}/[a-zA-Z0-9_:-]{1,100}$`. Until the script knows markets, every key (legacy and new, including `ebay_<number>`) uses an empty market: `/x123`. Validation (D4) converts legacy `x123` to `/x123`. | Markets can be added later without changing the format, database, or merge; `/` is outside `ID_PATTERN` so parsing is unambiguous. Costs 1 byte per key. | Limits |
| D33 | 11-18 | Panel: always visible are counts, the existing reload countdown, `Not yet saved`, red warning lines (only while true), Show hidden items, eBay auto refresh toggle. Collapsible `Sync - <status>` group: Sync now, signed-in user, Restore from cloud backup, Download server data and Overwrite server (only after invalid cloud data), nested collapsible Setup (URL, publishable key, email, password, Sign in/out). Collapsible `Locally` group (renamed from Manage data, manual operations only): Back up, Restore, Merge, Fix invalid IDs. Then Move panel. | User: group sync items, keep rarely needed items collapsed. | Panel and Card UI |
| D34 | 11-18 | Card button: crossed-eye inline SVG in the card's top-right corner, tooltip "Hide forever". Click marks and hides the card at once without opening the item. Show hidden items also shows hide-marked cards, in brown; clicking the eye on a brown card removes the mark (D10). No button on item detail pages. | User choice. | Panel and Card UI |
| D35 | 11-18 | Pending changes: at sync start they move to a "sending" slot; clicks during the sync go to a fresh pending map; success drops "sending"; failure puts it back under pending (newer clicks win). Pending writes reread and merge first, like the flush (D15). Restore and Merge from a file, and Restore from cloud backup, turn their mark differences into pending changes. | Clicks are never lost, even during a sync; restores are not undone by the server. | Sync Safety |
| D36 | 11-18 | First sync on a browser is download only: take the server marks, discard local marks and pending changes, merge `seen` locally, upload nothing. Later syncs upload normally. The eye button and sync ship in the same release, so no marks exist before a browser's first sync. | A new, reset, or reinstalled browser can never push stale or empty data over the server. | Sync Safety |
| D39 | 11-18 | Single user. No account switching in the client; the setup check needs no second test user (cross-user isolation is covered by the SQL test, D40). Per-user rows and sign-in stay, because they are what keeps the table closed to anyone holding the publishable key. | The user is the only user. | Supabase Design |
| D40 | 11-18 | The SQL is tested locally with PGlite (Postgres compiled to WebAssembly, runs in Node, no Docker) plus a small emulation of Supabase roles, `auth.uid()`, and default grants. 9 tests; 8 deliberate SQL breakages each fail at least one test. Not covered locally: two concurrent writers (PGlite has one connection) and real Supabase behaviour, both left to the setup check (task 6). | Fast, repeatable, test-first for the database too. | Test-First Rule |
| D41 | 11-24 | Per-record design only (O4): backups both ways. Server keeps a daily snapshot table (first pull of a day, newest 2 kept); Download cloud backup and Restore from cloud backup (merge: larger seen time, snapshot marks; newer items stay). Backup files keep working: Merge pushes file times and marks for locally unmarked keys; Restore replaces locally and pushes differences. | User: allow both. | Per-record Sync Design |
| D42 | 11-24 | O4 decided: per-record sync (Per-record Sync Design). The snapshot design (Supabase Design SQL, D11 snapshot form, D14, D18, D25, D35-D37, task 0 R1, R2, R5, R8-R10) is superseded; its problems are listed in "Snapshot design: problems found". | Every requirement added after the first needed a client-side workaround. | Per-record Sync Design |
| D43 | 11-26 | Multi-tab rev 4 confirmed: each tab sends only its own outbox, 3 s after its last change (at most 15 s); other tabs adopt closed tabs' outboxes (`GM_getTabs` plus age guard); only a visible tab polls (60 s, cache only, no repaint); every load pulls once since the cache cursor. | Single writer per outbox, no leader for sending. | Multi-tab rules |
| D44 | 11-26 | The SQL moves to a repo file `supabase/schema.sql`; tests and the README setup read it there; the plan points to it. | Product tests must not depend on the plan notes. | Per-record Sync Design |
| D45 | 11-26 | Repo gets a `package.json` with PGlite as a development dependency; tests run with `npm test`. | Database and simulation tests live with the code. | Test-First Rule |
| D46 | 11-26 | Keep the leave prompt while unsent entries exist: Chrome showed it on tab close, window close, reload, and navigation (C4). | Checked by the user. | Multi-tab rules |
| D47 | 11-26 | Send on hide: a tab sends its own outbox immediately when it becomes hidden (`visibilitychange`), plus 3 s after its last change (at most 15 s), plus a second try in `beforeunload`; no `pagehide` send. | C5: `pagehide` requests never arrived, hide and `beforeunload` requests did; C6: hidden timers slow to once a minute. | Multi-tab rules |
| D48 | 11-26 | "Send all" button and browser-wide sync status. The status line is highlighted while any outbox in this browser has entries ("N not sent", amber; red when offline or failing) and shows "All sent HH:MM" (green) when every outbox is empty and the last send succeeded. "Send all": this tab sends its own outbox, adopts closed tabs' outboxes at once (no age wait), and writes a `send_request` key; every open tab, hidden ones included, gets it through `GM_addValueChangeListener` (C1: within milliseconds) and sends its own outbox. Each tab still writes only its own outbox. | User wants to push everything before closing the browser; a full browser close does not reliably send (C5). | Panel and Card UI |
| D49 | 11-26 | Assume nothing is sent when a whole window or the browser closes. Close-time sends (`beforeunload`) stay as a best effort only; correctness and the user's safety rely on the outbox kept in storage, the leave prompt (D46), and "Send all" (D48). | User decision; C5 did not distinguish tab close from window close. | Multi-tab rules |
| D50 | 11-26 | F1 fix: `sync_item.mark_changed` (raised only by mark changes) is what `base` is compared with; a tab's own mark sends carry no `base`, only resends of adopted (closed-tab) outboxes do. | Scrolling must not block clicks; a tab's own click is the newest intent. | Per-record Sync Design |
| D51 | 11-26 | Sync code lives inside the highlighter script; the client harness runs one script instance per simulated tab (vm, shared fake GM storage, fake `GM_getTabs`, fake `GM_xmlhttpRequest` answered by PGlite). | Existing precedent: tests run the whole script in vm; one published file. | Test-First Rule |
| D52 | 11-26 | O6: local storage is only `cache` plus one outbox per tab; no reachable server (not set up, offline, paused) is the same offline path: entries stay in outboxes until confirmed or purged. The legacy registry is copied once into `outbox_migrated` (all IDs at the migration time, D3) and sent like any closed-tab outbox; `buyee_item_registry` is kept untouched for downgrade. Without a server, a tab moves closed tabs' outbox entries into its own outbox and deletes their key. | One code path; no shared multi-writer registry. | Multi-tab rules |
| D53 | 11-26 | Amends D52 and R7: without a server, closed tabs' outboxes are not moved into the own outbox; they stay and are deleted at page load once no entry is left unexpired. "Fix invalid IDs" is removed: the migration fixes legacy IDs and writes refuse invalid ones. | Moving orphans would make one outbox hold up to a week of items and be rewritten on every save (C9: about 60 ms at 35,000 items); nothing can create invalid stored IDs any more. | Multi-tab rules |
| D54 | 11-26 | Purge counts active days, not calendar days (O7): active days are the distinct UTC days among stored seen times; an item is forgotten once 7 newer active days exist (hide marks: 180 newer active days, which may err on the long side when older days lose all their items). Same rule in `sync_purge`. Replaces the calendar windows of D2, D7, D8. | A week without browsing must not wipe the list. | Task 12a (postponed 11-26) |
| D55 | 11-26 | Sending (task 7, slice A): storage keys `sync_url`, `sync_publishable_key`, `sync_session` (`{ access_token, refresh_token, expires_at }` in seconds), `sync_last_ok_at` (ms), `sync_last_error` (text, deleted on success). Sync is "set up" only with URL, key and session; otherwise nothing is sent and no timer runs. Send timer: 3 s after a change, at most 15 s after the first unsent one. Requests: 30 s timeout; `push_seen` in chunks of 5,000, `set_mark` one by one without `base`; a confirmed entry is removed only if it is unchanged since it was sent; an empty outbox is deleted. Session: reread storage first, refresh once when expired (60 s margin) or after a 401, then repeat the request once; a refresh that fails while another tab stored a newer session uses that one. Retry (D61 since 7.40: random 10-20 s, 429 60 s) only for network errors, timeouts, 5xx and 429; sign-in problems and other 4xx wait for the next change, "Send all" or reload. | Keeps every outbox safe and repeat-safe (D43, D47, D50); permanent errors must not loop. | Client |
| D55a | 11-26 | Tests drive the client with a fake Supabase (`tests/supabase-fake.mjs`: `schema.sql` in PGlite behind sign-in, refresh with single-use tokens, expiry, RPC, `Date` header; flags `offline`, `loseResponses`, `timeoutResponses`, `dbBytes`; request log; `idle()`), `fakeBrowser()` (several script instances, remote change notifications, `GM_getTabs`) and `scan(..., { browser, server })`. | D51. | Test-First Rule |
| D58 | 11-26 | Order and structure (user): storage separated as option A (one file, `createStore(gm)` and `createSync(store, transport)` factories, page code uses only their interfaces); order 14, then the task 15 scenario tests, then the task 16 refactor under green tests, then the task 15 fix. | Keeps one install (D51); tests guard the refactor. | Tasks 14-16 |
| D57 | 11-26 | No automatic deletion (user): nothing is purged by age, locally or on the server; no per-outbox cap; Restore and Merge keep every entry of a backup file. Forgetting old items becomes a user action later (not designed yet). Supersedes D2, D7, D8, D54 and the 60,000 cap. | User wants to keep everything and decide himself. | Task 14 |
| D56 | 11-26 | Client slices B-D. Cache: server rows replace cache entries, `cursor` = last pulled change number; pull once per page load; confirmed sends are merged into the cache after a send with the cursor unchanged (F2), so an offline reload still shows them. Pulled rows reach the page at once (hidden by the next scan; an item this tab met this visit stays visible; a pulled unmark clears a mark that came from the cache). A cursor below the cache's means a server reset: the pull stops with an error and writes nothing; no recovery action yet. Outbox `base` = the cache cursor when the outbox was created, kept while it has entries; a closed tab's marks are resent with it. Adoption: tab not in `GM_getTabs`, last write over 30 s ago, at load and every 60 s; Send all skips the age; the outbox is deleted only if its owner did not write it again meanwhile. Send when the tab becomes hidden; `beforeunload` tries one more send and asks to confirm only when sync is set up and something is unsent, never for the script's own reload. Status line and Send all stay at the top level of the panel (D48 over D33), counted from all outboxes (recomputed at most every 5 s); the `Sync - ...` group holds the setup form (URL must be `https://<project>.supabase.co`; the password is used once); `Locally` replaces `Manage data`. Clock: a server `Date` more than 10 minutes away pauses sending (`sync_paused`) until a pull at load is within tolerance. Panel warns above 400 MB database. Backup reminder: line and `Back up now` button when the last download is over 1 day old, or `never` when items exist. | Each slice was needed for the S1-S6 scenarios and the Chrome-check findings. | Client |
| D59 | 11-26 | Database switch (user, task 15): marks follow "server wins" (a carried-over mark is sent with base 0, so the server keeps its own); manual conflict resolution is a possible later option. Each database gets an id plus metadata (created at, schema version), returned by `pull`, so the cache knows which database it belongs to. | Going back and forth between databases must neither lose items nor reuse a cursor from another database. | Task 15 |
| D60 | 11-27 | Cache with one writer (user, option 1 of 4): only the cache writer tab writes `cache`. The writer is the most recently used open tab (user, 2026-11-27; replaces "oldest tab"): each tab saves the time it was last shown (`visibilitychange` to visible, or visible at load) in its own tab object (`GM_saveTab`, one writer); rank = (last shown, then load time), so a tab opened in the background never outranks the tab in front. Before writing the cache the writer checks it still ranks first; otherwise it drops the result (the new writer pulls anyway). Reasons over "oldest": the tab in front is awake (not throttled, frozen or discarded) and is the tab that needs fresh data; the writer changes only at human speed (tab switches), and an overlap needs a pull answer within the tab-object delivery delay of a switch. Closing the whole browser loses at most an unanswered pull (cache and cursor unchanged). Other tabs ask for a pull by writing their own key (request counter); the writer serves requests one at a time and folds pending ones into one pull. Confirmed own entries stay in the owner's outbox tagged with the server change number and are not counted as unsent; the owner drops them once the cache cursor reaches that number; `mergeConfirmed` goes. Restore's cache deletion also becomes a request to the writer. A closed writer drops out of `GM_getTabs` and the next ranked tab takes over; a hidden writer (browser minimized, user in another app) must still answer requests from background tabs that auto-reload (C11). Only a hand-over moment can have two writers; the cursor rule repairs that. | Applies the single-writer rule (D43) to the cache; queued requests remove the broadcast and browser-start races (task 19 enumeration). Rejected writer rules: oldest tab (often hidden for hours), newest tab (often opened in the background; changes on every new tab, many times at browser start), lowest tab id (changes at random). Rejected: time slots per tab rank (ranks shift as tabs open or close; Chrome aligns background timers to whole seconds or minutes), a lock key (no atomic check-and-set; the lock itself has many writers), random delay only (collisions rarer, not gone), per-tab caches (N x 1.3 MB). | Tasks 19, 20 |
| D61 | 11-27 | 7.40 (user, all recommended options): status line `Sync: N not sent (+M in other tabs)`, N = own queue, M = every other queue (closed and migrated included), `Sync: 0 not sent (+M in other tabs)` stays amber; retry after a new random 10-20 s each time for network error, timeout, 5xx and session refresh failure, 60 s for HTTP 429; the `online` event sends the own queue at once and cancels the retry timer (no adoption, to avoid several tabs sending the same closed queue); a pull at load that ends a pause sends the own queue and the please-send signal; one commit. | Retry sooner after short outages without all tabs retrying at once; the user sees which unsent entries this tab owns; 429 asks for fewer requests. Rejected: growing delay (more code, small gain), short retry for 429. | Task 21 |
| D62 | 11-28 | Migration to the real database is a one-time manual procedure (user): no database-switch feature is built, so the task 15 fix is not built. Task 19 (cache writer) and task 20 (periodic pull) are paused: the cache race only shows an already seen item as new until the next pull, nothing is lost (C10, C11 measured, D60 stays the design). Task 22 lists the steps; the data is moved by a script (task 22 step 4). | Switching databases happens once; task 19 is cosmetic and repairable; the real database has never been used, which is the larger risk. | Task 22 |
| D63 | 11-28 | Final migration procedure (user): the local data of every browser is reset and the latest backup file populates the real database once, through the script; then any number of browsers sign in to that same database and pull everything. Rule for the user: to change the database of a browser, its local data has to go first. No database id, no cache hand-over, no per-browser Restore of a full backup are built. Replaces the "old cache option 1" text in task 22 step 4 and the per-browser Restore in the 2026-11-28 usability Devlog entry. | Simplest rule; the server is the one source of truth after the single population; losing a browser's own history (items seen only there) is accepted by the user. | Task 22 |
| D37 | 11-18 | Each browser stores the last server revision it saw. A lower revision, or an empty row after earlier syncs, stops the sync and asks "Push local or accept server?". A sharp drop in the server mark count since the last sync shows a warning. | Server state wins, so server data loss must not spread silently. | Sync Safety |
| D38 | 11-18 | Unknown mark values are kept and ignored by the script (no display effect, not invalid cloud data). New values need code only. | Older script versions keep syncing when new states are added. | Local format and purge |

Open:
- None. O1 (rotation in `sync_write`) and O2 (database review) decided 2026-11-18: D25, D26.
- None. O3 (limits) decided 2026-11-18: D27-D31.
- None. O4 (sync design) decided 2026-11-24: per-record (D42).
- Decided: O6 (D52). Was: O6 (found 2026-11-26 before starting task 2): task 2 still describes one shared local registry
  `{seen, marks}` saved by every tab, but D43/D47 replaced it with `cache` plus per-tab outboxes. Open: where
  data lives without a reachable server (not set up, offline, paused), and how the 35,000 legacy IDs move
  over. Task 2 is to be rewritten once decided.
- O5: Multi-tab design without races (Per-record Sync Design, "Multi-tab rules", proposed 2026-11-24).

## Verified State (2026-11-17)

- Git: `main...origin/main`, HEAD `d61a80e Add development notes`. Only uncommitted changes are notes in
  `kb/` (`NOTE_UserscriptsSync.md` modified, `NOTE_ItemCollector.md` untracked). `kb/` is tracked and
  public in the repo.
- Highlighter `Cross-Market-Seen-Item-Highlighter.user.js` is v7.33 (NOTE_Userscripts.md describes 7.24).
  Since then: eBay search support (`ebay_<id>` IDs, optional eBay auto refresh), ID validation
  (`ID_PATTERN = /^[a-zA-Z0-9_:-]+$/`), legacy-ID fixing, and safer restore.
- Grants: `GM_getValue`, `GM_setValue`, `GM_deleteValue`, `unsafeWindow`. No network grant.
- Registry: `buyee_item_registry` = `{ "<rawId>": "hide" }`. No timestamps. Membership is checked as
  `=== 'hide'` in several places (for example the card loop in `processStateEngine` and the detail-page
  paint check).
- Writes: `markSeen()` queues IDs in `pendingWrites`; `flushPendingWrites()` rereads the stored registry,
  merges, prunes, and saves with read-back verification (`saveVerified`). Not transactional across tabs.
- Bulk changes (restore, merge, fix IDs) use `commitRegistry()`: writes a snapshot
  (`buyee_item_registry_previous`) and a staged copy (`buyee_item_registry_staged`) before replacing the
  main key, and rolls back on failure. Reuse this for migration and purge.
- Pruning: `MAX_TRACKED_ITEMS = 60000`, removes entries in object key order (not recency); marked
  untested at the cap by a REVIEW comment.
- Already-seen items return early in the card loop; nothing records that they were seen again.
- Panel buttons: Show hidden items, Back up data, Restore data (replace), Merge data, Fix invalid IDs,
  Move panel, and on eBay Enable auto refresh. Backup format `cross-market-seen-items-backup` version 1.
- Manual two-browser sync already works today: Back up data on one browser, Merge data on the other.
- Tests: `node --test --test-reporter=dot .agent-tmp\userscripts\tests\userscripts.test.cjs` from the
  workspace root: 88 tests, 81 pass, 7 fail. All 7 failures are Cross-Platform Item Links auction-check
  tests (price, closing time, retry timing), pre-existing and unrelated to the highlighter.
- Workload (user estimate): about 100 new IDs per browsing session, at most about 1,000 per day, collected
  over roughly an hour. Current registry about 35,000 IDs. One browser in use at a time; several tabs.

## Proposed Approach

### Local format and purge (needed for every sync option)

- Value format (revised 2026-11-18, D5): the registry is
  `{ "seen": { "<market>/<id>": <minutes> }, "marks": { "<market>/<id>": "hide" } }`. `seen` values are
  the last-seen time in whole minutes since the Unix epoch (8 digits). JSON (RFC 8259) defines number
  syntax only; JavaScript reads every number as a 64-bit double (integers exact up to 2^53) and Postgres
  `jsonb` stores numbers as `numeric` (about 2 bytes per 4 digits), so 8-digit minutes are safe
  everywhere. `marks` values: `"hide"` (crossed-eye button, kept 180 days without an encounter, D7) and
  `"show"` (no UI yet, kept like normal items, D8); no entry means unmarked; unknown values are kept and
  ignored (D38). Every marked key also has a `seen` entry; validation gives a mark without one
  `seen` = now. Membership = key present in `seen`, instead of `=== 'hide'`; update every such check.
  Merge rules are in D9: `seen` max per ID, `marks` server state plus pending changes.- Validation: a `seen` value is valid if it is an integer from 2020-01-01 (`26297280`) to now plus 10
  minutes. Anything else, including legacy `"hide"`, becomes now. A legacy flat registry (no `seen`
  key) is read as `seen`. This is the migration: no separate step; the next save writes the new shape.
  Consequence for the README: about 7 days after upgrading, every item not seen again since is purged at
  once and can show again if it reappears.
- Record encounters: when a card with a known ID is processed, refresh its last-seen time once per page
  visit (a per-visit Set), batched through the existing `pendingWrites` flush. New IDs get the current time.
- `seen` merging (max per ID) is used in `flushPendingWrites`, Merge data, Restore, and sync. Marks
  change locally only through clicks, file imports (as pending changes, D35), and sync (D9).
- Purge: remove `seen` entries with last-seen older than `PURGE_AFTER_MINUTES = 7 * 24 * 60`, or
  `HIDE_PURGE_AFTER_MINUTES = 180 * 24 * 60` for keys marked `hide`; drop the marks of purged keys.
  Run it
  during the normal flush and before any sync upload, not on every scan. Keep `MAX_TRACKED_ITEMS` as a
  safety cap, now pruning oldest timestamps first.
- Backup format version 2 carries timestamps. Version 1 files import with the current time for every ID.
- Expected size after purge: roughly the IDs seen in the last week (at most about 7,000 at the stated
  workload), far below today's 35,000, so GM storage size stops being a concern.

### Sync options (cheapest first)

| Option | How it works | Cost | Risks |
| --- | --- | --- | --- |
| A. Manual Back up + Merge | Existing buttons; merge keeps max timestamp. | No new code beyond the timestamp merge. | Manual steps on both browsers; easy to forget. |
| B. Supabase single-row snapshot (chosen) | One table row per account: `revision` and the registry JSON. Client reads the row, merges by max timestamp, purges, then updates only if `revision` is unchanged; on conflict it rereads and retries. | Free tier; one table, row-level security, one email/password user; `GM_xmlhttpRequest` plus `@connect` to the project host. A week-purged registry is a few hundred KB. | Free project pauses after a week of inactivity; credentials in Tampermonkey storage; token refresh handling. |
| C. Private GitHub Gist | Same snapshot JSON in a gist, read and written with a personal token. | No new service; one token. | No conditional write, so two browsers syncing at the same moment can lose an update; token in Tampermonkey storage. |
| D. Home server endpoint | Small HTTP service and file/SQLite on the future collector host. | Reuses planned hardware. | Needs exposure to the internet or a VPN; server does not exist yet. |

Decision (D11): B. It is the cheapest option that is safe when both browsers sync at once, and the
snapshot stays small because of the weekly purge. Per-record upsert and change tracking are not needed
at this size.

Sync behavior for B (decided 2026-11-18): for now, sync only when the user clicks a "Sync now" panel
button. Later (future task): sync at page load, then every 5 minutes on search pages and after new
items are saved (at most once a minute). Show a panel line with the last successful sync time and a
persistent warning if sync fails. Synced IDs take effect on the next reload; the current page is not
repainted.

## Sync Safety (option B)

Sync model (D9, D10, D35-D37): two kinds of data, two rules.
- `seen` is observations: union, max time per ID, from every browser. Merging never drops an added
  `seen` ID; only the purge does, and every browser applies the same rule. Deleted `seen` IDs do not
  propagate: Restore (replace) on one browser cannot remove IDs from the other (accepted).
- `marks` are user state: the server's copy wins, and each browser adds only its own pending changes
  (last state per item). Unmarking is a pending `none`. Browsers that sync later adopt the server's
  marks, so changes reach any number of browsers. If two browsers change the same item between syncs,
  the one that syncs last wins (sync order, not click order; rare with one browser in use at a time).
- A sync reads the row and its `revision`, builds the new state, saves locally, then uploads only if
  `revision` is unchanged; otherwise it rereads and repeats. No locks, so no deadlock. A lost response
  is harmless: resending the same pending states gives the same result.
- First sync per browser downloads only (D36). Server revision going backwards, an empty row after
  earlier syncs, or a sharp drop in marks stops or warns (D37).

Details:
- Tabs share one Tampermonkey store per browser, but each tab syncs on its own; the revision check
  keeps simultaneous syncs safe. With the manual button (D12) no tab coordination is needed. For future
  automatic sync (task 12): a shared `sync_last_at` key so a tab skips sync if another synced under 1
  minute ago. Conflict retries: at most 3, random 1-3 s delay, then warning.
- Local multi-tab overwrite (not observed so far, cheap fix): after a verified save, keep the IDs in an
  `unconfirmedWrites` set; the next flush rereads storage, requeues any that are missing, and drops the
  confirmed ones. Sync's local save also rereads and merges immediately before writing.
- Conditional save: `sync_write` returns `null` when the revision changed; that is a conflict, never
  success. Must be covered by a test.
- Invalid cloud data (unparseable, wrong shape, invalid IDs or timestamps): stop syncing, show a
  persistent panel error, change nothing locally or in the cloud. The panel offers "Download server data"
  to inspect it, and only after that "Overwrite server with local data" (explicit confirm), which calls
  `sync_write(<revision just read>, <local registry>, false)` so the invalid data never enters a backup
  slot.
- Cloud backup (mechanism: open item O1): two backup
  slots, rotated at most once per 24 h, so a good copy survives at least 24 h after a bad upload.
  Backups older than the 7-day purge restore nothing useful, so the interval stays short. Panel offers
  "Restore from cloud backup" (merge both slots into local, then a normal sync). README tells the user
  to report bad data at once. Local `buyee_item_registry_previous` remains as another copy.
- Backup reminder (decided 2026-11-18): store the time of the last "Back up data" download. When it is
  over 1 day old (or never), the panel shows "Last backup: N days ago" with a "Back up now" button. No
  popup.
- Timestamps: see Value format and Validation above. Clock differences of a few minutes are harmless
  against a 7-day purge. Clock check: compare local time with the server `Date` response header; if they
  differ by more than 10 minutes, stop the sync (no purge, no upload) and warn.
- Purge runs through a snapshot (`commitRegistry`), and the exact 7-day boundary is tested.

## Supabase Design (superseded by Per-record Sync Design, D42; keep-alive, requests, setup still apply)

Checked against Supabase docs on 2026-11-18: publishable keys (`sb_publishable_...`) replace the legacy
`anon` key, which is deprecated by the end of 2026; new `public` tables may or may not be exposed to
the Data API automatically, depending on the project's settings, so the SQL revokes and grants
explicitly. Recheck the free-plan inactivity pause period on the pricing page during setup.

### Access model

The tables are not reachable through the API at all. The script calls only Postgres functions (RPC):
`sync_read` and `sync_write` (signed-in user), and `keep_alive` (publishable key only). They run as the
table owner (`security definer`) and touch only the caller's row (`auth.uid()`). A buggy or hostile
client therefore cannot write the backup slots directly, read another user's row, store a registry of
the wrong shape, or delete anything. There is no hard size limit (D27); sync_read reports the database
size so the panel can warn near the 500 MB quota. Backup rotation runs inside `sync_write` on the
database clock (O1 decided 2026-11-18).

### SQL (pasted once into the SQL editor)

```sql
create table public.seen_registry (
  user_id    uuid primary key references auth.users on delete cascade,
  revision   bigint not null default 0,
  registry   jsonb  not null default '{"seen":{},"marks":{}}'::jsonb,
  updated_at timestamptz not null default now(),
  backup1    jsonb,
  backup1_at timestamptz,
  backup2    jsonb,
  backup2_at timestamptz
);
alter table public.seen_registry enable row level security;  -- no policies: direct access denied
revoke all on public.seen_registry from anon, authenticated;

-- Returns the caller's row (creating an empty one on first use). Backups only when asked.
create function public.sync_read(with_backups boolean default false)
returns table (revision bigint, registry jsonb,
               backup1 jsonb, backup1_at timestamptz, backup2 jsonb, backup2_at timestamptz,
               db_bytes bigint)
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into public.seen_registry (user_id) values (auth.uid()) on conflict (user_id) do nothing;
  return query
    select r.revision, r.registry,
           case when with_backups then r.backup1 end, r.backup1_at,
           case when with_backups then r.backup2 end, r.backup2_at,
           pg_database_size(current_database())
    from public.seen_registry r where r.user_id = auth.uid();
end $$;

-- Writes only if the revision is unchanged; returns the new revision, or null on conflict.
-- Rotation copies the previous registry (the one this client read and validated) into backup1
-- at most once per 24 h; rotate = false is used by "Overwrite server" so bad data never enters a slot.
create function public.sync_write(expected_revision bigint, new_registry jsonb, rotate boolean default true)
returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  result bigint;
  due    boolean;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if jsonb_typeof(new_registry) is distinct from 'object'
     or jsonb_typeof(new_registry -> 'seen') is distinct from 'object'
     or jsonb_typeof(new_registry -> 'marks') is distinct from 'object'
     or exists (select 1 from jsonb_each(new_registry -> 'marks') m
                where jsonb_typeof(m.value) <> 'string' or (m.value #>> '{}') !~ '^[a-z]{1,20}$') then
    raise exception 'registry must be {seen: object, marks: object of short lowercase words}';
  end if;
  -- If another write commits after this read, the revision check below fails, so a stale value is harmless.
  select rotate and (r.backup1_at is null or r.backup1_at < now() - interval '24 hours') into due
  from public.seen_registry r where r.user_id = auth.uid();
  update public.seen_registry r set
    registry   = new_registry,
    revision   = r.revision + 1,
    updated_at = now(),
    backup2    = case when due then r.backup1    else r.backup2    end,
    backup2_at = case when due then r.backup1_at else r.backup2_at end,
    backup1    = case when due then r.registry   else r.backup1    end,
    backup1_at = case when due then now()        else r.backup1_at end
  where r.user_id = auth.uid() and r.revision = expected_revision
  returning r.revision into result;
  return result;
end $$;
revoke execute on function public.sync_read(boolean), public.sync_write(bigint, jsonb, boolean) from public, anon;
grant execute on function public.sync_read(boolean), public.sync_write(bigint, jsonb, boolean) to authenticated;
```

In an `UPDATE`, right-hand column references use the old row, so `backup1 = r.registry` copies the
previous registry and `backup2 = r.backup1` the previous backup. Concurrency: if two `sync_write` calls
arrive together, Postgres makes the second wait for the first, then rechecks `revision =
expected_revision` against the committed row, finds a mismatch, and updates nothing (`null`). One row,
one statement: no lost update and no deadlock. All merge logic stays in the script; the database only
checks shape, enforces the revision, and rotates backups. Shape and size errors are raised as exceptions (HTTP error),
distinct from the `null` conflict result. Each sync reads `db_bytes` (`pg_database_size`) for the
quota warning (D27).

### Keep-alive (decided 2026-11-18)

Free projects pause after 1 week of inactivity. A daily scheduled job on the user's machine calls a
heartbeat function with only the publishable key (no password or token). It writes one fixed row,
separate from user data; anyone with the key can only overwrite that timestamp. What Supabase counts as
activity is not documented; a daily database write is the common practice. If the project pauses
anyway, nothing is lost: resume it in the dashboard; sync shows a warning until then.

```sql
create table public.heartbeat (id int primary key default 1 check (id = 1), at timestamptz not null);
alter table public.heartbeat enable row level security;
revoke all on public.heartbeat from anon, authenticated;

create function public.keep_alive() returns timestamptz
language sql security definer set search_path = '' as $$
  insert into public.heartbeat (id, at) values (1, now())
  on conflict (id) do update set at = excluded.at
  returning at;
$$;
revoke execute on function public.keep_alive() from public;
grant execute on function public.keep_alive() to anon, authenticated;
```

Windows (Task Scheduler, runs a missed start as soon as the PC is on). Script
`%USERPROFILE%\supabase-keepalive.ps1`:

```powershell
Invoke-RestMethod -Method Post -Uri 'https://<ref>.supabase.co/rest/v1/rpc/keep_alive' `
    -Headers @{ apikey = '<publishable key>' } -ContentType 'application/json' -Body '{}'
```

Register once:

```powershell
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -File `"$env:USERPROFILE\supabase-keepalive.ps1`""
$trigger = New-ScheduledTaskTrigger -Daily -At 9am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable
Register-ScheduledTask -TaskName 'Supabase keep-alive' -Action $action -Trigger $trigger -Settings $settings
```

Ubuntu (systemd user timer; `Persistent=true` runs a missed start after boot). Command:

```sh
curl -fsS -X POST 'https://<ref>.supabase.co/rest/v1/rpc/keep_alive' \
  -H 'apikey: <publishable key>' -H 'Content-Type: application/json' -d '{}'
```

`~/.config/systemd/user/supabase-keepalive.service`:

```ini
[Service]
Type=oneshot
ExecStart=/usr/bin/curl -fsS -X POST https://<ref>.supabase.co/rest/v1/rpc/keep_alive -H "apikey: <publishable key>" -H "Content-Type: application/json" -d "{}"
```

`~/.config/systemd/user/supabase-keepalive.timer`:

```ini
[Timer]
OnCalendar=daily
Persistent=true
[Install]
WantedBy=timers.target
```

Enable once: `systemctl --user enable --now supabase-keepalive.timer`, plus `loginctl enable-linger
$USER` so it runs without an active login.

### Requests (all `GM_xmlhttpRequest`, JSON bodies)

| Step | Request | Notes |
| --- | --- | --- |
| Sign in | `POST https://<ref>.supabase.co/auth/v1/token?grant_type=password`, header `apikey: <publishable key>`, body `{email, password}` | Returns `access_token` (about 1 h), `refresh_token`, `expires_at`. Password is not stored. |
| Refresh | `POST .../auth/v1/token?grant_type=refresh_token`, body `{refresh_token}` | Refresh tokens are single use: store the new pair at once (shared GM key, so all tabs see it). On failure, ask for the password again. |
| Read | `POST .../rest/v1/rpc/sync_read`, headers `apikey`, `Authorization: Bearer <access_token>`, body `{}` or `{"with_backups": true}` | Response `Date` header feeds the clock check. |
| Write | `POST .../rest/v1/rpc/sync_write`, body `{expected_revision, new_registry, rotate}` | `null` result means conflict: reread, merge, retry (at most 3). |

Stored GM keys: `sync_url`, `sync_publishable_key`, `sync_email`, `sync_session` (access token,
refresh token, expiry), `sync_last_ok_at`, `sync_last_error`, `last_backup_download_at`,
`sync_pending` and `sync_sending` (mark changes not yet confirmed, D10, D35), `sync_last_revision`
(last server revision seen; absent means this browser never synced, D36, D37), `sync_last_mark_count`
(D37).
Header: `@grant GM_xmlhttpRequest` and `@connect supabase.co` (Tampermonkey matches subdomains; the
project host is not known when the script is written).

### Sync now (one click)

1. Ensure a valid access token (refresh if expiring within 1 minute).
2. `sync_read`. Validate: object, valid IDs, valid values. If invalid: stop, persistent error, offer
   Download server data, then Overwrite server (`rotate = false`).
3. Clock check against `Date`. If off by more than 10 minutes: warn and stop.
4. Safety checks (D37): if `revision` is lower than `sync_last_revision`, or the row is empty although
   this browser synced before, stop and ask "Push local or accept server?". If the server mark count
   dropped sharply since `sync_last_mark_count`, warn.
5. Build the new state: `seen` = max per ID of cloud and the latest local registry; `marks` = cloud marks
   with pending changes applied (`none` deletes). First sync (no `sync_last_revision`): discard local
   marks and pending changes, take the cloud marks, save locally, store the revision, and stop here
   without uploading (D36). Otherwise move pending into `sync_sending` (D35), purge, and save locally
   through the same reread and merge path as the flush.
6. `sync_write(revision, new state, true)`. On `null`: back to step 2, at most 3 times with a random 1-3 s
   delay, then warning; on final failure put `sync_sending` back under pending (newer clicks win). On
   success clear `sync_sending` and store the new revision and mark count.7. Store `sync_last_ok_at`; panel shows "Sync - last HH:MM".

Size: about 7,000 IDs x about 25 bytes = about 175 KB per request after the purge. The first sync after
the upgrade uploads up to 35,000 IDs (under 1 MB), which is fine for one request.

### One-time setup (goes into the README)

1. Sign up at supabase.com, create a Free project in the nearest region.
2. Authentication > Users: Add user (email and password, auto-confirm).
3. Authentication > Sign In / Providers: turn off "Allow new users to sign up", so nobody else can use
   the project.
4. SQL Editor: paste and run the SQL above.
5. Project Settings > API Keys: copy the project URL and the publishable key.
6. In each browser: panel > Sync setup: paste URL, key, email; enter the password once.

### Real-project check (task 6; local SQL test, D40, covers the rest)

With the publishable key and the real user, against the real project: a direct `GET
/rest/v1/seen_registry` and `/rest/v1/heartbeat` are denied; `sync_read` and `sync_write` without a user
token are denied; `keep_alive` works without a token; two quick `sync_write` calls with the same
revision: one succeeds, one returns `null` (the concurrency case PGlite cannot test); the first upload of
about 1 MB is accepted (request size limit, Limits #5).

## Per-record Sync Design (chosen 2026-11-24, D42)

### Snapshot design: problems found (why it was dropped)

| # | Problem | Where it came up |
| --- | --- | --- |
| 1 | Every sync uploads and downloads the whole list; syncing every minute needs about 15 GB a month against the free 5 GB | R14 |
| 2 | All merging happens in the browser, on storage without transactions, so tabs race | R2, R4, R11, R15 |
| 3 | A union merge cannot carry removals: unmarking and deleting did not sync | D10 first version |
| 4 | Fixes for 3 each added machinery: per-mark times, server removal records (`unhidden`), mark/unmark queues, a row lock | 2026-11-18 Devlog |
| 5 | Pending map and sending slot: retries dropped the batch in flight; tabs could overwrite each other's batch | R1, R2 |
| 6 | First sync had to be download-only, discarding marks made before it | D36, R5 |
| 7 | Server-wins for marks spreads server data loss to every browser, needing revision-regression and mark-drop checks | D37 |
| 8 | Those checks raised false alarms (new empty project) and had no defined recovery actions | R8, R10 |
| 9 | Mark precedence when restoring files or two cloud backups was undefined | R9 |
| 10 | Pending changes could revive marks that had expired by the purge | R6 |
| 11 | Clashes on the single row mean retries, at most 3, which get frequent with automatic sync | D14 |
| 12 | Every new field (note, rating) would enlarge every sync | 2026-11-18 discussion |

Problems that remain in any design (local code): R3 (`saveVerified` compares nested maps by
reference), R7 (helpers that assume the flat registry), R12 (real-project transport check).

Why: the whole-registry snapshot (D11) forces every merge into the client, and Tampermonkey storage has no
transactions, so marks, unmarks, several tabs, and automatic sync each needed a new workaround (pending
and sending slots, first-sync rule, retries, R2, R14). The common pattern instead: one server row per
item, writes sent per record and applied atomically by the server, reads as "changes since N". Local
storage becomes a cache of the server.

### Multi-tab rules (rev 2, proposed 2026-11-26, O5; replaces the leader/periodic-pull draft of 11-24)

User requirements (2026-11-26): a tab needs the latest data only when it loads; no continuous pulling
(future, low priority); no extra page reloads (sites dislike them); no "reload" nag on fresh tabs; send
about 10 s after local changes stop, not per scroll; unsent changes must not sit unnoticed.

No lock and no leader. Tampermonkey storage has no compare-and-set, and correctness rests on
repeat-safe server calls plus one writer per key.

| Key | Writer | Contents |
| --- | --- | --- |
| `cache` | any tab after its load-time pull | server data and `cursor` only (never local unsent changes); one value, rebuildable from the server |
| `outbox_<tabId>` | only that tab | its unsent operations, `last` write time; a durability backup, deleted entry by entry after the server confirms |
| settings, session | the tab where you act | as before |

Read path (once per page load, never later):
1. View = `cache` plus all `outbox_*` (in memory: larger time; outbox marks over cache marks). Hide at once.
2. `pull(cache.cursor)`; apply the returned rows to this page when they arrive (part of the same load, no
   reload); write `cache`. Idle pull is a few hundred bytes.
3. Adopt orphans: an `outbox_X` whose tab is not in `GM_getTabs` and whose `last` is older than 2 minutes
   is sent by this tab and then deleted.
No "newer data" notice and no repaint later; long-open tabs pick up changes at their next reload (search
pages auto-reload already). Live updates stay a future, low-priority option.

Write path (each tab sends its own, no shared write queue):
- Any local change (encounter, eye click, import, future note or rating) is applied to the page and to
  this tab's outbox at once (cheap local write, survives close and crash).
- Send when no new change for 10 s, at most 60 s after the first unsent change (steady scrolling still
  sends), before the script's own auto-reload, and on `pagehide` (best effort).
- Entries are removed only after the server confirms. Offline or paused server: the outbox keeps growing
  and the view still includes it.
- While this tab has unsent entries, a `beforeunload` handler asks the browser to confirm leaving
  (generic browser dialog; not for the script's own reloads). Removed as soon as the outbox is empty.

Status line (every tab, browser-wide, recomputed every few seconds from `GM_listValues`):
`Sync: up to date 14:05` / `Sync: 3 not sent` (sum of all outboxes) / `Sync: offline, 40 not sent` /
`Sync: server reset - action needed`. Browser-wide because the risk it shows (closing the browser or
switching PC) concerns the whole browser.

Repeat safety (why two tabs doing the same thing is harmless):
- Two tabs pulling at once: both write the same server data; a slower writer may rewind `cursor`, so the
  next load pulls a little extra.
- Resent encounters: larger time wins. Resent marks: `base` drops a resend if the item changed since.
- One non-repeat-safe step: deleting another tab's outbox during adoption. If that tab is in fact still
  alive and writes at the same moment, its newest entry is lost. Guards: owner registers in `GM_getTabs`
  before its first outbox write; adoption needs both "not in `GM_getTabs`" and `last` older than 2
  minutes, while a live tab sends unsent entries within 60 s. Residual risk accepted: one lost batch,
  re-encountered later; one lost mark, redone.

Proposed refinements (2026-11-26, rev 4, not yet confirmed; replaces rev 3):
- Sending: each tab sends only its own outbox, 3 s after its own last change (at most 15 s after the
  first unsent one), and tries again on `pagehide`. On success it removes exactly the entries it sent;
  entries added meanwhile stay. Only the owner ever writes its outbox, so no sequence numbers or `acks`.
  Changes only come from a tab you are using, which is visible at that moment; Chrome keeps timers of a
  recently hidden tab running at about 1 s resolution for the first 5 minutes (Chrome documentation on
  timer throttling, not checked here; C6), so the 3 s send also works after minimizing the browser.
- Closed tabs (orphans): every tab, at load and every 60 s, looks for outboxes whose tab is not in
  `GM_getTabs` and whose last write is older than 30 s (age guard against `GM_getTabs` lag; tune after C3).
  It sends them and deletes them after the server confirms. The owner is gone, so this hands ownership
  over; two tabs adopting the same orphan send twice (harmless) and both delete (harmless).
- Closing the active tab within 3 s of a change: `pagehide` send (best effort); otherwise any other open
  tab adopts its outbox within about a minute; if it was the last tab, it is sent when the browser opens
  next (status line and leave prompt warn about this case).
- Polling (optional): only a visible tab pulls every 60 s and writes `cache`; no repaint; status shows
  `last sync 14:05, new data 13:58`. With no visible tab nothing polls; nobody is looking. This is the
  only leader-like role.
- Page load in any tab: view = `cache` plus all outboxes; `pull(cursor)` once and apply to this page.
Trade-offs:
| Simplification | Gives | Costs |
| --- | --- | --- |
| Pull only at load | No leader, no timers, no notices, no extra reloads | Long-open tabs show older data until their next reload |
| Each load pulls since `cursor` (shared `cache`) | Always current at load; tiny requests | One request per page load (unlimited on the free plan); `pull(0)` per load instead would be about 200 KB each and could exceed 5 GB a month |
| Each tab sends its own, debounced | No shared write queue, no leader | Up to about 10-60 s unsent per tab |
| Outbox kept as backup | Nothing lost on close, crash, or offline; view complete while offline | One local write per change; orphan adoption step |
| `beforeunload` while unsent | Reduces "closed before sending" and the PC-switch risk | Generic dialog only, needs a prior click on the page, also on navigation away; prompting when a whole window closes is unverified |
Findings 2026-11-24 (Tampermonkey documentation, documentation.php; not yet tried in Chrome):
- Storage (`GM_setValue` etc.) is per script, shared by every tab on every matched site, and survives
  closing the browser. `GM_listValues` lists all keys of the script. No compare-and-set exists.
- `GM_addValueChangeListener(key, cb)` fires in other tabs when a key changes (`remote` = true).
- `GM_getTab`/`GM_saveTab`/`GM_getTabs`: a per-tab object that lives while the tab is open, and the list
  of those objects for all open tabs. Could replace the `alive` heartbeat (an outbox whose tab is not in
  `GM_getTabs` is orphaned) and pick one leader tab (oldest open) to pull and adopt orphans. Two leaders
  during a tab open/close are harmless under the single-writer rule.
- Message Passing (Tampermonkey 5.6+): `window.postMessage(data, 'tampermonkey:*')` broadcasts to the
  script in all tabs; best-effort, dropped if a tab is not listening. Usable for "reload" notices, not
  for locking.
- Browser alternatives ruled out: `navigator.locks`, IndexedDB, and local SQLite (WASM) are per site, so
  our 4 sites would get 4 separate copies; a shared hidden iframe is split per top-level site by
  Chrome's storage partitioning.
- TODO **high**: verify in Chrome before implementation: `GM_getTabs` across sites, storage visibility
  delay between tabs, `beforeunload` dialog on tab close and on window close, `pagehide` send.

### Chrome checks (planned 2026-11-26; run before implementation)

Setup: a throwaway test userscript (not the highlighter) with `@match` on the 4 sites, the grants
under test, and a status box on each page showing its measurements; a small local Node HTTP server on
localhost as the request target (`@connect localhost`), logging each request with its arrival time. No
Supabase or third-party service needed. Files in `.agent-tmp\userscripts\runs\<run-id>\`. The user runs the
steps in Chrome with Tampermonkey; results are copied from the status boxes and the server log.

| # | Check | Steps | Pass / decision |
| --- | --- | --- | --- |
| C1 | Storage shared across sites and its delay (R15) | Tab on Buyee writes a counter with a timestamp every 200 ms; tab on eBay reads it every 50 ms and via `GM_addValueChangeListener` | Every value appears in the other tab; record delay (median, max). Decides how fresh `cache` and outbox reads are |
| C2 | `GM_listValues` sees other tabs' keys | Tab A creates `outbox_test_<n>` keys; tab B lists them | New keys visible in B; record delay |
| C3 | `GM_getTabs` across sites | Open tabs on 4 sites, each `GM_saveTab`; list from each tab; close one; restart the browser with restored tabs | All open tabs listed in each tab; closed tab disappears (record delay); after restart old entries gone. Decides the orphan guard |
| C4 | Leave prompt | Set "unsent" after a click; close the tab; close a window with 3 tabs; reload; navigate; repeat without a click on the page | Record where Chrome shows the dialog. Decides whether the prompt is worth keeping |
| C5 | Send on close | On `pagehide`, `GM_xmlhttpRequest` to the local server; close tab, close window, quit Chrome, navigate | Record which requests arrive. Decides whether "send on close" can be relied on |
| C6 | Timers in background tabs | `setInterval` 60 s and 3 s in a hidden tab for 15 min | Record actual intervals. Decides the poll and send timing for hidden tabs |
| C7 | Response details through Tampermonkey | Local server returns JSON with a `Date` header, a `null` body, and a slow 35 s reply | `Date` readable in `responseHeaders`; null parsed; `timeout` fires at 30 s (D17, D30) |
| C8 | Back/forward cache | Navigate away and back on each site | Record whether the script runs again or the page is restored (`pageshow` persisted) |
| C9 | Storage speed at real size | Write and read a 7,000-item `cache` (about 200 KB) and a 35,000-item one | Record times; must stay well under the 300 ms first scan |

Kit built 2026-11-26 in the repo's git-ignored `.agent-tmp\chrome-checks\`: `server.mjs` (local endpoint, writes
`results.jsonl`) and `chrome-checks.user.js` (panel with buttons for C1, C2, C4, C6, C7, C9; C3, C5, C8 run
automatically). Moved to `tools/chrome-checks/` and published (commit f80dc25).

Results 2026-11-26 (one PC, Chrome, 4 sites, `results.jsonl` 312 rows; all checks done):
| # | Result | Consequence |
| --- | --- | --- |
| C1 | A write is delivered to other tabs' change listeners in 2-11 ms median, at most about 75 ms, also in hidden tabs | R15 closed: cross-tab storage is effectively immediate |
| C2 | New keys show up in other tabs' `GM_listValues` after about 0.9 s in hidden tabs, 25-43 s when minimized | The delay is the hidden-tab timer, not storage |
| C3 | Tab list updates within about 1 s; reload keeps the tab id (9 of 23 starts reused it); after a browser restart all ids are new | Orphan guard works; a reloaded tab keeps owning its outbox |
| C4 | Leave dialog appeared on tab close, window close, reload, navigation (user) | D46 |
| C5 | Requests from `pagehide`: 0 arrived. From `beforeunload`: arrived (9 of 9 armed, 21 total). From `visibilitychange` to hidden: arrived (24). Storage writes in `pagehide`: all 29 found later | Do not rely on `pagehide` requests; send when the tab becomes hidden; storage written at change time is safe |
| C6 | Minimized: a 3 s timer fired with gaps of 25 and 44 s after 1-2 minutes and once a minute from minute 3; a 60 s timer after 47-73 s | The 3 s send delay does not hold in hidden tabs; send on hide instead |
| C7 | `Date` header readable in `responseHeaders` (whole seconds; local clock 194 ms ahead of it); body `null` parses to null; a 30 s `timeout` fired after 30.2 s | Clock check (D17) and timeout (D30) work as designed |
| C9 | Cache of 7,000 items (327 KB JSON): write 11-22 ms, read 17-20 ms; 35,000 items (1.6 MB): write 59-71 ms, read 68-83 ms; round trip intact | Fast enough for page load; the earlier 200 KB estimate was low |
| C8 | No page restored from the back/forward cache (22 `pageshow` incl. Back navigation, none persisted) | Restored-page resends are not a practical case |
| Requests | Median transit through Tampermonkey to localhost about 130 ms | |

Results 2026-11-27, C10 (script 0.3, run `lkm6pt`, 3 tabs: buyee.jp visible, neokyo.com and zenmarket.jp
hidden; 4 more open tabs still ran an older script without C10 and did not take part):
| Part | Result | Consequence |
| --- | --- | --- |
| Own keys (one writer per key) | 3,264 writes (visible tab 2,994; hidden tabs 211 and 59, throttled to about 1 per second), 0 values went backwards | Single-writer rule holds: writes to different keys never erase each other |
| Shared key, read-modify-write every 20-80 ms | 1,063 appends, 1,025 stored, 38 lost (3.6 %) | Lost updates are real on a key with several writers |
| Cache-like merges into a 1 MB key on a ping every 3 s | 60 merges (20 per tab, hidden tabs too), 600 entries, 200 stored, 400 lost (67 %); all 20,000 base entries kept | When a signal makes every tab merge at once, usually only one tab's merge survives. Confirms task 19 and D60 (one cache writer). Hidden tabs got every ping |

C11 (script 0.3, run `in7nqo`, 2026-11-28, 12 min; buyee.jp tab `tgb8hy` visible and the starter, 4 other tabs hidden 12-13 min; the starter asked 36 times, once per 20 s; the starter polls every 0.5 s, so delays below include up to 0.5 s of polling):
| Part | Result | Consequence |
| --- | --- | --- |
| Tabs still listed in `GM_getTabs` at the end | 5 of 5; none listed but silent | No tab was frozen or discarded in 12 min (one window, tabs hidden by switching) |
| A hidden tab gets the request | Change listener fired after median 3-48 ms, at most 171 ms; the same after more than 5 min hidden (22-25 requests per tab, at most 171 ms) | A hidden writer hears a pull request at once; listeners are not throttled |
| A hidden tab answers after a real request to the log server | 36/36, 36/36, 36/36 and 32/36 answered, all `ok`; total time median 620-660 ms, at most 1.2 s (one answer took 9.9 s) | Hidden tabs can make the pull request. 4 requests got no answer from one tab; cause not found (listener not fired or the request callback never ran); the per-answer detail was not logged |
| A hidden tab's 10 s timer | After 5 min hidden: 3 of 4 tabs ran once per 60 s (median 59.9-60 s, at most 68.8 s); 1 tab kept 10 s (95th percentile 10.5 s); cause unknown | Timer work in hidden tabs (retries, adoption check, periodic pull) can be a minute late; work started by a change listener is not |
| A heartbeat in the tab object reaches the starter | Median 405-414 ms, 95th percentile at most 927 ms, at most 1.02 s (including up to 0.5 s of polling); the same as for a plain key (399-406 ms) | The most recently used tab rank (D60) is stale by at most about 1 s |

Not covered: the browser minimized, the PC asleep, more than 12 min.

Design adjustments from the results (confirmed 2026-11-26 as D47):
- Send the own outbox immediately when the tab becomes hidden (`visibilitychange`), in addition to 3 s
  after the last change; try again in `beforeunload`; drop the `pagehide` send.
- Timers in hidden tabs (orphan adoption, retries) run late; acceptable, since changes come from visible
  tabs and adoption also runs at every page load.

### Simulation (2026-11-26)

`files\sqltest\sim.mjs` (session folder): deterministic, seeded discrete-event simulation. Server = this
section's SQL in PGlite with a virtual clock (`now()` replaced by `sim_now()`). Clients = 2 PCs x 2
browsers x up to 6 tabs following D43, with Tampermonkey storage modelled per tab with delivery delay
(R15), `GM_getTabs` lag, lost responses (3 %), offline periods, minimize, reload, close tab, close and
reopen browser, `pagehide` sends (50 %), throttled hidden-tab timers. Checks: during the run, every
page load shows what its browser saw (I5); after a quiet phase, no outbox left (Q1), no encounter lost
on the server (Q2), every browser equals the server (Q3), marks follow cause and effect (Q4: if every
click on an item is in the causal chain of the last click, the last click wins).
Not modelled: purge over days, snapshots and restore, file import, clock skew, sign-in and token
refresh, truly concurrent server transactions (PGlite has one connection).

Findings:
- F1 **high** (plan SQL bug): `set_mark` drops a click when the item's `changed` is above `base`, but
  `push_seen` also raises `changed`; scrolling past an item, then clicking it, loses the click silently.
  About 25 lost clicks per simulated 2 hours. Candidate fix (sim policy `origin`): separate
  `mark_changed` and `mark_origin` columns; drop only if another browser changed the mark after `base`;
  send only the last mark per item from one outbox. With it: 1 lost sequential mark in 5 seeds without
  F2's fix, none with it.
- F1 fixed 2026-11-26 in `supabase/schema.sql` (D50): `sync_item.mark_changed`, compared with `base`;
  restore_snapshot raises it only when a mark changes. Tests: F1 scenario and a late resend after a
  restore; a mutation of the restore rule is caught. The plan section's SQL is now older than the repo file.
- F2 **medium**: an offline page load shows an older seen time (never a missing item so far) because a
  tab's own confirmed sends leave its outbox but only pulls write the cache. Candidate fix (`cacheOwn`):
  also merge confirmed sends into the cache. Reduced from 69 to 12 cases in 5 seeds; the remaining
  cases are not yet explained.
- F3 (simulator bug, fixed): a reload left the tab id marked open when the browser closed within 500 ms,
  so its outbox was never adopted. Real `GM_getTabs` drops closed tabs (check C3).
- F4 (simulator bug, fixed): after a reload the driver could act on the dead old tab instance and reload
  it again, creating two live instances of one tab id; both wrote its outbox and one erased the other's
  entry (found by tracing `/k186`, seed 2).
- F5 **noted, not analysed**: same browser, tab A marks hide, tab B (whose view showed A's mark) marks
  show; final hide (seed 1, policy `origin`). Likely A's outbox was adopted and sent after B's click, and
  the same-origin exemption lets the older click win. Rare.
- F6 **noted, not analysed**: a load 7 s after an encounter in the same browser, pull succeeded, item
  missing from the view (seed 9, `cacheOwn` off). Rerun after the F4 fix before analysing.
- Longer simulation runs are done separately from implementation (user, 2026-11-26).
- Next (user, 2026-11-26): unblock implementation: Chrome checks, then the test harness, then the sync code.
- 2026-11-26: Chrome checks C1-C9 run by the user (results above; D46, D47). Harness step 1: SQL moved
  unchanged to `supabase/schema.sql` (D44; F1 not yet fixed), `package.json` with PGlite 0.5.16 and
  `npm test` (D45), `tests/sql.test.mjs` (18 tests, reads the repo file). Full suite: 126 tests, 119
  pass, 7 pre-existing item-links failures. Next: client harness (fake GM storage with delay, tabs,
  network on PGlite) and scenario tests, then the sync module.

Next: explain F2 remainder and F3; then move the sync logic into a module of the userscript that the
simulator drives directly (fake GM functions and network), so the simulation tests the real code.

### Scenario tests (proposed 2026-11-26; primary suite, the random simulation is additional)

Same harness as the simulation (real SQL in PGlite, virtual clock, fake GM storage, tabs, network),
but each scenario is a scripted timeline with exact expected state of the server and of every browser
at named checkpoints. Small scenarios also run in "all orders" mode: every ordering of their few
concurrent events (request arrivals, responses, storage deliveries, tab close) is enumerated, which
covers races exhaustively for that scenario.

| Tier | Scenarios (each with expected server and browser state) |
| --- | --- |
| S1 one tab | encounter, send after 3 s, reload shows it; steady scrolling sends by 15 s; mark, unmark, re-mark; lost response then retry; offline encounters then offline reload still hides them; reload during a send |
| S2 tabs, one browser | encounter in A, B loads and shows it; mark in A, B (loaded earlier) marks the same item; close A within 3 s with `pagehide` failing, B adopts; close all tabs with unsent entries, reopen browser sends them; storage delay between tabs; two tabs adopt the same orphan |
| S3 two browsers, one PC | A marks, B loads and shows it; both mark the same item concurrently (either result, both browsers agree after reload) |
| S4 two PCs | PC1 closes with unsent entries, PC2 does not see them, status on PC1 says "not sent"; PC1 offline for 2 days then sends; mark on PC1, unmark on PC2, re-mark on PC1 in sequence; a stale orphan sent days later does not undo a newer change |
| S5 server | server reset (cursor goes backwards) stops and asks; project paused for a day; purge at 7 and 180 days with pending outbox entries (P11); server errors (5xx) as opposed to network loss; a batch where the push succeeds and a mark fails; an outage of several days during which items reach their purge age; session token expiring during an outage |
| S6 send all | "Send all" with entries in several open tabs (hidden ones included) and in a closed tab's outbox: all reach the server, every outbox empties, status turns "All sent"; same while offline: status stays "not sent", nothing lost |

How the random simulation finds bugs: it has no expected output per run. It checks properties that
must hold after any history (I5, Q1-Q4). A broken property is a bug, reported with seed, time, and
details; the seed replays the identical run with a trace; the failing history is then reduced by hand
to a minimal scripted scenario and added to the table above. The checker itself is verified by
mutation: deliberate bugs injected into the client logic must each be reported (as done for the SQL).

### Problem list (frozen 2026-11-24) checked against the per-record design

Status: SQL = covered by `perrecord.test.mjs`; client = needs a client test in the listed task; design =
removed by the design itself; open = not solved.

| # | Problem | Per-record answer | Status |
| --- | --- | --- | --- |
| P1 | Whole list moved every sync; 15 GB a month at 1/min (R14) | Pull returns only changes; idle pull is bytes | SQL (pull since cursor, idle pull) |
| P2 | Client-side merge on storage without transactions | Server applies each change atomically; local keys single-writer | SQL + client (task 7: two tabs) |
| P3 | Removals do not sync | Unmark = `set_mark(null)`, pulled like any change | SQL (unmark seen by a later pull) |
| P4 | Removal machinery (per-mark times, `unhidden`, queues) | Not needed | design |
| P5 | Batch in flight lost on retry (R1) | No batches; outbox entries leave only after confirmation | client (task 7: failure then retry) |
| P6 | Tabs overwrite each other's batch (R2) | One outbox per tab, single writer | client (task 7) |
| P7 | First sync discards marks (D36, R5) | No first-sync rule; outbox entries are sent like any other | design + client (new browser) |
| P8 | Server data loss spreads to all browsers | Server cursor lower than local cursor: stop and ask | SQL (reset detection) + client |
| P9 | False alarm on a new empty project, undefined recovery (R8, R10) | New project: cursor 0 equals local 0, no alarm. Recovery: "Upload everything again" = full `push_seen` and `set_mark` without `base`; "Start from server" = clear cache, `pull(0)` | client (task 7) |
| P10 | Mark precedence on restores undefined (R9) | Restore = `set_mark` per changed key; cloud restore merges with snapshot marks | SQL (restore) + client (task 8) |
| P11 | Pending revives expired marks (R6) | Outbox entries obey the same purge windows (7 days, 180 for `hide`): older entries are dropped before sending | client (task 7: old outbox entry dropped) |
| P12 | Clash retries | No row-wide revision; no clashes | design |
| P13 | New fields enlarge every sync | New columns, changes only | design |
| P14 | Encounter newer time overwritten by older (R4) | Larger time wins on the server; outbox single-writer | SQL (push keeps larger) |
| P15 | Token refresh race between tabs (R11) | Refresh only in the loop; on failure reread the session before asking for the password | client (task 7) |
| P16 | Per-tab caching of Tampermonkey storage (R15) | Correctness does not depend on it | verify in Chrome (task 10) |
| P17 | Late resend undoes a newer change (closed or restored tab) | `base` on `set_mark` | SQL (resend with old base, base boundary) |
| P18 | Same item changed in two browsers between syncs | Server order wins (later call) | design, documented |
| P19 | Browser offline more than 6 days or new | `pull(0)`; local purge drops what the server purged | client (task 7) |
| P20 | Save verification compares nested maps by reference (R3) | `cache` and outboxes need structural verification | client (task 2) |
| P21 | Helpers assume the flat registry (R7) | Migrate them | client (task 2) |
| P22 | Real-project transport unverified (R12) | Real-project check through the userscript | task 6 |
| P23 | Two writers at exactly the same moment | Per-user row lock in `sync_next_change` | real project only (task 6); PGlite has one connection |
### Server

```sql
create table public.sync_user (
  user_id     uuid primary key references auth.users on delete cascade,
  last_change bigint not null default 0
);
create table public.sync_item (
  user_id uuid    not null references auth.users on delete cascade,
  key     text    not null check (key ~ '^[a-z0-9]{0,20}/[a-zA-Z0-9_:-]{1,100}$'),
  seen_at integer not null,                                  -- minutes since epoch (D6)
  mark    text    check (mark ~ '^[a-z]{1,20}$'),            -- 'hide', 'show', null = unmarked
  changed bigint  not null,                                  -- change number of the last change
  primary key (user_id, key)
);
create index sync_item_changed on public.sync_item (user_id, changed);
alter table public.sync_user enable row level security;      -- no policies: direct access denied
alter table public.sync_item enable row level security;
revoke all on public.sync_user, public.sync_item from anon, authenticated;

-- Next change number for the caller. Updating the caller's sync_user row locks it until the calling
-- transaction commits, so one user's writes run one after another and their change numbers become
-- visible in increasing order. A pull therefore never skips a number that commits later.
create function public.sync_next_change() returns bigint
language plpgsql security definer set search_path = '' as $$
declare n bigint;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into public.sync_user (user_id) values (auth.uid()) on conflict (user_id) do nothing;
  update public.sync_user set last_change = last_change + 1 where user_id = auth.uid()
  returning last_change into n;
  return n;
end $$;

-- Same rule as the client purge (D2, D7, D8): 7 days, 180 for hide-marked items.
create function public.sync_purge() returns void
language sql security definer set search_path = '' as $$
  delete from public.sync_item i
  where i.user_id = auth.uid()
    and i.seen_at < floor(extract(epoch from now()) / 60)::integer
                    - (case when i.mark = 'hide' then 180 else 7 end) * 1440;
$$;

-- Encounters: { "<key>": <minutes>, ... }. Keeps the larger time; unchanged rows keep their number,
-- so resending is harmless. Returns the change number used.
create function public.push_seen(entries jsonb) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  n       bigint;
  now_min bigint := floor(extract(epoch from now()) / 60);
  bad     text;
begin
  if jsonb_typeof(entries) is distinct from 'object' then raise exception 'entries must be an object'; end if;
  select e.key into bad from jsonb_each(entries) e
  where jsonb_typeof(e.value) <> 'number' or (e.value #>> '{}') !~ '^[0-9]{1,12}$'
     or (e.value #>> '{}')::bigint not between 26297280 and now_min + 10
  limit 1;
  if bad is not null then raise exception 'invalid seen time for %', bad; end if;
  n := public.sync_next_change();
  insert into public.sync_item as i (user_id, key, seen_at, changed)
  select auth.uid(), e.key, (e.value #>> '{}')::integer, n from jsonb_each(entries) e
  on conflict (user_id, key) do update set seen_at = excluded.seen_at, changed = excluded.changed
  where excluded.seen_at > i.seen_at;
  perform public.sync_purge();
  return n;
end $$;

-- One click: sets or clears a mark. Also counts as an encounter (seen_at = now), so an unmarked row
-- lives at least 7 more days and other browsers can still pull the unmark. base (optional) is the
-- cursor the clicking tab had pulled; a resend is dropped if the item changed after it, so a late
-- resend never undoes a newer change. Returns null if dropped or the item already had that mark.
create function public.set_mark(item_key text, new_mark text, base bigint default null) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  n       bigint;
  now_min integer := floor(extract(epoch from now()) / 60);
begin
  if new_mark is not null and new_mark !~ '^[a-z]{1,20}$' then raise exception 'invalid mark'; end if;
  n := public.sync_next_change();
  if exists (select 1 from public.sync_item i
             where i.user_id = auth.uid() and i.key = item_key
               and (i.mark is not distinct from new_mark or i.changed > base)) then
    return null;
  end if;
  insert into public.sync_item as i (user_id, key, seen_at, mark, changed)
  values (auth.uid(), item_key, now_min, new_mark, n)
  on conflict (user_id, key) do update
    set mark = excluded.mark, seen_at = greatest(i.seen_at, excluded.seen_at), changed = excluded.changed;
  return n;
end $$;

-- Changes since a change number: { "cursor": N, "items": { "<key>": { "s": minutes, "m": mark } },
-- "db_bytes": size }. One statement, so cursor and items come from the same snapshot.
create function public.pull(since bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  perform public.sync_take_snapshot();
  select jsonb_build_object(
           'cursor', coalesce((select u.last_change from public.sync_user u where u.user_id = auth.uid()), 0),
           'items', coalesce(jsonb_object_agg(i.key, jsonb_build_object('s', i.seen_at, 'm', i.mark)), '{}'::jsonb),
           'db_bytes', pg_database_size(current_database()))
    into result
  from public.sync_item i
  where i.user_id = auth.uid() and i.changed > since;
  return result;
end $$;

revoke execute on function public.sync_next_change(), public.sync_purge() from public, anon, authenticated;
revoke execute on function public.push_seen(jsonb), public.set_mark(text, text, bigint), public.pull(bigint) from public, anon;
grant execute on function public.push_seen(jsonb), public.set_mark(text, text, bigint), public.pull(bigint) to authenticated;
```

Backups (decided 2026-11-24, D41): both server snapshots and backup files.

```sql
-- Daily server snapshot of the caller's items, the last 2 days kept (same idea as D18).
create table public.sync_snapshot (
  user_id uuid  not null references auth.users on delete cascade,
  day     date  not null,
  items   jsonb not null,                                    -- { "<key>": { "s": minutes, "m": mark } }
  primary key (user_id, day)
);
alter table public.sync_snapshot enable row level security;
revoke all on public.sync_snapshot from anon, authenticated;

-- Called by pull. The first pull of a day copies the state before that day's changes. Only the newest
-- 2 snapshots are kept, so a long pause does not delete the last good copy.
create function public.sync_take_snapshot() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.sync_snapshot s where s.user_id = auth.uid() and s.day = current_date) then
    return;
  end if;
  insert into public.sync_snapshot (user_id, day, items)
  select auth.uid(), current_date,
         coalesce(jsonb_object_agg(i.key, jsonb_build_object('s', i.seen_at, 'm', i.mark)), '{}'::jsonb)
  from public.sync_item i where i.user_id = auth.uid()
  on conflict (user_id, day) do nothing;
  delete from public.sync_snapshot s
  where s.user_id = auth.uid()
    and s.day not in (select s2.day from public.sync_snapshot s2
                      where s2.user_id = auth.uid() order by s2.day desc limit 2);
end $$;

-- Lists the caller's snapshots; items only when asked (for "Download cloud backup").
create function public.snapshots(with_items boolean default false)
returns table (day date, item_count integer, items jsonb)
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  return query
    select s.day, (select count(*)::integer from jsonb_object_keys(s.items)),
           case when with_items then s.items end
    from public.sync_snapshot s where s.user_id = auth.uid() order by s.day desc;
end $$;

-- Restores a snapshot by merging: seen times keep the larger value, marks are set to the
-- snapshot's. Items added after the snapshot stay. Changed rows get a new change number, so every
-- browser pulls the result. Returns that number.
create function public.restore_snapshot(snapshot_day date) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  n    bigint;
  snap jsonb;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select s.items into snap from public.sync_snapshot s where s.user_id = auth.uid() and s.day = snapshot_day;
  if snap is null then raise exception 'no snapshot for %', snapshot_day; end if;
  n := public.sync_next_change();
  insert into public.sync_item as i (user_id, key, seen_at, mark, changed)
  select auth.uid(), e.key, (e.value ->> 's')::integer, e.value ->> 'm', n from jsonb_each(snap) e
  on conflict (user_id, key) do update
    set seen_at = greatest(i.seen_at, excluded.seen_at), mark = excluded.mark, changed = excluded.changed
  where excluded.seen_at > i.seen_at or i.mark is distinct from excluded.mark;
  return n;
end $$;

revoke execute on function public.sync_take_snapshot() from public, anon, authenticated;
revoke execute on function public.snapshots(boolean), public.restore_snapshot(date) from public, anon;
grant execute on function public.snapshots(boolean), public.restore_snapshot(date) to authenticated;
```

`pull` calls `perform public.sync_take_snapshot();` before its select (see pull above).

Backup files (existing Back up / Restore / Merge buttons, format version 2 = the local cache value):
- Back up data: downloads the local cache. Panel Sync group adds "Download cloud backup" (a snapshot
  from `snapshots(true)` saved in the same file format).
- Merge data from a file: `push_seen` with the file's times; `set_mark` only for file marks on keys
  that are unmarked locally.
- Restore data from a file: local cache replaced; `push_seen` with the file's times; `set_mark` for
  every key whose mark differs from the file (including `null` for local marks missing from the file).
  Server items missing from the file are not deleted (deleted `seen` IDs do not sync, accepted).
- Restore from cloud backup: `restore_snapshot(day)`, then a normal pull.

`keep_alive` and `heartbeat` (D22) stay as in Supabase Design.

### Client

One stored value, written in one piece:
`{ "items": { "<key>": { "s": minutes, "m": mark, "u": 1 } }, "cursor": N, "pushedUpTo": minutes, "pulledAt": ms }`.
`u` marks a mark change not yet confirmed by the server.

Loop (Sync now, later every minute in the visible tab):
1. Push encounters: every item with `s >= pushedUpTo`, in chunks of at most 5,000; then
   `pushedUpTo = start time of this push minus 10 minutes` (overlap is harmless, D17 tolerance).
2. Retry marks: `set_mark` for every item with `u`; clear `u` on success.
3. Pull: `pull(cursor)`; for each row: `s` = max, `m` = server value unless the local item has `u`;
   store the new `cursor` and `pulledAt`.
4. Purge locally with the same rule as `sync_purge`.

Eye click: update the local item (card hides at once), call `set_mark` at once; on failure set `u` and
show a panel warning.

Special cases:
- Server cursor lower than the local cursor: server data was reset or restored. Stop and ask: "Upload
  everything again or start from the server?" (replaces D37).
- Last pull more than 6 days ago, or no cursor (new browser): `pull(0)` and replace local `m` values
  with the server's, except items with `u`. Rows the server purged meanwhile are dropped locally by
  the same purge rule. `pushedUpTo` starts at 0, so a new browser uploads its existing `seen` once.

Why tab races stop mattering: all server calls are repeatable (max time, same mark, same purge rule).
Data, `cursor`, and `pushedUpTo` are one value, so a stale overwrite by another tab also winds both
markers back and the next loop repeats that window. Remaining risk: a failed click whose `u` flag is
overwritten by another tab's stale write within the same minute; costs one mark to redo.

Example:

| Time | Browser A | Browser B | Server |
| --- | --- | --- | --- |
| 10:00 | sees `/x1`, pushes | | `/x1`, change 101 |
| 10:01 | | pulls since 100, gets `/x1` | |
| 10:02 | eye click, `set_mark('/x1','hide')` | | `/x1` = hide, change 102 |
| 10:03 | | pulls since 101, gets the mark | |
| 10:04 | | unmarks, `set_mark('/x1',null)` | change 103 |
| 10:05 | pulls since 102, gets the unmark | | |

### Compared with the snapshot design

| Replaced | Kept |
| --- | --- |
| Whole-registry upload, revision check, retries (D11 snapshot, D14) | Data format, keys, purge rules (D2-D8, D32) |
| Pending and sending slots, first-sync rule (D35, D36), R1, R2 | UI (D33, D34), limits, keep-alive (D22) |
| Revision-regression and mark-drop checks (D37), R8, R10 | Sign-in (D20), single user (D39), PGlite tests (D40) |
| In-database backup rotation (D18, D25), R9 for cloud slots | Backup files and reminder (D19) |
| Download traffic problem (R14): an idle pull is a few hundred bytes | Local multi-tab fix for `seen` saves (D15, R4) |

Open with this design: whether R15 (Tampermonkey cross-tab read freshness) still matters (only for
the `u` flag case).

Tests: `files\sqltest\perrecord.test.mjs` in the session folder (D40 setup): 11 tests pass (push max
and resend, pull since cursor and idle pull, increasing change numbers, set_mark set/no-op/clear/create,
unmark seen by a later pull, validation, purge 7/180 days and per user, isolation, reset detection,
access denied, signed-in check). Mutation check: 13 deliberate SQL breakages each fail at least one
test. Not covered locally: genuinely concurrent writers (PGlite has one connection); check on the real
project (task 6). Snapshots (D41): 5 more tests (one snapshot per day, newest 2 kept per user, restore
merge visible to later pulls and leaving unchanged rows alone, missing day, access denied); 16 tests
pass; 8 deliberate snapshot breakages each fail a test. First upload of about 35,000 IDs in chunks of
5,000 accepted by the user (2026-11-24).

## Panel and Card UI (decided 2026-11-18, D33, D34)

Existing panel style (210 px shadow-DOM panel, `createButton`, `details`/`summary` groups) is reused.

```
Stored items: 6,812 (hide forever: 42)
Hidden on this page: 17 (forever: 2)
Next reload: 03:12                        <- existing; eBay: "Auto refresh: off"
Not yet saved: 3                          <- red, only while pending (existing)
<red warning lines, only while true:
  Last backup: N days ago / Sync failed: <reason>. Data here is safe. /
  Cloud data is invalid. Open Sync. / Clock is off by N minutes. Sync paused. /
  Hide-forever list over 20,000 IDs / Database over 400 MB of 500 MB>
[Show hidden items]
[Enable auto refresh]                     <- eBay search only (existing; always on elsewhere)
> Sync - last 14:05                       <- collapsed; title: "last HH:MM", "not set up", or red "failed"
    [Sync now]
    Signed in as x@y
    [Restore from cloud backup]
    [Download server data]                <- only when cloud data is invalid
    [Overwrite server with local data]    <- only after that download, with confirm
    > Setup                               <- collapsed
        Project URL / Publishable key / Email / Password
        [Sign in]  or  [Sign out]
> Locally                                 <- collapsed; manual operations only (was Manage data)
    [Back up data] [Restore data] [Merge data] [Fix invalid IDs]
[Move panel right]
```

Before setup the Sync group contains only Setup. The password field is cleared after sign-in (D20).

Card button: a crossed-eye icon as inline SVG (ASCII source), 22x22 px, top-right corner of every
listing card, tooltip "Hide forever". Click sets `marks[key] = "hide"` and refreshes `seen`, records the
pending change, and hides the card at once; it must not open the item (`preventDefault` and
`stopPropagation`; ZenMarket cards are links). Show hidden items shows seen cards in the existing red
dashed style and hide-marked cards in brown with the icon active; clicking the icon on a brown card
removes the mark and records a pending `none` (D10). No button on item detail pages.

## Limits (reviewed 2026-11-18)

Limits along the whole path, and whether we check them. "Unverified" means not confirmed in official
docs during planning.

| # | Layer | Limit | Reachable? | Handling |
| --- | --- | --- | --- | --- |
| 1 | ID length | None today (`ID_PATTERN` has no length) | Yes, through a bad page parse | Script refuses IDs over 100 characters (D28) |
| 2 | `hide` marks | Kept 180 days without an encounter (D7) | Only by a bug or very heavy marking | Panel warning above 20,000 `hide` marks (D29) |
| 3 | Tampermonkey storage | Chrome extension storage is 10 MB unless the extension has unlimited storage; Tampermonkey normally does (unverified) | No: at most about 1.5 MB, and 35,000 IDs work today | None |
| 4 | Request timeout | `GM_xmlhttpRequest` has no default timeout | Yes, a hung connection | 30 s timeout, counted as a sync failure (D30) |
| 5 | Supabase request and response size | Not documented | Unlikely: largest is about 0.9 MB, once | Confirm with the first upload during setup |
| 6 | Postgres query time | About 8 s for signed-in users, about 3 s for the anonymous key (unverified defaults) | No: single-row writes take milliseconds | None |
| 7 | Supabase login rate limits | Per IP per 5 minutes; exact numbers unverified | Not with manual sync; possible with automatic sync and retry bugs | Revisit with task 12 |
| 8 | Login tokens | Access token about 1 h; a refresh token works once (about 10 s grace) | Yes, two tabs refreshing together | Reread the stored session right before refreshing; reuse it if another tab already refreshed (D31) |
| 9 | Free plan download traffic | 5 GB per month | No: about 12,000 syncs | None |
| 10 | Free plan database size | 500 MB, including old row versions not yet cleaned up | No: about 0.6 MB per save, reclaimed by automatic cleanup | Panel warning above 400 MB (D27) |
| 11 | Pause after inactivity | 1 week | Covered | D22 |
| 12 | JSON and JavaScript numbers | Integers exact up to 2^53 | No: 8 digits until year 2160 | None |
| 13 | JavaScript string / `JSON.parse` | About 512 MB per string (V8) | No | None |
| 14 | `jsonb` | About 268 million keys per object, 256 MB per value | No | The 400 MB database warning comes first (D27) |
| 15 | `revision` (`bigint`) | 9.2 x 10^18 | No | None |

ID policy fit (2026-11-18): keys are `<market>/<id>` (D32) with an empty market for now; the ID part
stays as today: raw marketplace IDs, plus `ebay_<number>` for eBay.
Yahoo (about 10-11 characters), Mercari (12-22), PayPay Flea Market (about 10-25), ZenMarket `itemCode`
(may contain `:`), and eBay (about 17) all match `ID_PATTERN` and stay far below the 100-character cap
(D28). `marks` use the same key strings. Cross-marketplace collisions remain out of scope
([PLAN_UserscriptsIdentity.md](PLAN_UserscriptsIdentity.md)). Future path for that plan, not part of this
work: write `yahoo/...`, `mercari/...`, `ebay/...`; look up the qualified key first, then the
empty-market key; on a match write the qualified key. Unrefreshed empty-market `seen` entries purge
themselves within 7 days; matched marks move to the qualified key (as pending changes, D35).

## Test-First Rule

SQL (D40): a Node test runs every `sql` block of Supabase Design in PGlite with a Supabase emulation and
checks: empty row on first read, revision check (stale write returns `null`), shape and mark-value
checks (unknown lowercase values accepted), backup rotation (due, not due, `rotate = false`, shift to
`backup2`), backups returned only on request, per-user isolation, direct table access denied for
`anon` and `authenticated`, anonymous sync calls denied, no user refused, `keep_alive` with the
anonymous role. Prototype: session folder `files\sqltest\schema.test.mjs`; location in the repo is open.

Each implementation task starts by adding failing tests to `tests\userscripts.test.cjs`, then the code
that makes them pass. The highlighter harness already runs the script in `vm` with fake GM storage and
an overridable `Date.now`; add an `options.http` fake as `GM_xmlhttpRequest` that answers sign-in,
refresh, `sync_read`, and `sync_write` from an in-memory row, including conflict, invalid-data, expired
token, and network-error cases.

## Tasks

0. [TODO] **high** Resolve rubber-duck review findings (2026-11-18) in the design before task 2:
   - R1 D35: retries must reapply `sending`, then `pending`; capture `sending` once per sync.
   - R2 D35: tabs racing on the shared pending map and `sending` slot. Proposed: browser-wide sync lock
     key (one sync at a time) and per-tab pending keys collected by sync. Needs user decision.
   - R3 task 2: `saveVerified`/`writeVerified` compare top-level values with `!==`; nested `seen`/`marks`
     always fail verification. Verify maps entry by entry; first step of task 2.
   - R4 D15: unconfirmed writes must also requeue when stored time is lower, not only when missing.
   - R5 D36: marks made before the first sync are discarded. Proposed: eye button disabled until the
     browser's first sync. Needs user decision.
   - R6 D7, D35: purge must also drop pending and `sending` entries of purged keys.
   - R7 task 2: also migrate `sanitizeRegistry`, invalid-entry counting, Fix invalid IDs, and the
     detail-page "already present, return" path; test them.
   - R8 D37: drop the empty-row check (false alarm after first download of a new project); keep the
     revision-regression check and the mark-drop warning.
   - R9 D18, D35: define mark precedence: Restore takes the file's marks; Merge keeps local marks and
     adds file marks only for unmarked keys; cloud-backup restore takes the newer slot. Compute pending
     changes from the final result.
   - R10 D37: define Push local (all local mark differences become pending; next upload uses the
     server's current revision) and Accept server (clear pending and `sending`, adopt server, store its
     revision).
   - R11 D31: covered by the R2 lock; on refresh failure reread storage before asking for the password.
   - R12 D40, task 6: run the real-project check through the userscript transport with genuinely
     overlapping requests; check scalar revision, `null` conflict, `sync_read` array shape, `Date`
     header, headers, `@connect`.
   - R13: fix stale text (task 11 says removed hide marks do not sync; "Sync now" says the first sync
     uploads about 35,000 IDs; Restore described as max-merge).
1. [DONE] Confirm decisions with the user. Outcome (2026-11-17): option B (Supabase); purge after 7
   days; migration with today's timestamp approved, including the day-7 mass purge; add a manual
   hide-forever mark. Supabase project not yet created.
2. [TODO] **high** Local storage model (D52), test first, one commit per step:
   2.1 [DONE 2026-11-26] ID length cap (D28): IDs over 100 characters are refused when recorded,
       treated as invalid on import and in the stored-ID check (Fix invalid IDs), including legacy IDs
       whose fixed form is too long. Tests: 2 new. Key helpers moved to 2.2, where they are first used.
   2.2-2.5 [DONE 2026-11-26] Keys `/<id>`; own outbox per tab via `GM_getTab` (kept on reload) with
       `{ last, items: { key: { s } } }`, structural read-back check (R3); view = cache plus all outboxes,
       7/180-day purge, invalid times count as now; items hidden or shown at load refreshed once per
       visit; keys stored by other tabs after load tracked with `GM_addValueChangeListener` (framing
       and "already stored", not hiding); a remote deletion of the own outbox resets it; legacy
       registry copied once to `outbox_migrated` (old key kept); empty outboxes deleted at load (D53);
       existing tests moved to the new storage. Also done from task 5: backup version 2, version 1
       import at import time, merge into the own outbox, restore with snapshot `seen_items_previous`
       and removal of other outboxes, 60,000 cap per outbox (oldest first). Removed: Fix invalid IDs
       (D53), staging key and its tests. Tests: 11 new; full suite 137, 130 pass, 7 pre-existing.3. [DONE 2026-11-26] Crossed-eye "Hide forever" button on search cards (D34): click stores
   `{ s, m: "hide", mt }` in the own outbox, hides the card at once, does not open the item; with Show
   hidden items marked cards are brown and a click stores `m: "none"`; the latest click (`mt`) wins
   across outboxes of one browser; only the last of several clicks is stored; warning above 20,000
   marks (D29); no button on detail pages. Panel regrouping (D33) moves to task 7, where the Sync group
   gets content. Tests: 7 new.
4. [DONE 2026-11-26, obsolete] Local multi-tab fix (D15, R4): each tab writes only its own outbox (D52),
   so there is no shared key to overwrite.5. [TODO] **high** (Backup version 2, version 1 import, merge, restore done in 2.2.) Backup file version 2 with the new shape; version 1 import assigns now (falls out of
   validation). Restore and Merge turn mark differences into pending changes (D35). Backup reminder: panel line and "Back up now" button when the last download is over 1
   day old. Tests first. [Backup reminder DONE 2026-11-26, commit `2f01131`; the rest of task 5 was done in 2.2.]
6. [TODO] **medium** Supabase setup by the user following "One-time setup" (including the heartbeat SQL
   and the daily keep-alive task on Windows or Ubuntu; verify `heartbeat.at` updates). The SQL test
   (D40) must pass first. Then a short real-project check: direct table GET denied with the publishable
   key, sync calls without a token denied, `keep_alive` works, first upload of about 1 MB accepted. No
   second test user (D39). Needs the user; no script changes.
7. [DONE 2026-11-26, per-record design, D55-D56] Client sync in slices A-D, each test first with a mutation
   check, one commit each (`0e3cbe1`, `b955fe5`, `5a51e84`, `ccc828f`, `e6078b8`, `60a99af`): A sends the own
   outbox; B pull at load into `cache` and merge of confirmed sends; C1 adoption of closed tabs' outboxes
   with `base`, C2 send on hide and leave prompt, C3 status line and Send all; D setup and sign-in, Sync and
   Locally groups, clock check, database size warning. The snapshot-era items in the old text (Sync now
   flow, `sync_write` conflicts, sending slot, first-sync rule, revision checks) are obsolete (D42). Tests:
   about 50 new. Not verified in Chrome (task 10). The failure warning is the red status line.
8. [TODO] **medium** Invalid cloud data and backups (test first): stop with persistent error, Download
   server data, explicit Overwrite server (`rotate = false`), Restore from cloud backup
   (`sync_read(with_backups)`: `seen` merged into local, marks become pending changes, D35, then a normal
   sync).
9. [TODO] **medium** Full suite: all highlighter tests pass; the 7 item-links failures are
   pre-existing.
10. [TODO] **medium** Verify in Chrome on both browsers: migration, purge, merge or sync convergence,
    panel status. Back up Tampermonkey data on both browsers first.
11. [TODO] **low** Update README (Supabase setup steps: sign-up, project, SQL, user, script setup;
    day-7 mass purge; deletions and removed hide-forever marks do not sync; report bad data quickly)
    and bump the highlighter version; then ask about commit and push.
12a. [OBSOLETE 2026-11-26, D57] Purge by active days (D54): there is no automatic purge any more.
14. [DONE 2026-11-26, commit `2555221`] No automatic deletion (D57): client keeps every entry (read, cache,
    pulled rows, import), no 60,000 cap, version 2 restore and merge keep everything; `sync_purge` removed
    from `supabase/schema.sql`. Expiry and cap tests rewritten as "nothing is dropped" tests; real-export
    check still 37,103.
15. [TODO] **low** (not built, D62: the one-time migration is manual, task 22) Local first, connect later, switch database (user requirement 2026-11-26), test first:
    scenario tests on the fake server: (a) two browsers work offline for "weeks" (several tabs, closed
    tabs, marks), then each signs in to database 1: database 1 holds the union, each browser shows it;
    (b) one browser then signs in to an empty database 2: database 2 receives everything the browser
    knows, including items that are only in its cache; (c) going back to database 1 works the same way.
    Finding (code review 2026-11-26): (b) fails today: the cache is never sent (it holds server data
    only), and its cursor from database 1 is reused against database 2 (lower cursor: stops with
    "server was reset"; higher: silently skips changes). Proposed fix: the cache records which
    database it belongs to (URL plus a database id returned by `pull`); on a mismatch its items move to
    an outbox (sent like a closed tab's) and the cache restarts from `pull(0)`. Open: mark conflicts
    when histories meet (server wins via `base`, local wins, or latest click wins with a stored click time).
    Progress 2026-11-26: scenario tests written (commit `7a4852d`): (a) passes, so local first then
    connect already works by design; (b) and (c) fail as predicted and are marked `todo`. Fix waits
    for the mark-conflict decision.
17. [DONE 2026-11-26, commit `7b9586c`] Local Supabase stand-in (user request): `tools/supabase-local/server.mjs`
    (`npm run supabase-local`) serves `supabase/schema.sql` in PGlite over plain HTTP on 127.0.0.1:54321,
    reusing `tests/supabase-fake.mjs`; database and sessions are kept in `tools/supabase-local/data/`
    (git-ignored); switches `/__mock/status`, `/__mock/offline/on|off`. The setup form also accepts
    `http://127.0.0.1:<port>` and `http://localhost:<port>` (`@connect` added). Setup values: key
    `local-publishable-key`, email `me@example.com`, password `local-password`. Test: HTTP round trip
    and restart with data and sessions kept.
18. [DONE 2026-11-26, commit `9604e66`] Storage group in the panel (user request): closed by default, read
    only, reads storage only while open, one line per key (cache with cursor; outboxes as this tab, open
    tab or closed tab with items, marks and age), plus unwritten changes; refreshed with the panel.
19. [TODO] **medium** (paused, D62; step 2 not started, the tests and code stay as committed) The `cache` key has several writers (finding 2026-11-27): every tab writes it after a pull
    (`applyServerRows`) and after its own confirmed sends (`mergeConfirmed`), as read-modify-write. Two tabs
    merging at the same moment can drop one tab's merged items from the cache, while that tab has already
    removed them from its outbox: the items are then in neither until the next pull (they are on the server,
    with change numbers above the cache cursor, so the next pull repairs it; an offline page load in that
    window shows them as unseen). Same class of race as the 7.33 registry, limited to a repairable copy.
    Options to decide: (a) remove outbox entries only after the cache merge is read back; (b) per-tab caches
    or a per-tab "confirmed" list merged into the view like outboxes; (c) accept (document the window).
    Verify first with a Chrome stress check C10: two tabs write different keys rapidly for a minute (does any
    write get lost?) and two tabs merge into one key (how often is an update lost?).
    Write triggers and overlap (2026-11-27): pull at page load or sign-in; merge after an own send; merge
    after a closed tab's queue is sent; Restore. Overlap within ~0.2 s is likely on "please send" broadcasts
    (Send all, sign-in, 7.38 recovery) and at browser start with restored tabs; rare otherwise.
    Decided 2026-11-27: D60 (one cache writer, queued pull requests); supersedes options (a)-(c). Steps, test
    first: (1) run C10 and C11 in Chrome (check script 0.3); (2) tag confirmed outbox entries with the server
    change number (check what `push_seen`/`set_mark` return; extend `schema.sql` if needed), count only
    untagged ones as unsent, drop tagged ones once the cursor reaches them, remove `mergeConfirmed`;
    (3) writer = most recently used tab (last-shown time in the tab object), pull requests on own keys, the
    writer folds them into one pull and checks its rank before writing; (4) hand-over on close and on tab
    switch; (5) Restore via the writer. Tests: two and more fake tabs, broadcast and browser start, no cache
    entry lost; writer closes mid-pull; tab switch mid-pull (old writer drops its result); a tab opened in
    the background never becomes writer.
20. [TODO] **low** (paused, D62) Periodic pull (D43 planned 60 s, not built): today other browsers' changes arrive only
    on page load or sign-in.     With D60: the writer is normally the visible tab and pulls every 60 s while visible;
        when it becomes visible again after more than 60 s it pulls at once. Build with task 19.
21. [DONE 2026-11-27, commit `0b98bfc`] Highlighter 7.40 (D61): status line split into own and other
    queues, random 10-20 s retry (429: 60 s), send on the `online` event and at the end of a pause. Test
    first: 9 new or changed tests failed before, 216 tests / 213 pass / 0 fail / 3 todo after; mutation
    checks M1-M7 (no `online` listener, retry timer kept, 429 short, fixed delay, no please-send signal,
    no own send at pause end, own count = total) each failed the intended test. Harness: `scan` option
    `random`, fake server `failStatus`. Not checked in Chrome yet.
22. [TODO] **high** One-time manual migration to the real database (D62). Each step has its check:
    1. Back up both browsers: panel "Back up now" file, and a Tampermonkey data export. Check: the files
       exist and the item count in each file equals the count in the panel.
    2. Create the Supabase project per "One-time setup" (steps 1-3, 5) and run `supabase/schema.sql` (not
       the SQL in the Supabase Design section, superseded by D42). Check: `tests/sql.test.mjs` passes
       locally; in the dashboard `push_seen`, `set_mark`, `pull`, `keep_alive` exist.
    3. Real-project check, rewritten for the per-record functions (replaces the stale "Real-project check"
       text): a direct GET of `/rest/v1/sync_item` is denied; `push_seen`, `set_mark` and `pull` without a
       token are denied; `keep_alive` works without a token; sign-in works; one small `push_seen` then
       `pull(0)` returns it. Check: each call returns the expected status.
    4. [DONE 2026-11-28, script and tests; not yet run against the real project] Populate the real database
       from a backup file with a script, not a feature (user decision 2026-11-28, path C; replaces the
       paths A and B): `tools/populate-database/populate.mjs <backup.json> [--go]`, tests in
       `tests/populate-database.test.mjs` (7 tests against the local stand-in over HTTP; 9 mutation checks
       each failed the intended test). Without `--go` it signs in and only reads and compares (read-only);
       with `--go` it sends the items the server lacks or has with an older seen time, in chunks of 5,000,
       then reads again and prints OK or the differences. Marks are counted and not sent (user: drop them,
       redo by hand); invalid entries are skipped and counted; rerunning sends nothing. URL, key, email and
       password come from `SYNC_URL`, `SYNC_KEY`, `SYNC_EMAIL`, `SYNC_PASSWORD` or are asked for and never
       stored. Check on the real project: run without `--go` first (expect all items missing), then with
       `--go` (expect `OK`), then open a browser that had the stand-in cache: it needs its cache removed
       first (Restore of the same backup does that, or the stand-in cursor is rejected, task 15 finding).
       Facts 2026-11-28: the latest backup in Downloads (2026-11-27 14:34 local) holds 42,547 items and 0
       marks, so the write is 9 `push_seen` requests; take a fresh backup right before.
       Old cache and every other browser (D63, user decision 2026-11-28): reset the local data of every
       browser, including the one that used the local stand-in, then sign in to the real project. Reset =
       Sign out, then Restore an empty backup file (`{"format":"cross-market-seen-items-backup","version":2,
       "items":{}}`); by the code this deletes the cache and the other queues and leaves an empty own queue
       (not tested yet). Check: the Storage group shows no `cache` and an empty own queue. Items seen only in
       a browser and not in the backup file are dropped. Rule: changing a browser's database means its local
       data goes first.
    5. Every other PC or browser (D63): reset its local data as in step 4, sign in, check the counts. Fresh
       installs of the script need no reset.
    6. Update the stale README and plan text (task 11).
23. [TODO] **medium** Describe real daily use in one place (user question 2026-11-28: "real usage is
    described already, is it?"). Finding: the behaviour is spread over D43, D47, D48, D55, D56, D57, D61 and
    the Glossary; the "Client" section (Per-record Sync Design) is stale (it still describes the `u` flag,
    `pushedUpTo`, purge and a Sync-now loop). Write a short "Daily use" section with a worked day on two PCs
    (encounter, hide click, send after 3 s, send on hide, pull at load, status line, closed tab, offline,
    Send all), and mark the "Client" section superseded. Check: every step names the code that does it.
16. [DONE 2026-11-26, commit `df1e1bf`] Separate storage from page and sync code (D58 option A):
    `createStore(gm)` (cache, outboxes, view, record, flush, unsent entries, confirm, import and export,
    events `ready`, `ownChange`, `serverItems`) and `createSync(store, gm)` (session, send, pull, adopt,
    status, sign-in) contain no page code and no direct `GM_*` calls; the page uses only their interfaces
    plus `GM_*` for its own settings (panel side, eBay auto refresh, last backup time, legacy cleanup).
    Behaviour unchanged: the existing suite passed without edits; two new tests load only the factories
    (no document, no window) through the precedent source-replace hook.
12. [TODO] **future** Automatic sync: page load, every 5 minutes on search pages, after new saves (at
    most once a minute), with the shared `sync_last_at` key so tabs do not sync within 1 minute of each
    other.
13. [TODO] **future** Market-qualified keys in the client (D32; design decisions belong to
    [PLAN_UserscriptsIdentity.md](PLAN_UserscriptsIdentity.md)). Test first.
    1. Detect the market from the listing URL per the identity plan's route table: Buyee, Neokyo, and
       ZenMarket routes for Yahoo auction, Mercari, and Flea Market; eBay `/itm/`. Unknown routes keep
       the empty market.
    2. Write new items as `<market>/<id>`; eBay becomes `ebay/<number>` instead of `/ebay_<number>`.
    3. Look up the qualified key first, then the empty-market key (eBay: `/ebay_<number>`). On an
       empty-market match, write the qualified key. Do not touch the old `seen` entry; the 7-day purge
       retires it.
    4. `marks`: on an empty-market match, move the mark to the qualified key as pending changes (D35).
    5. Buyee recommendation cards are classified one by one; a list can mix markets.
    6. Mixed versions: an older client looks up only `/<id>`, so it treats an item stored only as
       `mercari/<id>` as new and adds `/<id>`. That is harmless (a duplicate that is purged after 7 days),
       but update both browsers together. No database change is needed.
    7. Decide when to drop the empty-market fallback: after 7 days for `seen`; keep it for `hide`.

## Devlog

Dated history; later entries may supersede earlier ones. The Decisions table is the current state.

- 2026-11-17: Ran the offline suite to set a baseline: 81 of 88 pass. The 7 failures are all
  Cross-Platform Item Links auction-check tests, unrelated to this work; recorded rather than fixed.
- 2026-11-17: The user scoped this work to manual browsing, separate from the collector. Weekly purge
  bounds the registry to roughly one week of items, which makes a single-row snapshot cheaper than the
  earlier per-record design; recommended option B with A as a zero-setup fallback.
- 2026-11-17: Reviewed how sync could clash or lose data with the user. Recorded the decisions in Sync
  Safety: tab dedupe, a cheap local multi-tab fix, 0-row update treated as conflict, invalid cloud data
  stops sync and needs an explicit overwrite, a cloud backup refreshed at most once a day, and timestamp
  validation with a 10-minute clock tolerance.
- 2026-11-17: Task 1 decided: option B (Supabase), 7-day purge, migration with today's timestamp
  approved, and a manual hide-forever mark added as task 3 (how to mark is still open).
- 2026-11-18: Hide-forever mark is a crossed button on each card; removed marks not syncing is
  accepted. Sync is a manual "Sync now" button for now, with automatic sync as future task 12. Synced
  IDs apply on reload. Login stores only the token. Supabase setup steps go in the README. The star
  feature is not in the repo and is out of scope. Backup: two-slot daily cloud copy managed by the
  script during sync, plus a panel reminder to download a backup file after 1 day. Planning complete.
- 2026-11-18: The user asked for technical design. Value format changed to one integer: minutes since
  epoch, `FOREVER = 99999999`, so max merge and purge need no special case. The separate migration step
  was dropped: validation turns legacy `"hide"` into now. Added Supabase Design (SQL, two RPC functions,
  requests, setup, security check) after checking the current Supabase docs. Backup rotation moved
  into the `sync_write` function so clients cannot write backup slots; pending user OK. Test first is
  now the rule for every task.
- 2026-11-18: Replaced the `FOREVER` sentinel with separate `forever` and `always` lists inside the
  registry; user added "show always" (dropped when purged). Minutes kept as the unit. Explained that
  `sync_write` is the normal save (revision check on every save) with backup rotation as a daily side
  effect; two cloud backups. Tasks 2, 3, and the SQL still mention the sentinel and need updating once
  the open questions (list conflict, show-always button) are settled. Database design is next.
- 2026-11-18: Lists renamed `hide` and `show`; an ID in both after a merge is removed from both; no UI
  for `show` yet. Size limits checked (Postgres field 1 GB, `jsonb` about 255 MB, Free plan 500 MB
  database and 5 GB egress per month, unlimited API requests, pause after 1 week inactive): one row
  holds everything (about 0.6 MB with both backups). No documented API request-size cap found; confirm
  with the first real upload (about 1 MB) during setup.
- 2026-11-18: Keep-alive against the 1-week pause: `heartbeat` table and `keep_alive()` RPC callable
  with the publishable key; daily pinger via Windows Task Scheduler (`Invoke-RestMethod`) with an
  Ubuntu systemd-timer equivalent (`curl`). Not the userscript and not GitHub Actions.
- 2026-11-18: Added the Decisions table (D1-D24, open O1-O2) as the single current list and corrected
  stale text (option B marked chosen, tab dedupe moved to future task 12, conflict described as a
  `null` `sync_write` result, Overwrite server uses `rotate = false`).
- 2026-11-18: O1 decided: rotation inside `sync_write` (D25). Database review (D26): server-side shape
  check, 5 MB limit, `backup2_at`; reset documentation not wanted. The empty row now starts in the new
  shape so it passes the check. Documented why concurrent writes cannot both succeed.
- 2026-11-18: Reviewed limits across browser, network, Supabase, and Postgres (Limits section). Found
  four unchecked but reachable ones (ID length, `hide` growth, request timeout, token refresh between
  tabs); proposals recorded as open item O3.
- 2026-11-18: O3 decided (D27-D31). The user prefers warnings to hard caps: removed the 5 MB rejection
  from `sync_write`; `sync_read` now returns `db_bytes` and the panel warns above 400 MB of the
  500 MB quota. Accepted the 100-character ID cap, the `hide` warning at 20,000, the 30 s timeout,
  and the session reread before refresh. Added them to tasks 2 and 7.
- 2026-11-18: User proposed market prefixes on every key, empty for now (D32): `<market>/<id>`, `/`
  separator. Lets the identity plan add markets later; the weekly purge retires empty-market entries.
- 2026-11-18: Panel and card UI decided (D33, D34): Sync and Locally groups, crossed-eye card button,
  brown hide-marked cards. The user wanted unmarking to sync but rejected per-mark timestamps. Chosen:
  hide marks expire after 180 days without an encounter (D7) and unmarking is an explicit operation
  recorded by the server in `unhidden` with server time (D10). Marks are sent too so a re-mark clears
  the record. `sync_write` now locks the row with `select ... for update` and takes `marks` and
  `unmarks`. Committed the plan before this round as `bdd010f`; a rubber-duck review of that
  commit is running.
- 2026-11-18: Replaced the server-recorded unmarks with a state map (user's idea). `hide`/`show` sets
  became `marks: { key: "hide" or "show" }`; the server's copy wins and each browser sends only its
  pending changes (D5, D9, D10). Challenged the design: added the sending slot (D35), first-sync
  download only (D36), revision regression and mark-drop checks (D37), unknown values kept (D38).
  SQL back to one statement; `unhidden`, `marks`/`unmarks` parameters, and the row lock removed;
  the shape check now validates mark values. Root cause of the detour: marks had been given the
  add-only union rule meant for observations.
- 2026-11-18: D36 kept, and the eye button ships with sync, so no marks exist before a first sync.
  Single user (D39): no account switching, no second test user. SQL test prototype with PGlite (D40): 9
  tests pass; a mutation check (8 deliberate SQL breakages) first missed a broken rotation copy, which
  led to computing `due` once in `sync_write` and checking `backup2`; now all 8 breakages fail a test.
  The rubber-duck review started at 14:45 was lost with the session restart; no findings were received.
- 2026-11-18: Rubber-duck review of the current plan: 13 findings, recorded as task 0 (R1-R13). Three
  blocking: retries lose `sending` (R1), tabs racing on pending/sending (R2), and `saveVerified`
  reference comparison failing on nested maps (R3, existing code).
- 2026-11-20: The snapshot design kept needing workarounds (R2 tab races, R14 traffic with automatic
  sync). Drafted the common per-record pattern as an alternative (open item O4): one row per item,
  change numbers serialized by a per-user row lock, `push_seen`/`set_mark`/`pull`, local storage as
  a cache. Unmarking counts as an encounter so the row outlives other browsers' pull interval. PGlite
  tests: 11 pass; the mutation check first missed a purge without the user filter, fixed by a
  cross-user purge assertion; now 13 of 13 breakages fail a test.
- 2026-11-24: Backups for the per-record design: both (D41). Added `sync_snapshot`, `snapshots`, and
  `restore_snapshot`; the snapshot is taken by the first pull of a day. Mutation check first missed a
  restore that renumbered unchanged rows (a full re-download for every browser); added an unchanged
  item to the restore test.
- 2026-11-24: User dropped the snapshot sync design (D42); its 12 problems listed in the plan. User asked
  for a multi-tab design without races, accepting that tabs only see new data after a reload: drafted
  one-writer-per-key rules with per-tab outboxes, a rebuildable cache, and conditional `set_mark` for
  resends from closed tabs (O5). SQL change for `base` not made yet.
- 2026-11-24: Froze the problem list (P1-P23) and checked each against the per-record design. Added
  `base` to `set_mark` test-first (failing test, then SQL); mutation check found the `>`/`>=` boundary
  untested, added an exact-boundary case. 17 tests pass. Generalized outbox entries to any operation.
- 2026-11-26: User simplified multi-tab: pull only at page load, each tab sends its own outbox 10 s after
  changes stop (cap 60 s), no leader, no notices, no extra reloads, `beforeunload` prompt while unsent,
  browser-wide status line. O5 rewritten as rev 2. Found the one non-repeat-safe step: deleting an
  adopted outbox; guarded by `GM_getTabs` plus 2-minute age.
- 2026-11-26: Planned Chrome checks C1-C9 (test userscript plus local Node server, no cloud). Proposed:
  3 s / 15 s send delay, cumulative "Send now" without deleting other outboxes, optional poll in the
  visible tab with a "new data" time in the status line.
- 2026-11-26: User: the visible tab polling is a leader. Rev 3: only the visible tab sends (all outboxes
  in one request) and polls; owners prune their own entries from an `acks` key, so other tabs never
  resend; closed tabs' outboxes go out with the leader's next send and are deleted once acked and absent
  from `GM_getTabs`. Hidden tabs send only as a 60 s fallback.
- 2026-11-26: User asked about a backgrounded or minimized browser and closing the leader tab. Rev 4:
  each tab sends its own outbox 3 s after its own last change (changes only come from a tab in use),
  so sending needs no leader, sequence numbers, or `acks`. Closed tabs' outboxes are adopted by any
  tab (`GM_getTabs` plus 30 s age). Visible tab only polls.
- 2026-11-28: Usability finding (user): moving to the real database is complicated. Every browser that
  ever pulled from another server (here the local stand-in) must be signed out, restored from its own
  backup (backup = cache plus queues merged) and signed in again, because the cache holds a cursor but no
  database identity. Without the Restore the pull either stops with "server was reset" (cursor higher) or
  silently skips changes (cursor lower or equal). Accepted because it happens once (D62); revisit task 15
  (database id, cache items moved to the queue on a database change) if a database switch happens again.
  Correction: each browser restores its own backup, not one shared file. Superseded the same day by D63:
  no per-browser Restore of a full backup; local data is reset and the server is the one source of truth.
