# Seen-Item Sync and Weekly Purge: Handoff Plan

Companions: [NOTE_Userscripts.md](NOTE_Userscripts.md) (implemented behavior, last full review at v7.24),
[NOTE_UserscriptsSync.md](NOTE_UserscriptsSync.md) (earlier sync design, superseded where it conflicts),
[NOTE_ItemCollector.md](NOTE_ItemCollector.md) (future collector system, separate track).
Date: 2026-11-17. Status (2026-11-29): sync client 7.42 built and tested locally (7.35 published); the real Supabase project is set up and its 12 checks pass; the real-database tests and the upload are next; see Handoff.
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
- **tab**: one open page where the script runs. **Tab id**: random id in the tab object (`seenOutboxId`,
  used only by the 7.42 queues). Tampermonkey documents the tab object only as "persistent as long as this
  tab is open"; treat tab ids as short-lived.
- **tab object**: Tampermonkey's per-tab value (`GM_getTab`/`GM_saveTab`); every tab can read all open
  tabs' objects with `GM_getTabs`.
- **open tab / closed tab**: in / not in `GM_getTabs`.
- **visible / hidden**: the page's `document.visibilityState`. **Throttled**: Chrome delays timers of
  hidden tabs (aligned to whole seconds; after 5 min hidden, to whole minutes). **Frozen / discarded**:
  Chrome stops a background tab's script entirely / unloads the tab to save memory. **Minimized**: the
  whole browser window is minimized; all its tabs are hidden and throttled harder (C6: a 60 s timer fired
  after 47-73 s).
- **focused tab**: the one visible document with `document.hasFocus()`; at most one exists. **Focus time**
  (`focusedAt`): when the tab last got focus, kept in its own tab object.
- **leader** (D67, D68): the focused script tab; when no script tab has focus, the open tab with the latest
  focus time. Every tab decides for itself. Only the leader sends, pulls, writes the cache and deletes
  batch keys.
- **write-once rule** (D67): a batch key is written once and never changed. The cache has one writer, the
  leader. Together they replace the 7.42 single-writer rule (one queue per tab).

Local store
- **batch key**: storage key `batch_<time>_<random>`, value `{ items }`: the new items of one scan, an eye
  click, a restored file, or a fold. Key = batch id; the item keys are inside the value (D67).
- **cache**: storage key `cache`: `{ cursor, database, items }`, the entries received from the server;
  written only by the leader.
- **cursor**: the highest change number the cache is complete up to.
- **view**: what the page shows: cache plus all batch keys merged (larger `s`; later click time wins).
- **unsent**: entries in batch keys. **Fold**: after a failed round the leader writes the entries of the
  batch keys it read as one new batch key, then deletes those keys.
- 7.42 terms (queue `outbox_<tab id>`, own, closed and migrated queue, `last`, `base`, pending): only in the
  section "7.42 as built".

Server
- **server**: the Supabase project, or the local stand-in. **Database**: the server's data; a database
  id (task 15) will tell two databases apart.
- **change number**: a number the server gives every change, rising by one per change for the user.
- **database id**: a random id the server gives its database once (table `sync_meta`, returned by `pull` as
  `database.id`). The cache stores it, so a browser can tell that its cache belongs to another database
  (D64). **Database mismatch**: the cache has a cursor above 0 and no id, or another id; sync is paused with
  a message until Reset local data.

Sending and pulling (done by the leader, D67, D68)
- **set up**: URL, publishable key and session are stored; without them nothing is sent. **Sign-in**:
  entering URL, publishable key, email and password in the Sync group; stores the session; the password is
  not kept.
- **round**: the leader lists and reads the batch keys, merges them in memory, sends them (`push_seen` in
  chunks of 5,000, `set_mark` per click with its click time), pulls, writes the cache, then deletes exactly
  the batch keys it read. **Confirmed**: the server answered OK for an entry.
- **pull**: ask the server for all changes after the cache cursor (`pull(since)`): rows other browsers
  changed and the rows this browser just sent (every server write gets a new change number). **Pull
  answer**: the rows plus the new cursor. Nothing is written until the answer arrives.
- **repeat-safe, order-independent** (I8): a server write whose repeat or late arrival changes nothing:
  `push_seen` keeps the larger seen time; `set_mark` keeps the later click time (D68).
- **retry**: a failed round is tried again by the leader after a random 10-20 s (HTTP 429: 60 s) or at the
  browser's `online` event. **Last error**: storage key `sync_last_error`, shown in the status line; deleted
  by the next successful round. **Pause**: `sync_paused`, set when the server clock is more than 10 min
  off; ends when a pull is within tolerance.
- 7.42 terms (adoption, adoption check, please-send signal, retry timer per tab, cache writer of D60): only
  in the section "7.42 as built".

Panel and tools
- **status line** (D68): `Sync: ...` at the top of the panel, from storage state only: no batch keys =
  `Sync: all sent HH:MM` (green); batch keys and the last round OK = `Sync: sending N` (grey); last round
  failed = `Sync: N not sent - <error>` (red). **Send all**: the pressing tab (focused, so the leader) runs a
  round now. **Storage group**: read-only list of storage keys (copy button).
  **Verbose log**: per-tab trace in `debug_log_<tab id>` (newest 3,000 lines), downloadable.
- **backup / restore** (D68): Backup downloads cache plus batch keys merged (JSON, format v2; v1 old exports
  load too). Restore merges: the file's items become one new batch key. Replacing needs a server delete
  operation (task 35). **Reset local data**: panel button (Locally group): deletes this browser's cache and
  all batch keys after a confirmation; refuses while other tabs are open; keeps the sign-in settings (D64).
- **local stand-in**: `tools/supabase-local/server.mjs`, the server on this PC (127.0.0.1:54321).
  **Fake Supabase**: the same code used inside tests (`tests/supabase-fake.mjs`).
- **Chrome check Cn**: a measurement in `tools/chrome-checks/Sync-Chrome-Checks.user.js`; results go to
  the **log server** `tools/chrome-checks/server.mjs` (127.0.0.1:8787, file `results.jsonl`).
- **mutation check**: break the new code on purpose, see the new test fail, revert.
- **Dn** decision, **task n** plan task, **Fn** simulation finding.

## Handoff (2026-11-29)

Goal: sync the highlighter's seen items and marks between the user's browsers (2 PCs, many tabs) through a
real Supabase project (Free plan); local first (works without a server), nothing is deleted automatically
(D57), backup and restore by file.

Where things stand (repo `.agent-tmp/userscripts`, branch `main`):
- Published: 7.35 (origin/main). Local, 30 commits not pushed, script version 7.42: 7.40 status line and
  retry, 7.41 database id, 7.42 Reset local data; tools (population script, real-project check, contract
  test); fast tests; plan cleanup (D64). The user has not agreed to push. A push updates both browsers
  automatically, so ask first.
- Tests: 250 tests, all pass, 0 todo, about 40 s (`npm test`). They never call Supabase (stand-in on this PC).
- Real Supabase project: created by the user (Free plan, Europe, Data API on, "grant API access to new
  tables" off, RLS on); `supabase/schema.sql` ran; a user was added; the 12 real-project checks passed on
  2026-11-29 (this PC needs `node --use-system-ca ...` because of the company proxy). Not confirmed: that
  "Allow new users to sign up" is off (the checks cannot see it; ask the user).
- Secrets: URL, key, email and password are NOT in any file or in this plan. The user keeps them in a
  password manager and sets them per terminal window as SYNC_URL, SYNC_KEY, SYNC_EMAIL, SYNC_PASSWORD (maybe
  from a helper file outside the repo, `%USERPROFILE%\supabase-env.ps1`; never read or print it). Never ask
  the user to paste them into chat.
- Not done on the real project: the population (the server is empty), the contract test, any browser
  sign-in, the daily keep-alive job.
- The user's data: backup `seen-items-backup-2026-11-27T12-34-34-162Z.json` in Downloads (42,547 items, 0
  marks). The local stand-in (node, PID 6664, 127.0.0.1:54321) still runs on an old data folder without
  `sync_meta`; the user's main Chrome has a cache from it (no database id).
- Scratch folders under `.agent-tmp/runs/` from this work (20261127-740-mutations, 20261127-c11,
  20261128-populate-mutations, 20261128-sqlid-mutations, 20261128-suite-speed): mutation scripts and
  measurements; deleting needs the user's OK.

Decisions (Decisions table has the details): D57 nothing is deleted automatically; D60 one cache writer
(paused); D61 7.40; D62 the migration is one-time and manual; D63 the local data of every browser is reset,
the latest backup fills the real database once through the script, then every browser signs in to that same
database (rule: to change the database of a browser, its local data goes first); D64 (2026-11-28) snapshot-era
restore flows and the server snapshots are dropped, database id (`sync_meta`) with a pause on mismatch, Reset
local data refuses while other tabs are open. Free-plan budget (2026-11-29): 5 GB egress, no request quota
listed, one full pull of 42,000 items is 1.46 MB (task 26).

Open (need the user):
- Push 7.42 to GitHub (both browsers update), or paste the local file into Tampermonkey on each PC?
- Sign-ups switched off in the dashboard?
- Run the contract test on the real project now (needs a second test user, deleted afterwards)?
- Delete the scratch folders? Refill the stand-in (delete `tools/supabase-local/data`, populate it) as a
  rehearsal?

Next steps, each with its check (tasks 22 and 26 hold the details):
1. [DONE 2026-11-29: 10 of 10 passed; only deleting the test user in the dashboard is left]
   Real-database test of the API (the user asked for it to be done): the contract test, task 26. In the
   dashboard add a TEST user (Authentication, Users, Add user, auto confirm); in a terminal in the repo set
   SYNC_URL, SYNC_KEY, SYNC_TEST_EMAIL, SYNC_TEST_PASSWORD (not SYNC_EMAIL) and run
   `node --use-system-ca tools\real-project-check\contract.mjs`. Check: 10 PASS lines and "All 10 checks
   passed." A FAIL names the broken behaviour; a "statement timeout" message means the request size must
   shrink (Supabase allows a signed-in request 8 s). About 24 requests and 1.5 MB; run it once. Then delete
   the test user in the dashboard (its rows go with it).
2. [TODO high] Apply D65 to the real project before the population: run
   `node --use-system-ca tools\apply-database-changes\apply.mjs` (read-only), then with `--go --wipe`
   (needs SYNC_URL and SUPABASE_ACCESS_TOKEN, a personal access token; the script runs
   `supabase/migrate-to-row-policies.sql` through the management API and empties the tables; the user may
   also paste the file into the dashboard SQL editor). Check: "OK: the row policies are in place."; then the
   user re-runs `node --use-system-ca tools\real-project-check\check.mjs` (12 checks) and the
   contract test (10 checks, with a test user that is deleted afterwards) and both still pass; the old local
   stand-in data folder keeps the old schema (only fresh folders get D65).
3. Fill the real database (was step 2): fresh backup (panel, Locally, Back up data) or use the 2026-11-27 file; dry run
   `node --use-system-ca tools\populate-database\populate.mjs <file>`, then the same with `--go`. Check: the
   line "OK: the server has every valid item of the file." and the Table Editor row count of `sync_item`
   about equal to the file's valid count.
4. Browser 1 (the user's main Chrome, which has the stand-in cache): install 7.42 (paste the local file into
   Tampermonkey), Sync setup with the real project, Sign in. Check: the red message "This browser's data
   belongs to another database" (proves Chrome, proxy, sign-in and pull work; nothing is sent). Then close all
   other tabs and press Locally, Reset local data. Check: the items come back from the server ("Stored items"
   about equal to the server count) and a hidden item stays hidden.
5. PC 2 or a second browser: install 7.42, sign in (Reset local data first if it has a cache). Check: both
   show the same count; a hide click on one shows on the other after a reload.
6. Keep-alive: set up the daily job (plan section "Keep-alive": Task Scheduler script calling `keep_alive`
   with the publishable key); a Free project pauses after a week without activity. Check: `heartbeat.at`
   changes daily in the Table Editor.
7. Housekeeping: task 23 (one "Daily use" section, mark the "Client" section superseded), the stale README
   text (7-day forgetting, setup steps), push when approved, tasks 19 and 20 only if multi-tab cache races or
   a periodic pull turn out to matter. Watch the token refresh after one hour in real use (only the fake
   server has tested it).

Key files: `Cross-Market-Seen-Item-Highlighter.user.js` (`createTrace`, `createStore`, `createSync`, page
code, `resetLocalData`), `tests/userscripts.test.cjs`, `tests/supabase-fake.mjs` (database pool, fake server),
`supabase/schema.sql`, `tests/sql.test.mjs`, `tools/supabase-local/server.mjs` (stand-in, `dataDir: null` =
in memory), `tools/populate-database/populate.mjs`, `tools/real-project-check/check.mjs` and `contract.mjs`,
this plan (Tasks 22-26 near the end, Decisions table near the top).

Constraints and pitfalls: test first, mutation checks for new code (run them one after another, never a
mutation, its test and its revert in one parallel batch), one local commit per step, no push without
approval; ASCII only; the user wants plain words and this Glossary's terms, and wants to be asked before
anything new is built (a menu, with pros, cons and a recommendation); JS and test files are CRLF,
`schema.sql` is LF; `npm test` output has the "i" info symbol, filter with
`'^\S+ (tests|pass|fail|todo) \d+'`; `await syncScan(...)` waits for the load-time pull, plain `scan(...)`
does not; tab ids are random, so sort expected key lists in tests; sends wait only while a pull is in flight
(a plain await broke tests); when editing this plan with the edit tool, repeat the whole first line of an
item in the new text (the start of task 25 was cut off twice); never run real-project tools yourself and never
print secrets: the user runs them and sends only the PASS and FAIL lines.

First message for the new chat: "Continue the seen-item sync: read the Glossary and Handoff in
.agent-tmp/userscripts/kb/PLAN_UserscriptsManualSync.md. Use only glossary terms. Start with next step 1: the
contract test against my real Supabase project (explain what I do, confirm with me first), then the
population and the browser steps. Test first for any code, local commits only, no push."

## Decisions

Current decisions only; the Devlog keeps the dated history, including superseded choices. Details are
in the sections named in the last column. Removed 2026-11-30 as superseded: D2, D3, D5, D7-D12, D14, D15
(snapshot and purge era, replaced by D42, D57); D43, D46-D48, D50, D52-D54, D60, D61 (per-tab queues,
replaced by D67, D68).

| # | Date | Decision | Reason | Details |
| --- | --- | --- | --- | --- |
| D1 | 11-17 | Scope is manual browsing only, separate from the collector. | Ship sync and purge without waiting for the collector. | Scope |
| D4 | 11-18 | Migration has no separate step: validation turns legacy `"hide"` values and the flat registry into `seen` with now. | One rule covers legacy and corrupt values. | Local format and purge |
| D6 | 11-18 | Timestamps are whole minutes since the Unix epoch (8 digits). | Exact in JSON, JavaScript, and Postgres; precise enough for a 7-day purge. | Local format and purge |
| D13 | 11-18 | IDs from the other browser apply on the next reload. | No repaint of the current page. | Sync options |
| D17 | 11-17 | Clock tolerance 10 minutes; larger differences from the server `Date` header stop the sync. | Harmless against a 7-day purge. | Sync Safety |
| D19 | 11-18 | Backup reminder: panel line and "Back up now" button once the last download is over 1 day old. | User wants a reminder, no popup. | Sync Safety |
| D20 | 11-18 | Login: password entered once, only the session token stored; ask again when it cannot be refreshed. | Password never stored. | Supabase Design |
| D21 | 11-18 | Script calls only two database functions; the table itself is not reachable through the API. | A buggy client cannot touch backups, other rows, or delete. | Supabase Design |
| D22 | 11-18 | Keep-alive: `heartbeat` table and `keep_alive()` function, pinged daily by Windows Task Scheduler (Ubuntu systemd timer as an alternative). | Free projects pause after 1 week inactive. | Supabase Design |
| D23 | 11-18 | Supabase setup steps go in the README. | User choice. | Task 11 |
| D24 | 11-18 | Test first for every task. | User choice. | Test-First Rule |
| D27 | 11-18 | No hard size limit on the registry. Warn only near real limits: panel warning when the database exceeds 400 MB (80% of the Free 500 MB), from `db_bytes` returned by `sync_read`. | User prefers warnings to hard caps; the 500 MB quota is the nearest real limit (3 copies per row). | Limits |
| D28 | 11-18 | Item IDs (the part after `/`, D32) longer than 100 characters are refused by the script like IDs with invalid characters; cloud data containing them is invalid cloud data (D16). | Catches bad page parses before they spread. | Limits |
| D29 | 11-18 | Panel warning when more than 20,000 items are marked `hide`. | Safety net; marks expire after 180 days (D7). | Limits |
| D30 | 11-18 | Every Supabase request has a 30 s timeout, counted as a sync failure. | `GM_xmlhttpRequest` has no default timeout. | Limits |
| D31 | 11-18 | Before refreshing the session, reread the stored session; if another tab already refreshed it, use that. | Refresh tokens are single use. | Limits |
| D32 | 11-18 | Keys are `<market>/<id>`, valid if they match `^[a-z0-9]{0,20}/[a-zA-Z0-9_:-]{1,100}$`. Until the script knows markets, every key (legacy and new, including `ebay_<number>`) uses an empty market: `/x123`. Validation (D4) converts legacy `x123` to `/x123`. | Markets can be added later without changing the format, database, or merge; `/` is outside `ID_PATTERN` so parsing is unambiguous. Costs 1 byte per key. | Limits |
| D33 | 11-18 | Panel: always visible are counts, the existing reload countdown, `Not yet saved`, red warning lines (only while true), Show hidden items, eBay auto refresh toggle. Collapsible `Sync - <status>` group: signed-in user, nested collapsible Setup (URL, publishable key, email, password, Sign in/out). Collapsible `Locally` group (manual operations only): Back up, Restore, Merge, Reset local data (D64). Then Move panel. | User: group sync items, keep rarely needed items collapsed. | Panel and Card UI |
| D34 | 11-18 | Card button: crossed-eye inline SVG in the card's top-right corner, tooltip "Hide forever". Click marks and hides the card at once without opening the item. Show hidden items also shows hide-marked cards, in brown; clicking the eye on a brown card removes the mark (D10). No button on item detail pages. | User choice. | Panel and Card UI |
| D39 | 11-18 | Single user. No account switching in the client; the setup check needs no second test user (cross-user isolation is covered by the SQL test, D40). Per-user rows and sign-in stay, because they are what keeps the table closed to anyone holding the publishable key. | The user is the only user. | Supabase Design |
| D40 | 11-18 | The SQL is tested locally with PGlite (Postgres compiled to WebAssembly, runs in Node, no Docker) plus a small emulation of Supabase roles, `auth.uid()`, and default grants. 9 tests; 8 deliberate SQL breakages each fail at least one test. Not covered locally: two concurrent writers (PGlite has one connection) and real Supabase behaviour, both left to the setup check (task 6). | Fast, repeatable, test-first for the database too. | Test-First Rule |
| D41 | 11-24 | Per-record design only (O4). Backup files keep working: Merge adds a file's items; Restore replaces the local data with the file (D64 checks both against the current storage). The cloud-side snapshots, "Download cloud backup" and "Restore from cloud backup" are dropped (D64). | User: backups by file only. | Per-record Sync Design |
| D42 | 11-24 | O4 decided: per-record sync (Per-record Sync Design). The snapshot design (Supabase Design SQL, D11 snapshot form, D14, D18, D25, D35-D37, task 0 R1, R2, R5, R8-R10) is superseded; its problems are listed in "Snapshot design: problems found". | Every requirement added after the first needed a client-side workaround. | Per-record Sync Design |
| D44 | 11-26 | The SQL moves to a repo file `supabase/schema.sql`; tests and the README setup read it there; the plan points to it. | Product tests must not depend on the plan notes. | Per-record Sync Design |
| D45 | 11-26 | Repo gets a `package.json` with PGlite as a development dependency; tests run with `npm test`. | Database and simulation tests live with the code. | Test-First Rule |
| D49 | 11-26, 11-30 | Nothing is sent when a tab, window or the browser closes (no close-time sends, D68); unsent items stay in batch keys and the first leader after the next browser start sends them. Before switching PCs the user presses Send all and waits for the green status line. | C5 did not tell tab close from window close; a prompt cannot tell a browser close from a tab close (Current design, O-f). | Current design |
| D51 | 11-26 | Sync code lives inside the highlighter script; the client harness runs one script instance per simulated tab (vm, shared fake GM storage, fake `GM_getTabs`, fake `GM_xmlhttpRequest` answered by PGlite). | Existing precedent: tests run the whole script in vm; one published file. | Test-First Rule |
| D55 | 11-26 | Sending basics (task 7, slice A; still valid): storage keys `sync_url`, `sync_publishable_key`, `sync_session` (`{ access_token, refresh_token, expires_at }` in seconds), `sync_last_ok_at` (ms), `sync_last_error` (text, deleted on success). Sync is "set up" only with URL, key and session; otherwise nothing is sent and no timer runs. Requests: 30 s timeout; `push_seen` in chunks of 5,000, `set_mark` one by one. Session: reread storage first, refresh once when expired (60 s margin) or after a 401, then repeat the request once; a refresh that fails while another tab stored a newer session uses that one. Retry: random 10-20 s, HTTP 429 60 s, only for network errors, timeouts, 5xx and 429; sign-in problems and other 4xx wait for the next change, Send all or reload. Send timing and queue rules: D67, D68. | Permanent errors must not loop. | Client |
| D55a | 11-26 | Tests drive the client with a fake Supabase (`tests/supabase-fake.mjs`: `schema.sql` in PGlite behind sign-in, refresh with single-use tokens, expiry, RPC, `Date` header; flags `offline`, `loseResponses`, `timeoutResponses`, `dbBytes`; request log; `idle()`), `fakeBrowser()` (several script instances, remote change notifications, `GM_getTabs`) and `scan(..., { browser, server })`. | D51. | Test-First Rule |
| D58 | 11-26 | Order and structure (user): storage separated as option A (one file, `createStore(gm)` and `createSync(store, transport)` factories, page code uses only their interfaces); order 14, then the task 15 scenario tests, then the task 16 refactor under green tests, then the task 15 fix. | Keeps one install (D51); tests guard the refactor. | Tasks 14-16 |
| D57 | 11-26 | No automatic deletion (user): nothing is purged by age, locally or on the server; no per-outbox cap; Restore and Merge keep every entry of a backup file. Forgetting old items becomes a user action later (not designed yet). Supersedes D2, D7, D8, D54 and the 60,000 cap. | User wants to keep everything and decide himself. | Task 14 |
| D56 | 11-26 | Client basics (slices B-D; still valid parts): cache `cursor` = last pulled change number; pulled rows replace cache entries; a cursor below the cache's means a server reset: the pull stops with an error and writes nothing. Pulled rows reach the page at once (an item this tab met this visit stays visible). Clock: a server `Date` more than 10 minutes away pauses sending (`sync_paused`) until a pull is within tolerance. Panel warns above 400 MB database. Backup reminder: line and `Back up now` button when the last download is over 1 day old, or `never` when items exist. The `Sync - ...` group holds the setup form (URL must be `https://<project>.supabase.co`; the password is used once). Send, adoption, prompt, cache-merge and status parts: replaced by D67, D68. | Needed for the S1-S6 scenarios and the Chrome-check findings. | Client |
| D59 | 11-26 | Each database gets an id plus metadata (created at, schema version), returned by `pull`, so the cache knows which database it belongs to (built by D64). Marks "server wins" and the carry-over of cache items into a queue are dropped (D63). | A cursor from another database must never be reused. | Task 24 |
| D62 | 11-28 | Migration to the real database is a one-time manual procedure (user): no database-switch feature is built, so the task 15 fix is not built. Task 19 (cache writer) and task 20 (periodic pull) are paused: the cache race only shows an already seen item as new until the next pull, nothing is lost (C10, C11 measured, D60 stays the design). Task 22 lists the steps; the data is moved by a script (task 22 step 4). | Switching databases happens once; task 19 is cosmetic and repairable; the real database has never been used, which is the larger risk. | Task 22 |
| D63 | 11-28 | Final migration procedure (user): the local data of every browser is reset and the latest backup file populates the real database once, through the script; then any number of browsers sign in to that same database and pull everything. Rule for the user: to change the database of a browser, its local data has to go first. No cache hand-over and no per-browser Restore of a full backup are built. Replaces the "old cache option 1" text in task 22 step 4 and the per-browser Restore in the 2026-11-28 usability Devlog entry. | Simplest rule; the server is the one source of truth after the single population; losing a browser's own history (items seen only there) is accepted by the user. | Task 22 |
| D64 | 11-28 | User decisions after D63: (1) dropped: task 0, task 8, the task 15 design, D16, D18, D25, D26, D35-D37, the cloud restore buttons, the old Sync Safety, snapshot problems, Supabase SQL and Sync now text; Backup, Restore and Merge by file stay and are checked against the current storage. (2) The server snapshots (`sync_snapshot`, `snapshots`, `restore_snapshot`) are removed from `schema.sql` and the SQL tests. (3) Database id: a one-row `sync_meta` table, returned by `pull` as `database`; the cache stores it; a cache with a cursor above 0 and no id or another id pauses sync with a message until Reset local data; sends wait for the page-load pull. (4) Reset local data (Locally group): refuses while other tabs are open ("close all other tabs and windows first"), asks to confirm with the counts, deletes cache, all queues and the Restore snapshot, clears sync errors and the pause, keeps the sign-in settings, then pulls. | Fewer flows, one rule (D63), checked by tests. | Tasks 24, 25 |
| D65 | 11-29 | Row ownership is enforced by the database (user): `sync_user` and `sync_item` have a row policy `user_id = auth.uid()` (read, insert, update; no delete right), `sync_meta` is readable by signed-in users (policy `true`), and `sync_next_change`, `push_seen`, `set_mark`, `pull` run as the caller (`security invoker`), so a function that forgets a `user_id` filter still cannot see or write another user's rows. Only `keep_alive` stays `security definer` (it touches only the heartbeat row). The script is unchanged. A project created with the earlier schema runs `supabase/migrate-to-row-policies.sql` once (checked in PGlite: old schema plus migration gives the same policies, grants, function modes and function rights as the new `schema.sql`; a second run changes nothing). | The user asked for a guarantee from the database instead of from function code, to allow friends with their own login on one project. Rejected: direct table access without functions (rewrite of the script, loses the server-side rules). Cost: a signed-in user can write their own rows directly (own data only). | Supabase Design |
| D66 | 11-29 | Re-encounters suspended (user): items already known at page load are not recorded or sent again; only new items and eye clicks go to the queue. A "last seen" time, if ever needed, is kept on the client later (task 29). | Re-encounters made the sent ids grow with every page load (97 hidden cards = 97 entries per load), filled the queue, caused the amber count and the leave prompt on "next page"; nothing reads the seen time since D57. | Task 27 |
| D67 | 11-29, locked 11-30 | Unsent handling and multi-tab (user, option B of 5): write-once batch keys plus one leader. Design, invariants I1-I9, removed code, accepted restrictions, numbers and open questions: section "Current design: batch keys and leader". Built by task 28. | No orphans, no timing guards, no lost update on any storage key, far less code. Rejected: A per-tab queues with a leader adopter (keeps owners and adoption), C one key per item (a delete after a send can remove a newer click), D one shared queue key (rewrite race at a focus switch), E no local queue (loses data on close). | Current design |
| D68 | 11-30 | User decisions within D67: leader = focused script tab, else the open tab focused most recently; duplicate and late sends accepted by design, every repeat-safe server write tested and commented as such; `set_mark` carries the click time and the later click wins (replaces `base`, D50); no send on blur; no leave prompt in normal browsing and no close-time sends (the safety-net prompt is open: O-f); status line from storage state only (no timers); only the leader pulls and writes the cache, other tabs read at load and on focus (live updates open: O-g); fold on a failed round; Backup = cache plus batch keys, Restore = merge as one new batch key, replacing later via a server delete operation (task 35); every page starts at the top (`history.scrollRestoration = 'manual'`, panel preference, on by default; task 33); goal: grow only by new, never-seen items and eye clicks (D66); `s` is the first-seen time, sent once with the new item, and the server keeps the earlier time (O-e, user 2026-11-30); no read-back after `GM_setValue`: catch the exception, red line (O-d, user 2026-11-30); Reset local data keeps refusing while other tabs are open (D64), with a test; UI-dependent features get a small Chrome check the user clicks through before they are built (task 37). | Removes the orphan, prompt, re-encounter and cache-race problems found 2026-11-29 and 11-30 (Devlog). | Current design |
| D69 | 12-01 | Remaining open questions of "Current design" decided (user): O-a fixed 3 s tick, a round only when batch keys exist; O-b write-once cache keys; O-c one batch key per scan; O-d no read-back; O-e first-seen time, server keeps the earlier; O-f only the leader prompts, only while the status is red; O-g poll on focus now, push later; O-h every script page pulls at its load (memory only unless leader), item pages too; O-i keep B, focus check dropped after the task 39 simulation. Model simulation (task 39) passed: 0 violations over normal and stress runs with 2 and 3 browsers, outages and cut requests; broken variants caught. Build next: task 28 with tasks 27, 31, 33, 34. | User: "lock everything", then build as far as possible (2026-12-01). | Current design |
| D38 | 11-18 | Unknown mark values are kept and ignored by the script (no display effect, not invalid cloud data). New values need code only. | Older script versions keep syncing when new states are added. | Local format and purge |

Open:
- None. O1 (rotation in `sync_write`) and O2 (database review) decided 2026-11-18: D25, D26.
- None. O3 (limits) decided 2026-11-18: D27-D31.
- None. O4 (sync design) decided 2026-11-24: per-record (D42).
- Decided: O6 (D52; replaced by D67 on 2026-11-30).
- Decided: O5 (multi-tab design without races): D67, D68 (2026-11-30).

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

## Supabase Design (superseded by Per-record Sync Design, D42; keep-alive, requests, setup still apply)

Checked against Supabase docs on 2026-11-18: publishable keys (`sb_publishable_...`) replace the legacy
`anon` key, which is deprecated by the end of 2026; new `public` tables may or may not be exposed to
the Data API automatically, depending on the project's settings, so the SQL revokes and grants
explicitly. Recheck the free-plan inactivity pause period on the pricing page during setup.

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

### One-time setup (goes into the README)

1. Sign up at supabase.com, create a Free project in the nearest region.
2. Authentication > Users: Add user (email and password, auto-confirm).
3. Authentication > Sign In / Providers: turn off "Allow new users to sign up", so nobody else can use
   the project.
4. SQL Editor: paste and run `supabase/schema.sql` from the repository.
5. Project Settings > API Keys: copy the project URL and the publishable key.
6. In each browser: panel > Sync setup: paste URL, key, email; enter the password once.

### Real-project check

Replaced by task 22 step 3 (written for `push_seen`, `set_mark`, `pull` and `keep_alive`).

## Per-record Sync Design (chosen 2026-11-24, D42)

The whole-registry snapshot design was dropped (D42, D64): every sync moved the whole list, the merging
lived in the browser on storage without transactions, and each new requirement needed another workaround.
Now one server row per item, writes per record applied atomically by the server, reads as "changes since
N"; local storage is a cache of the server plus the unsent queues.

### Current design: batch keys and leader (D66-D68, locked 2026-11-30; not built yet)

Replaces the per-tab queues of 7.42 (described in "7.42 as built" below until task 28 removes that code).

Goal (user): local and server data grow only by new, never-seen items and eye clicks; as little traffic,
storage and database work as possible; no orphans; no timing guards; no lost update on any storage key; no
leave prompt; a reliable status line; every step in the verbose log.

Storage keys:

| Key | Value | Written by | Deleted by |
| --- | --- | --- | --- |
| `batch_<ms>_<random>` | `{ items: { "<item key>": { s } } }`; a click adds `m`, `mt` | the visible tab whose scan found new items or where the eye was clicked; Restore; the leader's fold | the leader, after the round that confirmed it wrote the cache |
| `cache` | `{ cursor, database, items: { "<item key>": { s, m } } }`, about 1.6 MB at 43,000 items | the leader | Reset local data |
| tab object | `{ seenTabId, focusedAt, scriptVersion }` (`scriptVersion` from 7.46, task 42) | each tab, its own | Tampermonkey, when the tab closes |
| `update_check_at`, `update_check` | time of the last update check (ms); `{ at, latest, minVersion }` from the published file (7.46, task 42) | the tab that checks, at most every 6 h | - |
| settings, session, `sync_last_ok_at`, `sync_last_error`, `sync_retry_at`, `sync_paused` | as in 7.42 | the tab where the user acts; the leader | - |

Path of one new item:

| # | Step | Who, when | What |
| --- | --- | --- | --- |
| 1 | Scan | the visible tab, on every scroll event and every 1.5 s | a card that left the screen, or every visible card at the page bottom, gives a new item; a known item gives nothing (D66) |
| 2 | Batch write | the same scan, milliseconds later | if the scan found new items: one new batch key with them (`GM_setValue`); never written again |
| 3 | Round: send | the leader, every S s while batch keys exist, at once on Send all, once when a tab becomes leader | list the batch keys; read them; merge in memory (larger `s`; later click time wins); `push_seen` (chunks of 5,000), `set_mark` per click with its click time |
| 4 | Round: pull | the leader, right after step 3 | changes since the cache cursor: other browsers' rows and the rows step 3 just sent; write the cache |
| 5 | Round: delete | the leader, after step 4 | delete exactly the batch keys read in step 3; keys written meanwhile wait for the next round |
| F | Failure in 3 or 4 | network error, 30 s timeout, 5xx, 429 | nothing is lost: fold (write the merged entries of the keys read as one new batch key, then delete those keys); status red; retry after random 10-20 s (429: 60 s) or at the `online` event |

The requests of a round run one after another (`GM_xmlhttpRequest` is asynchronous: the page keeps working
while it waits); a tab runs at most one round at a time.

Leader:
- Each tab decides for itself: leader if `document.visibilityState === 'visible' && document.hasFocus()`.
  At most one document has focus.
- When no script tab has focus (another site or app): the open tab with the latest `focusedAt` in
  `GM_getTabs` leads. Hidden, its timers run about once a minute (C6), so rounds slow down but continue. If
  it closes, the next most recent tab leads.
- Two leaders are possible for a moment: a tab switch while a round waits for the server (seconds when the
  server is slow; any time when offline). Accepted by design: every server write is repeat-safe and
  order-independent (I8), so a duplicate or a late send changes nothing. No send on blur.

Server writes (repeat-safe, order-independent; each has a test that a repeat and a late arrival change
nothing, and a code comment saying repeats are intended):

| Call | Rule | State |
| --- | --- | --- |
| `push_seen` | keeps the earlier seen time (first seen; D68, O-e); today it keeps the larger | to change |
| `set_mark` | carries the click time `mt`; keeps the later click | to build; replaces `base` (D50) |

Page types (from the code, 2026-11-30):

| Page | Panel and status line | Auto-reload | Records seen items |
| --- | --- | --- | --- |
| Search pages (Buyee item and Mercari search, ZenMarket, Neokyo, eBay) | yes (`ensurePanel` after `isSearchPage`) | every 5-10 min; eBay only with its toggle | cards that left the screen, and all visible cards at the page bottom |
| Buyee item pages (auction, Mercari, PayPay) | no | no | recommendation cards below the item (`processBuyeeItemRecommendations`) |
| ZenMarket product and auction pages | no | no | the item itself (`processZenMarketItemPage`) |

Any script tab can be the leader, an item page too, and every script page pulls at its load (O-h); Send all
and the status line exist only on search pages.

Reading: every tab reads cache plus batch keys at load and when it gets focus. No live updates between tabs
for now (D13; why they are not free: O-g). A background search tab counts new listings for its title alarm
from what it read at load; it is correct again after its next auto-reload or on focus (task 32).

When new server items reach a browser (other browsers' items and this browser's own sent items):

| Browser | Gets new server items | Today (7.42) |
| --- | --- | --- |
| This browser, while it adds items | in every round of its leader (send, then pull) | at every page load of any tab |
| This browser, idle or only reading | when a tab becomes leader (focus) and in rounds; a pull cadence while idle is open (O-h) | at every page load, including auto-reloads |
| Push from the server (no polling) | not planned; Supabase Realtime (websocket) is a later option (task 38) | none |

Status line (from storage state only, no timers):

| State | Line |
| --- | --- |
| no batch keys | `Sync: all sent HH:MM` (green) |
| batch keys, last round OK | `Sync: sending N` (grey) |
| last round failed | `Sync: N not sent - <error>` (red); the title blinker also shows a distinct sign (to design) |

Send all: the pressing tab (focused, so the leader) runs a round now.

Leaving: no leave prompt in normal browsing, no close-time sends (D49). Unsent items stay in batch keys; the
first leader after the next browser start sends them. Before switching PCs: Send all, wait for green. A
safety-net prompt is open (O-f).

Page start: `history.scrollRestoration = 'manual'` at script start (panel preference, on by default): every
page, reload, F5 and auto-reload starts at the top, so nothing the browser scrolled past is marked seen
(task 33). Not yet tried on the sites.

Backup and restore (rare emergency operations): Backup downloads cache plus batch keys merged (batch keys hold
items not yet in the cache). Restore merges: the file's items become one new batch key, sent by the leader; no
other-tab restriction, because only a new key is written. Replacing (dropping items not in the file) needs a
server delete operation (task 35). Reset local data keeps its rule (refuses while other tabs are open: another
tab may be the leader and write the cache back).

Invariants (each with a test that fails when the rule is broken):

| # | Invariant |
| --- | --- |
| I1 | Batch keys are created only by a scan or a click in a visible tab, by Restore, or by the leader's fold. A tab that is not the leader writes nothing else (exceptions without item data: its own verbose log and metrics keys, task 41; `update_check_at` and `update_check` when it runs the update check, task 42). |
| I2 | A batch key is written once and never changed. |
| I3 | Only the leader sends, pulls, writes the cache and deletes batch keys. |
| I4 | Every known item is at all times in a batch key or in the cache (send, pull, write cache, then delete). |
| I5 | Any tab may read any key. |
| I6 | The status line follows the three states above, the same in every tab. |
| I7 | A tab that runs a round without being the leader by the rule writes a warning line to the verbose log (self-check for bugs, not shown to the user). |
| I8 | Every server write is repeat-safe and order-independent. |
| I9 | Only never-seen items and eye clicks are recorded (D66). |

Removed with the 7.42 queue code and its tests: per-tab queues `outbox_<tab id>` and tab ids for them;
pending-to-queue rewrite and its backoff; adoption (60 s check, 30 s age guard, `adoptingKeys`,
delete-only-if-unchanged); please-send key and listener; send on hide and in `beforeunload`; leave prompt and
`leavingByScript`; empty-queue deletion at load; cache writes by every tab (`mergeIntoCache`,
`mergeConfirmed`, pull at every load); "+M in other tabs"; Restore's snapshot and put-back; per-tab retry
timers and `online` sends; `base` in `set_mark`; re-encounters (task 27).

Accepted restrictions:

| Restriction | Why acceptable |
| --- | --- |
| No script tab focused: rounds only from the last-focused tab, about once a minute | rare; nothing is lost |
| Visible tabs without focus record items but do not send | the leader sends them in its next round |
| Two leaders for a moment: duplicate requests | harmless by I8 |
| Nothing sent at close | items stay in storage; Send all before switching PCs |
| Items seen or hidden on one PC within about 3 s before its browser closes, or while it is offline, still look new (or still show) on another PC until the first PC sends them | user 2026-11-30: known and unavoidable limitation; no data is lost |

Numbers (estimates; to be measured with the task 29 counters):

| Quantity | Estimate |
| --- | --- |
| New items while scrolling | 1-5 per s: about 1 batch key per s, 1-8 items each |
| Batch keys at any time | about S while scrolling; after a failure 1 plus new ones (fold) |
| One round | 1 `push_seen` (10-50 items, 1-2 KB), 1 pull (the same rows back plus other browsers' changes), 1 `set_mark` per click |
| Requests per hour of continuous scrolling | S = 3 s: about 2,400; S = 10 s: about 720 (no request quota on the Free plan, task 26; egress about 1-2 MB) |
| Cache write per round | about 60-70 ms at 35,000 items (C9); blocks the leader tab while scrolling |

Open (decide before building):

| # | Question | Options | Recommendation |
| --- | --- | --- | --- |
| O-a | When the leader runs a round | fixed tick S = 3 s, a round only when batch keys exist (user 2026-11-30: real use is short bursts, so about one round per burst; the last items go out at most 3 s after they were seen) / debounce as in 7.42: 3 s after the last new batch key, at most 15 s after the first unsent one (fewer rounds only in long nonstop scrolling; the same 3 s after a burst ends; needs "first unsent" bookkeeping and cannot see other tabs' new keys before its next listing anyway) | fixed tick 3 s (simpler, the same latency after a burst); DECIDED 2026-11-30 (user) |
| O-b | Cache rewrite cost every round, and two leaders | rewrite the whole `cache` (simple; a 60-70 ms freeze per round, growing with the item count; and with two leaders one can overwrite the rows the other just added after that one deleted their batch keys, which breaks I4 locally until a Reset - the server keeps the items) / cache made of write-once keys too: each round writes its pulled rows as a new key `cache_<cursor>`; a fold writes their union as one new key, then deletes only keys whose whole content is in the key it wrote; readers merge all cache keys | DECIDED 2026-11-30 (user): write-once cache keys (needed for I4, not only for speed) |
| O-c | Batch size | one key per scan with new items / one key per tab per W s (items wait in memory up to W; was the first proposal, W = 1 s) / one key per tab rewritten until the leader takes it (from the user's grouping question; rewrite race: rejected) | DECIDED 2026-11-30 (user): one key per scan |
| O-d | Read-back after `GM_setValue` | DECIDED 2026-11-30 (user): drop it; catch the exception; red line (task 31) | - |
| O-e | Meaning of `s` | DECIDED 2026-11-30 (user): first-seen time, sent once with the new item; the server keeps the earlier time (`push_seen` change); useful later to forget items by age | - |
| O-f | Safety-net prompt, at most one per browser (user 2026-11-30: not "no prompt", but no prompt per tab) | (1) "last surviving tab" chosen in advance: at a browser or window close all tabs unload together and each still sees the others in `GM_getTabs`, and `beforeunload` must decide at once; so the chosen tab cannot tell "only I close" from "everything closes" and must prompt on every close or navigation of its own, and the others never prompt. (2) Only the leader prompts, and only while the status is red (the last round failed): at most one prompt per browser close; none in normal browsing; while sending fails, leaving the leader tab prompts. Failure check: when the leader closes, the next leader is the tab Chrome focuses next, or the latest `focusedAt` once `GM_getTabs` drops the closed tab (about 1 s, C3); in that second nobody leads: no round runs, nothing is lost, no prompt | DECIDED 2026-11-30 (user): (2) |
| O-g | Live updates for tabs (cards and title alarm react without reload) | user framing 2026-11-30: polling is the free solution (a tab that just got focus reads cache plus batch keys); a change listener is the costly push variant. Why push is not free: `GM_addValueChangeListener` needs a key name known in advance, but batch keys (and write-once cache keys, O-b) get new names, so a tab would have to list all keys again on every scan; the clean way is one fixed-name signal key that every batch writer rewrites (an exception to the write-once rule, harmless because a lost update only drops one signal while the next write signals again), plus re-reading and repainting, which background tabs should not do (focus only, task 32) | DECIDED 2026-11-30 (user): poll on focus now; push later, with task 32 |
| O-h | Pull while idle (other browsers' items without own changes) | pull only at focus and in rounds (a browser where no script tab gets focus never pulls; its background tabs count items already seen on the other PC as new at their auto-reload) / the leader, focused or last-focused, pulls every 60 s (hidden timers run about once a minute anyway, C6); an empty pull is a few hundred bytes and writes nothing; about 60 requests per hour per open browser, about 1,440 per day if left open, under 1 MB egress per day, no request quota (task 26). Earlier no-polling rule (2026-11-26) was for simplicity, not a technical problem / (user 2026-11-30) pull at every page load, including a background tab's auto-reload, because that reload is what refreshes the tab's new-item count in its title: a tab that is not the leader keeps the pulled rows in memory only (writes nothing, I1), then counts again as soon as the answer arrives (not on its next, possibly throttled timer); offline it counts from local storage. About 6-12 requests per hour per background search tab. Who pulls (user question 2026-11-30): (a) each search page pulls at its own load, in memory unless it is the leader - every title count is exact, no dependency on who leads; (b) only the leader pulls and writes a cache key, other tabs count from local storage - stale by the leader's pull interval, and a leader that is an item page (no auto-reload) or hidden would need a timer again | DECIDED 2026-11-30 (user): (a) every script page pulls at its own load, item pages too (memory only unless it is the leader), plus the leader at focus; no 60 s timer |
| O-i | Single writer by focus (a simplifying constraint) | only the focused tab records items and writes storage, checking `document.hasFocus()` in the same synchronous step as each write; a hidden last-focused leader only sends. This leaves one writer except at a tab switch, where the new tab's copy of storage can miss the old tab's last write for 2-75 ms (C1). A person cannot scroll new items in the new tab that fast, so a single rewritten queue key (design D) becomes practically safe, but it rests on that timing; unfocused visible tabs would record nothing | DECIDED 2026-11-30 (user): keep B (safe without timing assumptions). The focus check was dropped 2026-12-01 (user) after the task 39 simulation: not needed for correctness and no clear saving |

Known problem (2026-11-30): this is the classic setting of crash-prone processes sharing storage with only
atomic read and write of one key, no compare-and-set, and delayed delivery between them. Read/write registers
have consensus number 1 (Herlihy's wait-free hierarchy, 1991): no algorithm can guarantee exactly one leader
there; with message delays and crashes this is the FLP impossibility (1985). The standard answer, which B
follows, is to make a second leader harmless instead of impossible:

| Part of B | Known pattern |
| --- | --- |
| Batch keys sent and deleted after the server confirms | outbox pattern, at-least-once delivery, idempotent receiver |
| Seen items, first-seen time, later click wins | CRDTs: grow-only set, min register, last-writer-wins register |
| Write-once keys merged and compacted (batches, cache keys of O-b) | log-structured storage with immutable segments and compaction (LSM tree) |
| Leader by focus, duplicates tolerated | leader election without fencing; cross-tab precedent: the `broadcast-channel` npm library's leader election documents that two leaders can exist for a moment when no Web Locks are available |

Comparison with Google Docs (general knowledge, not checked against sources): every tab is its own client; a
central server puts all edits in one order (operational transformation, Jupiter-style); edits are sent within
milliseconds; a tab with unsent edits shows a leave prompt; offline storage is per origin (one site), so Web
Locks and BroadcastChannel are available. Differences for us: 4 sites (no shared same-origin primitives),
items batched for seconds, and re-encounters (D66) made the unsent window long, which is why the per-tab
prompt became a nuisance here.

Platform facts (Tampermonkey documentation, read 2026-11-24 and 2026-11-29; measured in Chrome as C1-C11):
- Storage (`GM_setValue` etc.) is per script, shared by every tab on every matched site, and survives closing
  the browser. `GM_listValues` lists all keys of the script. No compare-and-set exists.
- `GM_addValueChangeListener(key, cb)` fires in other tabs when that key changes (`remote` = true); the key
  name must be known in advance (C1: 2-11 ms median, also in hidden tabs).
- `GM_getTab`/`GM_saveTab`/`GM_getTabs`: a per-tab object, documented only as "persistent as long as this tab
  is open" (nothing on reload, navigation, discard or session restore), and the list of those objects for
  all open tabs (C3: updates within about 1 s; all ids new after a browser restart).
- Message Passing (Tampermonkey 5.6+): `window.postMessage(data, 'tampermonkey:*')` broadcasts to the script
  in all tabs; best effort, dropped if a tab is not listening.
- Ruled out: `navigator.locks`, IndexedDB and local SQLite (WASM) are per site, so the 4 sites would get 4
  separate copies; a shared hidden iframe is split per top-level site by Chrome's storage partitioning.

### Compatibility rules (task 42, user 2026-12-01)

Several workstations run the script; they share only the server API. Tabs of one browser share the local
storage, and a tab keeps the script version it loaded until it is reloaded. No change may break a running
client without the user's approval.

Change types:

| Type | Examples | What it needs |
| --- | --- | --- |
| Additive | a new RPC function; a new parameter with a default; a new field in a result; a new storage key that older versions ignore | nothing beyond its own tests; release order below |
| Compatible behaviour change | same call shapes and result types, a rule older clients can live with: `push_seen` keeps the earlier instead of the larger seen time (D68) | a Devlog entry; `tests/client-contract.test.mjs` stays green |
| Breaking | a removed or renamed function or parameter; a new parameter without a default (2026-12-01: `set_mark` got `click_time` without a default, so 7.42 clients get HTTP 404 for every mark); a changed result type or field meaning; a changed local storage format that older versions cannot read; a client that stops reading an older storage key | everything in the next list |

A breaking change needs:
1. The user's approval, recorded as a D-entry with the reason.
2. A compatibility table with three rows: old client x new server, new client x old server, mixed tabs in one
   browser (old and new tabs sharing storage), each with what happens to data and what the user sees.
3. A way to stop or warn old clients: the update reminder ("Update available"), or `// @sync-min-version x.y`
   in the published file, which pauses sync in older clients.
4. `tests/client-contract.test.mjs` changed only with that D-entry: a client whose calls stop working is
   removed from it there, with the D-entry named in the commit.

Local storage: a new version keeps reading every older key format (pre-sync registry, 7.42 `cache` and
`outbox_*`, batch keys, cache parts); a format is dropped only with the user's approval. A new version does
not delete or rewrite keys an older open tab may still write: legacy `outbox_*` keys wait while an open tab
has no `scriptVersion` in its tab object (task 42).

Release order:
1. Additive server SQL first: run the new `supabase/schema.sql` part in the Supabase SQL editor; the clients
   in `tests/client-contract.test.mjs` must pass against it.
2. Then push the client with a higher `@version`; Tampermonkey updates every workstation and the update
   reminder shows the new version in older tabs.
3. Raise `@sync-min-version` only later, with the user's approval, when old clients must stop syncing.
4. Every released client version from 7.43 on adds its RPC call shapes to `tests/client-contract.test.mjs`.

Checks in the client (highlighter 7.46): mixed tabs show "Reload all tabs: different script versions open";
the update reminder reads the header of the published file at most every 6 h ("Update available: ...") and
pauses sync when `@sync-min-version` is above the running version.

### 7.42 as built: tabs and queues (written 2026-11-29 from the code, not run; replaced by the current design, removed by task 28)

Terms: **queue** = a tab's outbox, the storage key `outbox_<tabId>` (`last` write time, `base`, `items`).
**pending** = changes held in the tab's memory, not yet written to its queue. A queue has exactly one owner
(the tab with that id) and one writer; adoption is the only action by a non-owner (send, then delete).

Lifetime of one tab and its queue, in order:

| Step | What happens | Code |
| --- | --- | --- |
| 1. Page loads | The store deletes every empty `outbox_*` key of any tab, then reads cache and all queues into the view (hides cards at once). | `readAllItems(true)` |
| 2. Tab gets its id | `GM_getTab`: no `seenOutboxId` in the tab object means a random id is made and saved. The queue key is `outbox_<id>`; the tab loads that key as its own queue, so a tab that keeps its id owns its old entries again. | `start()` |
| 3. Page tells sync it is ready | Sync schedules a send (if the queue has entries) and runs the orphan check once. A pull since the cache cursor runs once per load; sends wait until it ends. | `store.on('ready')`, `pullAtLoad` |
| 4. An item is added | An encounter (card seen while scrolling) or an eye click goes into pending only (last state per item wins). | `recordEncounter`, `recordMark` |
| 5. Pending becomes the queue | The page code calls `flush()` after each scan (scroll, 1.5 s interval) and sync calls it before a send. It merges pending into the queue value, writes `outbox_<id>`, reads it back, then tells sync "own change". A failed write keeps pending and retries after 5 s, doubling up to 60 s. | `flush()`, `writeOutbox` |
| 6. Send is scheduled | 3 s after the last change, at most 15 s after the first unsent one. | `scheduleSendAfterChange` |
| 7. Send | Waits for the load pull; skips when sync is not set up or paused. Sends the queue in chunks. Each confirmed entry is removed from the queue unless it changed meanwhile; an empty queue key is deleted. Other send triggers: tab becomes hidden, `beforeunload`, "send request" signal from another tab, `online`, Send all, retry (10-20 s; 60 s after HTTP 429). | `sendOwnOutbox`, `removeConfirmed` |
| 8. Page is left | `beforeunload`: if sync is set up and this tab has pending or queued entries, start one more send (not awaited) and ask Chrome to show the leave prompt, except for the script's own auto-reload. Other tabs' queues are not looked at. | `sendBeforeLeaving`, `hasUnsent` |
| 9. Tab dies | The tab object and its entry in `GM_getTabs` go; the queue key stays. | - |

How a queue becomes an orphan and what picks it up. A queue is **closed** when its id is not in
`GM_getTabs`. Every open tab, at its load and then every 60 s (no leader), lists the other queues and adopts
each closed one whose `last` is older than 30 s (age guard: `GM_getTabs` lags about 1 s, C3): it sends the
entries with the queue's `base` (so an old mark resend cannot undo a newer click), then deletes the key unless
the owner wrote it again meanwhile. A failed adoption is not retried at once; the next check tries again.

| Case | Result |
| --- | --- |
| Tab closed, other tabs open | Queue stays; adopted 30-90 s later by whichever tab checks first. If the last send already emptied it, nothing to do. |
| Link click to the next page in the same tab (page unload) | The page and its script are gone; only storage and the tab object remain. Whether the new page has the same tab id is NOT verified: C3 measured reloads only, and only 9 of 23 starts reused the id. Same id: the new page re-owns the queue at step 2 and sends 3 s after load. New id: the old queue is closed and is adopted as in the row above (30 s age guard; the new page's own check at load finds it too once it is older than 30 s). |
| Last tab, window or browser closed, crash | Nothing runs. The queue stays in storage. After a browser restart all tab ids are new (C3), so every old queue is closed; the first loaded page adopts them at its load check. Pending changes not yet flushed (at most the time since the last scan) are lost. |
| Send fails, offline, sync paused, sign-in lost | The queue stays and keeps growing; the status line shows the count and error; retry timers as in step 7. |
| Two tabs adopt the same queue at once | Both send; harmless (an encounter keeps the larger time, a mark resend is guarded by `base`). Both delete; harmless. `adoptingKeys` guards only inside one tab. |
| Owner writes while its queue is adopted | The adopter's delete is skipped when `last` changed; the new entries stay. The one step that is not repeat-safe (the reason D67 drops adoption). |
| Leave prompt | Shown only for the tab being left (step 8), only while it has pending or queued entries. Chrome C4: shown on tab close, window close, reload, navigation. C5 (D47): requests started at hide or in `beforeunload` did arrive, `pagehide` ones did not; so the send started in step 8 often completes while the prompt is open, but this is not guaranteed (D49). |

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

Superseded: snapshot-era client; the current client design is "Current design: batch keys and leader".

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

0. [DROPPED 2026-11-28, D64] Review findings R1-R13 of the snapshot design: obsolete (D42, D57, D63).
1. [DONE] Confirm decisions with the user. Outcome (2026-11-17): option B (Supabase); purge after 7
   days; migration with today's timestamp approved, including the day-7 mass purge; add a manual
   hide-forever mark. Supabase project not yet created.
2. [DONE 2026-11-26] Local storage model (D52), test first, one commit per step:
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
   so there is no shared key to    overwrite.
   5. [DONE 2026-11-26] Backup file version 2 with the new shape; version 1 import assigns now (falls out of
      validation); Merge and Restore by file (D41, D64). Backup reminder: panel line and "Back up now" button when the last download is over 1
   day old. Tests first. [Backup reminder DONE 2026-11-26, commit `2f01131`; the rest of task 5 was done in 2.2.]
6. [OBSOLETE 2026-11-28] Replaced by task 22 (migration steps and the rewritten real-project check).
7. [DONE 2026-11-26, per-record design, D55-D56] Client sync in slices A-D, each test first with a mutation
   check, one commit each (`0e3cbe1`, `b955fe5`, `5a51e84`, `ccc828f`, `e6078b8`, `60a99af`): A sends the own
   outbox; B pull at load into `cache` and merge of confirmed sends; C1 adoption of closed tabs' outboxes
   with `base`, C2 send on hide and leave prompt, C3 status line and Send all; D setup and sign-in, Sync and
   Locally groups, clock check, database size warning. The snapshot-era items in the old text (Sync now
   flow, `sync_write` conflicts, sending slot, first-sync rule, revision checks) are obsolete (D42). Tests:
   about 50 new. Not verified in Chrome (task 10). The failure warning is the red status line.
8. [DROPPED 2026-11-28, D64] Invalid cloud data, Download server data, Overwrite server, Restore from cloud backup.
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
15. [DROPPED 2026-11-28, D63, D64] The database-switch design (cache items moved to a queue, mark conflicts).
    Kept from it: scenario (a) passes (two browsers work offline for weeks, then both sign in to database 1,
    which holds the union); the two `todo` scenarios (b) and (c) are rewritten in task 24 for the rule
    "change the database of a browser: its local data goes first".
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
19. [DROPPED 2026-11-30, D67, D68] One cache writer (D60): the leader is the only cache writer. C10 and C11 were
    run (Chrome checks); the rest of the D60 design is not built.
20. [DROPPED 2026-11-30, D67] Periodic pull: the leader pulls in every round and when a tab becomes leader.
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
    3. [DONE 2026-11-28, commit `6a27dcd`] Real-project check as a script: `tools/real-project-check/check.mjs`
       (12 checks, tests in `tests/real-project-check.test.mjs`, 10 mutation checks): the four tables are
       denied to a stranger, `push_seen`, `set_mark` and `pull` need a login, `keep_alive` works without one,
       a wrong password is refused, sign-in works, `pull` returns a cursor, items and a database id, the server
       clock is within 10 minutes. It asks for URL, key, email and password and stores nothing. Run on the real
       project 2026-11-28: all 12 passed. On this PC (company proxy that re-signs HTTPS) Node needs
       `node --use-system-ca ...`, otherwise it stops with UNABLE_TO_GET_ISSUER_CERT_LOCALLY; the same flag is
       needed for the population script.
    2b. [DONE 2026-11-28] The Supabase project exists, `schema.sql` ran, the user was added, sign-ups are off.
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
    `Send all`), and mark the "Client" section superseded. Check: every step names the code that does it.
27. [TODO] **high** Suspend re-encounters (user decision 2026-11-29, D66): stop recording and sending the
    seen time again for items already known at page load (`recordEncounter` for `seenAtPageLoad` cards in
    `processStateEngine` and `processBuyeeItemRecommendations`). Finding: "Hidden on this page: 97" equals
    "Sync: 97 not sent"; every page load (and every background auto-reload) queues and sends every hidden
    card again, so sent ids grow with pages x hidden items, not with new items; nothing reads the seen time
    for a decision since D57 (grep of `.s`). Test first; local commit. The status-line split into new ids
    and re-encounters (user idea) is then not needed. Check: a page load with only known cards leaves the
    queue empty; new cards and eye clicks still queue and send. Later option (user 2026-11-30): count a
    re-encounter at most once a day per item, kept on the client (task 29).
28. [TODO] **high** Build "Current design: batch keys and leader" (D66-D68; chosen and locked 2026-11-30 after
    comparing options A-E). First decide the open questions O-a to O-g of that section. Then, test first, one
    local commit per step, no push: (1) server: `set_mark` with click time, later click wins, `base` removed;
    repeat and late-arrival tests for `push_seen` and `set_mark` (I8); (2) batch keys written per scan, Restore
    as a batch key, fold on failure (task 34); (3) leader rule with `focusedAt` and the round (send, pull, write
    cache, delete); (4) status line states and Send all; (5) remove the 7.42 queue code and tests (list in the
    section); (6) scroll restoration preference (task 33); (7) one test per invariant I1-I9, each with a
    mutation check. Check: full suite green; scenario tests: two tabs, tab switch during a slow round, offline
    hour, browser restart with leftovers, Send all.
    Build notes (2026-12-01, user: "go as far as you can"; survive context compaction - read these first):
    - Steps: S1 server rules (commit) -> S2 client store and sync rewrite, version 7.43 (commit) -> S3 tasks
      27, 33, 31 (commit) -> S4 full suite, mutation checks, user test steps. Local commits only, no push.
    - S1 DONE 2026-12-01: `schema.sql` (click time, earlier seen time, `mt` in pull), `supabase/drop-all.sql`,
      SQL tests (4 mutations caught), contract and check tools, populate (sends items whose server time is
      later), 7.42 client sends `click_time` (minimal, until S2). 262 tests pass.
    - Server API: `set_mark(item_key, new_mark, click_time bigint)`, the later click wins (`sync_item.mark_time`
      replaces `mark_changed`; `click_time` must lie between 2020 and now + 10 min); an existing row keeps its
      seen time; `push_seen` keeps the EARLIER seen time; `pull` items are `{ s, m, mt }`. The real project is
      clean: drop the objects and run `schema.sql` again (no migration).
    - Storage keys: `batch_<ms>_<random>` `{ items }`; cache parts `cache` (7.42 key, read as a part) and
      `cache_<cursor 9 digits>_<random>` `{ cursor, database, items }`; 7.42 `outbox_*` keys are treated like
      batch keys (read, sent, deleted by the leader). Mixed versions: reload all tabs after the update.
    - Merge rule everywhere (view, backup, round): smaller `s` (first seen), mark with the larger `mt`.
    - Leader: `visibilityState === 'visible' && document.hasFocus()`, else the open tab with the latest
      `focusedAt` (tab object `{ seenTabId, focusedAt }`, `GM_getTabs`); the last answer is kept for
      `beforeunload`. Tick every 3 s: leader, set up, not paused, retry time passed, batch keys exist -> round;
      leader not set up or paused with more than 50 batch keys -> local fold.
    - Round: read batch keys, merge, `push_seen` in chunks of 5,000, `set_mark` per click with `click_time` = `mt`,
      `pull(since cursor)`, database id check, write a cache part, delete exactly the keys read, fold cache parts
      above 8. Failure: fold the keys read (if more than 1), error, retry 10-20 s (429: 60 s).
    - Every page pulls at load; the leader writes a cache part, other tabs keep the rows in memory. Focus: save
      `focusedAt`, run a round with a pull. Each scan lists the keys and reads only keys it has not read yet
      (write-once), so other tabs' items count as known without listeners.
    - Status line: no batch keys = `Sync: all sent HH:MM`; batch keys = `Sync: sending N`; `sync_last_error` =
      red `Sync: N not sent - <error>`. `beforeunload` prompts only in the leader, only while red and batch keys
      exist. Send all = a round now; `online` = a round if leader.
    - Restore = merge as one batch key (Merge button removed; replace later, task 35). Reset local data keeps
      its rule. Tasks 27 (no re-encounters), 33 (`history.scrollRestoration = 'manual'`, panel preference, on by
      default, guarded when `history` is missing), 31 (no read-back) go into S3.
    - Test harness (`tests/userscripts.test.cjs` `scan`, `fakeGm`): add `document.hasFocus`; sync tests of 7.42
      queues (outbox, adoption, send request, leave prompt, status) are rewritten for the new behaviour.
    - S2 DONE 2026-12-01, commit `8c78c92` (highlighter 7.43): batch keys, cache parts, leader by focus and
      `focusedAt`, 3 s tick, round, folds (failed round, cache above 8, local above 50), load pull (memory only
      unless leader), status line from storage, leave prompt only leader + red, Restore as one batch key, Merge
      removed, 7.42 `cache`/`outbox_*` read and sent. Highlighter tests 186 -> 171, full suite 262 -> 247 green
      (about 22 tests of removed mechanisms deleted, about 45 rewritten, new: round, fold, leader, write-once,
      7.42 keys, cache fold, local fold, memory pull). Deviations: sign-in and Reset pull first and send at the
      next tick (a database mismatch pauses before a send); a round asked for by Send all, focus, online or
      sign-in while one is in flight runs right after it (ticks just wait); a round failing without retry
      (sign-in, other 4xx) waits for a new batch key; a removed mark is stored as `none` with its click time;
      click times rise per item so a later click always wins locally.
    - S3 DONE 2026-12-01, commit `75be842`: task 27 (no re-encounters; also ZenMarket detail pages of known
      items), task 33 (`seen_item_start_at_top`, default on, `history.scrollRestoration = 'manual'` at start,
      panel toggle "Start pages at top: on/off"), task 31 (no read-back; failed batch write kept in memory, red
      line "Storage write failed - back up and free space"); a cache fold whose write fails keeps every part.
      Highlighter tests 174, full suite 250 green. Mutation checks (one at a time, each reverted): 19 of 19
      caught - delete keys before confirm (8 tests fail), non-leader sends (3), batch key rewritten (18), max `s`
      in merge (1), no fold on failure (4), cache fold deletes first (1), no cache fold (2), no local fold (1),
      non-leader writes a cache part (2), every tab prompts (1), 7.42 queues ignored (22), status ignores error
      (4), earliest focus leads (6), Restore deletes keys (7), re-encounters back (1), no scroll restoration (1),
      no write-failure line (1), known ZenMarket item recorded (1), batch fold deletes first (1). Open: the
      scroll setting may come too late for a page's first load (script runs at document-idle; reloads of a page
      it already ran on are covered) - check in Chrome with task 37.
31. [TODO] **medium** Storage-write failure (user, 2026-11-29 and 11-30; open question O-d): with D67 every
    write is a small new batch key, or the cache by the leader. Proposal: no read-back (it likely compares only
    Tampermonkey's in-page copy; not verified), no backoff, no put-back; catch the exception, keep the scan's
    items in memory for the next scan, show a red line "Storage write failed - back up and free space".
    Drawback: items kept in memory are lost if the tab closes first (as in 7.42). A failure has never been
    seen; possible causes (not verified): full extension storage, Tampermonkey updated while the page is open.
    Check: a test with a throwing `GM_setValue` shows the line and writes the items at the next scan.
32. [TODO] **low** Cards react to items seen in another tab (user, 2026-11-29): today an item seen in another
    tab is known within one scan (storage change listener, C1: 2-11 ms) and no longer counted for the title
    alarm, but its card is left unchanged until reload (line `if (store.has(key)) return;` in
    `processStateEngine`, D13). Proposal: only when a tab gets focus (never in the background), re-read the
    known items and hide cards whose items became known since the page loaded. Elaborate before building:
    which cards (hidden or painted), the count line, the alarm. Check: two-tab test. Live updates without focus
    are not free (2026-11-30): batch keys and write-once cache keys get new names, so a change listener cannot be
    registered for them in advance; the clean way is one fixed-name signal key rewritten by every batch writer
    (a lost update only drops one signal) plus re-read and repaint; see O-g in "Current design".
33. [TODO] **high** Verify suspected harm (2026-11-29, from reading the code, not run): a background search tab
    that auto-reloads (`location.reload()`, every 5-10 min) gets its scroll position restored by Chrome; the scan
    then marks cards above the screen (`position.bottom < 0`) and, at the page bottom, all visible cards
    (`visibleAtBottomSweep`) as seen, without the user having seen them. New listings appear at the top of a
    search, so they could be marked seen in the background and never alarm. Check: Chrome check with a hidden
    tab scrolled to the bottom, reload, count newly recorded items; D67 invariant I1 removes it either way.
    User decision 2026-11-30: nothing the user did not see may be marked seen; start every page at the top
    (proposal: `history.scrollRestoration = 'manual'` at script start, which also covers F5 and a visible
    tab's auto-reload; I1 alone does not cover a visible tab).
34. [TODO] **medium** Fold on failure (D67, D68): after a failed round the leader writes the merged entries of
    the batch keys it read as one new batch key, then deletes those keys (write first; a brief duplicate is
    harmless by I8). No key-count threshold. Check: 200 batch keys and an offline server end with 1 key holding
    every entry; the next round after the server is back sends all of them.
35. [TODO] **low** Server delete operation (user, 2026-11-30): a separate RPC that deletes the user's items
    (all, or a list), for a Restore that replaces instead of merges and for a later forget feature; D57 (no
    automatic deletion) stays. Check: SQL tests (own rows only, D65).
36. [TODO] **future** More per item (user, 2026-11-30): rethink marks and other attributes of a seen item; the
    server may need a description, link and thumbnail per item.
37. [TODO] **high** Chrome check C12 before building UI-dependent parts (user, 2026-11-30: confirm it is viable
    by clicking through, rather than hunt bugs later). A small check script (precedent: `tools/chrome-checks/`)
    shows in each tab: `document.hasFocus()`, visibility, `focusedAt`, and which tab it thinks leads. User steps:
    switch between script tabs; switch to another site and to another app; tile two windows and scroll the
    unfocused one; close the leader tab; close a window; restart the browser; reload and F5 a scrolled search
    page with `history.scrollRestoration = 'manual'` on Buyee and eBay. Check: at most one tab claims to lead,
    except for a moment at a switch; the page starts at the top after every reload.
38. [TODO] **future** Server push (user, 2026-11-30): other browsers' new items arrive today only through pulls
    (O-h); Supabase Realtime (websocket) could push them. Heavier; consider after task 29 measurements.
40. [DONE 2026-12-01, highlighter 7.44] No backup reminder while the server holds a copy (user, during the
    second-browser test: "Last backup: never" in a browser that had just pulled everything). The reminder is
    hidden while sync is set up, shows no error, and a round succeeded within a day (`sync_last_round_at`, written
    by the leader after every successful round; cleared by Reset local data). Test first (1 new test, failed
    before); mutation checks: dropping the error check or the age check each fail it. 251 tests pass.
41. [DONE 2026-12-01, highlighter 7.45] (user, 2026-12-01) Two Sync-group lines and usage metrics, highlighter 7.45.
    (a) Lines `Received: N items at HH:MM` (last successful round that pulled rows this round did not send,
    i.e. seen or clicked elsewhere; storage key `sync_last_received` `{ at, count }`, leader only) and
    `Checked: HH:MM` (`sync_last_round_at`). (b) Metrics for real use, aimed at redundant transfer and long
    waits: per tab and day in memory, written by that tab to its own key `metrics_<YYYYMMDD>_<tab id>` at most
    once a minute and when the page is hidden or left (an exception to I1 like the verbose log: no item data,
    one writer per key); keys older than 30 days are deleted at load. Counters: requests by kind (push_seen,
    set_mark, pull in a round, pull at load in a non-leader, session refresh) with bytes up and down; pulls with
    0 rows; echo rows (own sent items pulled back); unchanged entries (sent but not pulled back: the server
    already had them); `set_mark` answered null; request time sum, max and count over 2 s; failed rounds and
    retries; unsent age (time from batch key write to its deletion: sum, max); new items, clicks, batch keys
    written, folds (batch and cache) with cache-fold time; rounds by reason. Panel: a Metrics group with today
    and the last 7 days summed over tabs, Copy and Download (JSON).
    Outcome: commits `1591d73` (script, 8 new tests, 2 adjusted: Reset clears `sync_last_received`, group titles),
    `99f7203` (report tool, 4 tests), `032519d` (max counters); tests 251 -> 263 green. Mutations 20 of 20 caught
    after one test fix (sum of max fields was missed at first): echo as unchanged, another tab's key, no 60 s limit,
    no pruning, received with own rows, no write on hidden / pagehide, overwrite instead of add, and 11 more.
    Download format `cross-market-highlighter-metrics` v1: `{ scriptVersion, exportedAt, browser, timezoneOffsetMinutes,
    fields: { name: meaning }, days: { 'YYYY-MM-DD': { total, tabs: { <tab id>: counters } } } }`, flat camelCase
    counters (`pushSeenCount`, `pullLoadEmpty`, `echoRows`, `unsentAgeMaxMs`...), missing = 0; names with `Max` keep
    the maximum. Also counted: `signIn*` requests, `sentEntries`, `receivedRows`. Report: `node tools/metrics-report/
    report.mjs [--json] <files>` merges by browser and day (same tab in two downloads: larger value per counter).
42. [DONE 2026-12-01, highlighter 7.46] Version safety (user, 2026-12-01: several workstations; no breaking change without approval;
    a check on clients). Findings (from the code, not run against old versions):
    - Across workstations only the server API is shared. Clients up to 7.42 call `set_mark` without `click_time`;
      the new function has no default for it, so PostgREST is expected to answer 404 (no matching function; not
      verified). Their marks stay unsent in their outbox (4xx: no retry loop, D55), their seen items still go in;
      server data is not damaged (`push_seen` keeps the earliest time). After updating to 7.43+, the old outbox is
      read as batch keys and its marks are sent with their stored click time (`mt` was already ms in 7.42).
    - Within one browser (tabs not reloaded after an update): a 7.42 tab keeps rewriting its `outbox_<id>` while a
      7.43+ leader may send and delete it: the newest items of that tab can be lost locally (shown as new again);
      the 7.42 tab also rewrites `cache`. No server damage.
    Proposal (to confirm before building):
    (a) Server compatibility gate: `sync_meta.min_client_version` (text, starts at 7.43) returned by `pull`; a client
        older than it pauses sync with "Update the script: Tampermonkey, Check for userscript updates". The client
        also knows the newest `schema_version` it supports and pauses on a newer one.
    (b) Mixed tabs in one browser: every tab saves its script version in its tab object; a leader that sees an open
        tab with another version shows "Reload all tabs: different script versions open" and does not delete
        legacy `outbox_*` keys while an older tab is open.
    (c) Rules for future changes, written into the plan: server changes additive only (new functions, new
        parameters with defaults, new fields); a breaking change (removed or changed parameter, changed meaning,
        changed storage format) needs the user's approval as a D-entry, a `schema_version` or
        `min_client_version` bump, a compatibility table (old client x new server, new client x old server, mixed
        tabs), and a test with the request shapes of the last released client; deploy order: server first when
        additive, then push the client.
    Decided 2026-12-01 (user): build as 7.46 and push when green: (1) rules section plus a request-shape test of
    the 7.45 client against the current `schema.sql`; (2) mixed-tab warning and no deletion of `outbox_*` while an
    older tab is open (tab object gets `scriptVersion`; a tab object without it is older than 7.46); (3) update
    reminder, no server gate: at most every 6 h the client reads the start of the file at its own update URL
    (`GM_info` update URL, the same place Tampermonkey checks), shows "Update available" (sync continues); an
    optional header `// @sync-min-version x.y` in the published file pauses older clients (only when the user
    decides). If the update URL cannot be read (offline, private repository, moved hosting), the check stays
    silent. If the source goes private, Tampermonkey's own auto-update also needs a public update URL: publish
    only the built `.user.js` somewhere public (a releases repository, GitHub Pages, a public Supabase Storage
    object) and point `@updateURL`/`@downloadURL` and `@connect` there; the reminder follows automatically.
    Outcome: commits `08efe91` (section "Compatibility rules" and
    `tests/client-contract.test.mjs`: the 7.45 calls `push_seen`, `set_mark` with `click_time`, repeat, unmark,
    `pull` since 0 and since the cursor, by name against `schema.sql`; a renamed parameter gives HTTP 404 and fails
    it), `5e4becb` (tab object `scriptVersion`; every tab looks at `GM_getTabs` at each tick, at focus and at Send
    all; line "Reload all tabs: different script versions open" (red); while an open tab object has no
    `scriptVersion`, rounds, ticks and the local fold leave `outbox_*` alone), `c255ef8` (update reminder: at load
    and every 60 s when `update_check_at` is 6 h old, GET with `Range: bytes=0-4095`, 15 s timeout, URL from
    `GM_info.scriptUpdateURL` / `script.updateURL` / `script.downloadURL`, else the `@updateURL`; `update_check`
    `{ at, latest, minVersion }`; line "Update available: <latest> (this tab runs <own>) - Tampermonkey: Check for
    userscript updates"; a higher `@sync-min-version` makes the sync status line red "This script version is too old
    for sync: update to <min> or newer (Tampermonkey: Check for userscript updates)", the Sync group title
    "Sync - paused", and skips every round and load pull; `sync_paused` is not used because a successful pull
    clears it; `@connect raw.githubusercontent.com`; README paragraph; I1 notes the update keys as an exception).
    Tests 263 -> 271 green (1 contract, 3 mixed-version, 4 update reminder; 2 adjusted to ignore `update_check_at`
    in write lists). Mutations 6 of 6 caught: delete `outbox_*` with an old tab open (2 tests fail), a tab without
    `scriptVersion` as the same version (3), update line for an equal version (2), no 6 h limit (4), a check
    failure sets the sync error (4), no min-version pause (1). Not pushed: the user pushes 7.46 (no server change).
43. [TODO] **low** (later, user 2026-12-01) Server-based version source for when the script leaves public
    GitHub: every client sends its version with `pull` (new optional parameter), the server keeps the highest
    version seen per user (new column, additive) and returns it; the client shows the higher of this and the
    GitHub check. Must ship before GitHub goes away (a client with only the GitHub check goes silent). Needs one
    migration SQL run by the user; old clients ignore the new field. Install path without GitHub: paste by hand,
    or a public file URL elsewhere (Tampermonkey cannot log in), then point `@updateURL`/`@downloadURL`/`@connect`
    there.
39. [TODO] **high** Simulation of design B before building it (user, 2026-11-30): a seeded, repeatable run of
    many tabs over the local stand-in (fake Supabase in PGlite, `tests/supabase-fake.mjs`) with focus switches,
    tiled unfocused tabs, closes, crashes, browser restarts, slow, lost and failing responses and offline
    periods; storage modelled with delivery delay (C1) and `GM_getTabs` lag (C3). Precedent: the 2026-11-26
    simulation (section "Simulation") and the `fakeBrowser()` harness (D55a). Counts per run: moments with two
    leaders, duplicate sends, batch and cache keys alive (max), folds, rounds, requests; checks: no item lost
    (every recorded item on the server and in the view after a quiet phase), I1-I9 hold at every step. First
    against a small model of B (riskiest part first), then the same scenarios against the real code in task
    28. Check: zero lost items over many seeds; mutation checks (one rewritten cache key, delete before
    confirm, no click time) each produce lost items or broken invariants.
    Model part DONE 2026-12-01: `tools/batch-model-sim/sim.mjs` (CLI: `--seeds --minutes --profile normal|stress
    --mutation name`), test `tests/batch-model-sim.test.mjs` (7 tests, about 17 s). The server is a JavaScript
    model with the target rules (earlier seen time, later click time), not the PGlite stand-in: the stand-in SQL
    still has today's rules until task 28 step 1. Checked: storage per tab with delivery delay, tab list lag, the
    leader rule, rounds, folds, write-once cache keys, page-load pulls (O-h); I2 and I4 at every storage write,
    and after a quiet phase: no batch key left, server seen time = first seen, server mark = latest click, each
    PC's local cache = server. Results: 20 normal + 10 stress seeds x 15 min: 0 violations; every hard case
    occurs (two-leader rounds, aborted rounds, folds, crashes, reloads, lost answers, offline). Broken variants
    caught (stress profile): delete before confirm (seed 1), last-seen rule (seed 1), no click time (seed 1;
    normal profile never, because the two PCs rarely click the same item), one rewritten cache key (seed 6 of
    stress; never in 10 normal seeds - real but rare, as predicted for O-b). Finding on O-i (2026-12-01): the
    focus check is not needed for correctness (0 violations without it) and does not clearly cut traffic:
    10 seeds x 15 min, with / without it: normal 3,105 / 2,887 requests and 9,377 / 14,010 entries the server
    already had; stress 10,622 / 10,058 requests and 231,035 / 143,813 entries; aborted rounds leave their batch
    keys for the next leader to send again. Decided 2026-12-01 (user): drop the focus check for now (the model
    defaults to `focusCheck: false`; the option stays for comparison runs).
    Gaps closed 2026-12-01 (user): a request can be cut by going offline on its way (before the server: not
    applied; after: applied, answer lost); long outages (one in five offline periods lasts 5-30 min); server
    outages for everyone (1-15 min); 3 browsers (CLI `--browsers 3`). Test runs: 20 normal + 10 stress with 2
    browsers, 5 normal + 5 stress with 3 browsers, 15 min each: 0 violations. 20 normal seeds: 654 failed
    rounds, 114 two-leader rounds, 8 cut requests, 19 long outages, 13 server outages, at most 58 batch keys
    alive (during long outages; fold on failure keeps it there). 10 stress seeds with 3 browsers: 1,587 failed
    rounds, 1,381 two-leader rounds, 60 cut requests, at most 69 batch keys. Not modelled: one tab offline while
    another tab of the same browser is online (same network).
29. [TODO] **low** Client counters and a way to analyze them (user, 2026-11-29): new ids met, re-encounters,
    entries sent and confirmed, per page and per day. Idea: an item's age measured as the number of new items
    met since it was last met, instead of days. Needed before any "forget old items" feature.
30. [DROPPED 2026-11-30, D67] Chrome check of simultaneous adoption timers: there is no adoption any more.
24. [DONE 2026-11-28, commits `f4bf193`, `2f9a7fa`, `a462aa6`, `0741ee0`, `e2837d4`] Database id (D59, D64),
    highlighter 7.41 and 7.42:
    24.1 SQL: one-row `sync_meta` (`id` uuid, `created_at`, `schema_version` 1), not reachable directly,
         returned by `pull` as `database`. Check: the existing `todo` SQL test passes without `todo`.
    24.2 Client: the cache stores the id; a cache with a cursor above 0 and no id or another id pauses sync
         (`sync_paused`) with "This browser's data belongs to another database. Use Reset local data in
         the Locally group."; a pull answer without `database` is an error that names `schema.sql`; sends
         (own queue, adopted queues) wait for the page-load pull. Check: the two `todo` scenarios become real
         tests for the rule "change the database: local data goes first" (after Reset the second database
         receives only what the browser sends afterwards); mutation checks.
    24.3 Remove the server snapshots (B): `sync_snapshot`, `sync_take_snapshot`, `snapshots`,
         `restore_snapshot` and the `pull` call, and their 5 SQL tests. Check: 0 hits for `snapshot` in
         `schema.sql` and `sql.test.mjs`; `keep_alive` stays.
    The local stand-in's data folder predates `sync_meta`: delete `tools/supabase-local/data` and refill it
    with the population script (a rehearsal of the migration).
    Outcome: the mismatch rule is "the cache holds anything (a cursor above 0, or any items) and its id is
    missing or differs"; the first version looked at the cursor only and the switch scenario showed that a
    cache holding only confirmed items (cursor 0) slipped through (mutation D1). Sends wait only while a
    pull is in flight (a plain `await` broke two tests that start a send at the same instant). The two
    `todo` scenarios became one real test, "switching database". The test speed-up (database pool, suite
    from about 4 minutes to about 25 s) is in `a462aa6`. Tests 230, all pass; 23 mutation checks each
    failed the intended test.
26. [DONE 2026-11-29, commit `df9c8fd`] Contract test of the sync API with dummy data (user decision 2026-11-29):
    `tools/real-project-check/contract.mjs`, tests in `tests/real-project-contract.test.mjs` (15 tests, 16 mutation
    checks). One scenario, two uses: in `npm test` against the local stand-in with a small item count, and by hand
    against a real project with a **test user**. Ten checks: the test account is empty (otherwise it refuses, so
    the real user is never filled), every push of up to 5,000 items is accepted within 5 s (Supabase gives a
    signed-in API request 8 s), a full pull of 42,000 items returns every item and the right cursor and is fast
    enough, resending unchanged items changes no rows, a mark is set and pulled, repeating a mark answers null,
    clearing a mark is pulled, a stale mark resend is refused, the database id stays the same. It reads the
    test login from `SYNC_TEST_EMAIL` and `SYNC_TEST_PASSWORD` and refuses a login equal to `SYNC_EMAIL`.
    The dummy items cannot be deleted through the API (D57); the wipe is deleting the test user in the
    dashboard (Authentication, Users), which removes its rows (`on delete cascade`). Run:
    `node --use-system-ca tools\real-project-check\contract.mjs` (42,000 items by default, `--items N`).
    Not yet run against the real project.
    Free-plan budget (user reminder 2026-11-29; measured on the stand-in, quota table from the Supabase billing
    docs: Free = 5 GB egress and 500 MB database per month, no API-request quota listed): the contract run is
    about 24 requests and one full pull of 42,000 items is 1.46 MB down (35 bytes per item); the 9 pushes send
    0.83 MB up (upload is not egress). The checks need 11 requests and the population 12 requests with about
    1.5 MB down. Total of all manual real-project runs about 4 MB, under 0.1 % of the egress quota. `npm test`
    never calls Supabase (stand-in only). Run the real contract test once, not in a loop; the dummy rows leave
    with the test user.
25. [DONE 2026-11-28, commit `e2837d4`] Reset local data (D64), highlighter 7.42: button in the Locally group. It
    refuses while other tabs are open (`GM_getTabs`): "Close all other tabs and windows of the sites first";
    otherwise it asks to confirm with the item count and the unsent count (and says the items are gone for
    good when no server is set up), deletes the cache, every queue and the Restore snapshot, clears the
    in-memory state of this tab, clears the sync error, retry time and pause, keeps URL, key, email and
    session, then pulls. Check: tests for the refusal, the cancel, the confirm, the deleted keys, an empty view
    and a refilled view after the pull, and Backup then Reset then Restore giving the same items (Backup,
    Restore and Merge checked against the current storage, D64); mutation checks.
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
- 2026-11-29: User saw the leave prompt after scrolling to the bottom of a search page (97 entries queued)
  and clicking "next page" within the 3 s send delay. Cause: the prompt depends only on the tab being left
  and fires while it has queued entries (D46). Correction of an earlier chat statement: the send started
  in `beforeunload` is not known to fail (C5, D47: such requests arrived). The user wants a simpler model
  than a flag for link clicks; written up in "Tab and queue lifetimes" with questions Q1-Q4; no code change,
  option A (link-click flag) not built.
- 2026-11-30: User test of the deployed 7.35 (main Chrome, still set up for the local stand-in): "Sync: 3303
  not sent - Network error" and a leave prompt on every page and about 10 times when closing the browser.
  Cause: the stand-in (PID 6664) no longer runs and nothing listens on 127.0.0.1:54321 (checked), so every
  send fails and every tab's queue stays non-empty (each tab prompts); re-encounters (95 hidden cards per
  page load, every auto-reload) fill the queues. Workaround without code: Sign out in the Sync group (no
  session = not set up = no send and no prompt in 7.35, line 1117; queues stay). The backup file keeps the
  seen time `s` (the largest over cache and queues, `allItems`). User: Backup and Restore are rare emergency
  operations and may be restricted (no queues, no unsent handling).
- 2026-11-30: User locked the redesign: D67 rewritten, D68 added, section "Current design: batch keys and
  leader" replaces "Multi-tab rules"; "Tab and queue lifetimes" trimmed to "7.42 as built" (its questions
  Q1-Q4 are answered by D67, D68). Removed superseded decisions D2, D3, D5, D7-D12, D14, D15, D43, D46-D48,
  D50, D52-D54, D60, D61; rewrote D49, D55, D56; Glossary moved to batch keys, leader, round, fold; tasks 19,
  20, 30 dropped; 28, 31, 34 rewritten; 35, 36 added. Findings: a slow or offline server makes a second leader
  possible for seconds, so order-independent server writes (click time for marks) keep the data consistent,
  not avoiding duplicate sends; without a click time a late `set_mark` from an old leader can undo a newer
  click; a "last surviving tab" prompt cannot work when the browser closes; rewriting the 1.6 MB cache in
  every round costs about 60-70 ms (C9).
- 2026-11-30: Corrections (user): "no leave prompt" was locked too strongly - the user accepted no prompt per
  tab but asked for a safety net of at most one prompt per browser (O-f open, leader-only-while-red
  recommended); "no live updates" was conditional (O-g open, explainer added). Decided: O-d (drop read-back), O-e
  (first-seen time, server keeps the earlier). Added: known-problem mapping (consensus number 1, FLP, outbox,
  CRDT, LSM), O-h (pull while idle), O-i (single writer by focus), tasks 37 (Chrome check C12) and 38 (server
  push).
- 2026-11-30: Decided O-b (write-once cache keys) and O-f (only the leader prompts, only while red). Added
  task 39: simulation of B with many tabs over the stand-in, counting two-leader moments and duplicates.
- 2026-11-30: Decided O-a (fixed 3 s tick, a round only when batch keys exist), O-c (one batch key per scan),
  O-g (poll on focus now, push later), O-h (every script page pulls at its load, memory only unless leader;
  item pages too), O-i (keep B). Accepted limitation: items seen on one PC shortly before its browser closes,
  or while offline, look new on another PC until sent. Correction: item pages do record seen items (Buyee
  recommendation cards, the ZenMarket item itself). All open questions of "Current design" are decided.
- 2026-12-01: Real project rebuilt by the user: `drop-all.sql` plus the new `schema.sql` (database id
  `ce1995b0`), check 12 of 12 passed; populated from `seen-items-backup-2026-11-30T12-38-34-640Z.json`:
  43,253 items sent in 9 requests, server has every valid item; 1 hide mark in the file was not sent (the
  user re-clicks it). Seen times from 7.42 are roughly last-seen times (re-encounters refreshed them).
- 2026-11-29: Contract test (task 26) run by the user on the real Supabase project (Free plan, test user,
  `node --use-system-ca tools\real-project-check\contract.mjs`): "All 10 checks passed." No statement
  timeout. The test user is to be deleted in the dashboard (the user confirms). Handoff next step 1 done.
- 2026-11-29: The user asked whether account separation is guaranteed. It was only as good as the filters in
  the `security definer` functions (they bypass row security). Decision D65: row policies plus `security
  invoker` functions (test first: 3 new SQL tests failed on the old schema; 3 mutations - policy open to all
  rows, `with check (true)`, `pull` back to definer - each fail one test; 252 tests pass). Migration file
  `supabase/migrate-to-row-policies.sql`, checked in PGlite against the old schema from git. Not yet run on
  the real project (handoff step 2). Local commit not made yet (waiting for approval).
