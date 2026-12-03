# Seen-Item Sync: Working Plan

Companion: [NOTE_UserscriptsSync.md](NOTE_UserscriptsSync.md) (design, decisions, operations; read it first).
Date: 2026-12-01, script 7.46. Older plan content (the 2026-10-24 implementation plan, the 2026-11-17 to
2026-12-01 working plan with its Devlog) is in git history: this file and kb/PLAN_UserscriptsManualSync.md.
Task numbers are the original ones. Working rules: test first with mutation checks for new rules; one local
commit per step; no push, cloud change or real-project run without the user's approval; ASCII only.

## Open tasks

22. [DONE] **high** Finish moving every browser to the real project (absorbs task 10, verification on both
    browsers). Done: backups taken; project created, sign-ups set off (2026-11-28, to reconfirm in task 46);
    real-project check 12/12 (2026-11-28, again 2026-12-01 after the rebuild); contract test 10/10
    (2026-11-29); rebuild with `drop-all.sql` + `schema.sql` and population with 43,253 items (2026-12-01); at
    least one browser pulled everything (seen during task 40). Left, per browser: Send all and Back up,
    close all other tabs, check that 7.46 runs, sign in (Sync, Setup), Reset local data if the red
    database-mismatch line shows. Check: `Stored items` about equal on both browsers and the server; the
    status line turns green after a new item; a hide click on one browser hides the card on the other after
    a reload; Storage group shows cache parts and no batch keys left after a minute.
    Outcome 2026-12-01: user confirmed every browser moved (main Chrome and the second browser).
44. [TODO] **high** Keep-alive job (D22; NOTE 10.8): a daily scheduled call of `keep_alive` with the
    publishable key, outside the repo. Check: `heartbeat.at` in the Table Editor changes on two following
    days.
37. [TODO] **high** Chrome check C12 before relying on focus and scroll behaviour (absorbs the open check of
    task 33): a small check script (precedent `tools/chrome-checks/`) shows per tab `document.hasFocus()`,
    visibility, `focusedAt` and the tab it thinks leads. User steps: switch tabs, switch to another site and
    another app, tile two windows and scroll the unfocused one, close the leader tab, close a window, restart
    the browser; reload and F5 a scrolled search page on Buyee and eBay, and open a search page for the
    first time (the script runs at document-idle, so scroll restoration may come too late on a first load).
    Also: does a hidden search tab whose whole list fits the window record items at its auto-reload through
    the bottom sweep (I1 has no visibility check)? Check: at most one tab claims to lead except for a moment
    at a switch; every page starts at the top; the hidden-tab question answered with a count.
    Simplified 2026-12-01: no separate check script; the 7.46 panel is enough (Storage group line
    `this tab <id>: leader | not leader`, verbose log). Steps given to the user: A F5 on a scrolled search page;
    B auto-reload of a scrolled page (no burst of `scan: wrote batch_` without scrolling); C browser restart with
    restored tabs (the case where the script may run too late); D two tabs, roles swap with focus; E two
    windows, scroll the unfocused one: it records, the leader sends within about 3 s; F another app: the last
    focused tab stays leader.
    Results 2026-12-01 (Buyee, 29 tabs, verbose log 11:50-16:18: 555 loads, 379 rounds, 0 errors): A pass;
    B pass (7 of 555 loads wrote batch keys within 5 s, 34 items, fits new items on the page); C pass (pages at
    top; the "reload all tabs" message showed for a few seconds: task 47); D roles swap with about 1 s overlap
    (tab list lag C3; 4 rounds outside the leader at 16:13:24-25 were the queued-round bug fixed in 7.47);
    E pass; F pass (user suggests a `tab lost focus` log line). Left, other sites (user tested Buyee only, a few
    eBay scrolls): G1 a ZenMarket or Neokyo search showing items seen on Buyee shows them as seen; G2 new items
    scrolled there arrive in a Buyee tab's Received line; G3 an eBay hide click hides the card in the other
    browser.
39. [DONE] **medium** Rest of the simulation task: run the model's hard cases against the real client in the
    test harness (`fakeBrowser()`, fake Supabase): focus switches, two leaders during a slow round, lost
    answers, offline periods, browser restart with leftover batch keys; add the missing I7 test (warning line
    for a round outside the leader). Model part done (see Done). Check: zero lost items and invariants I1-I9
    hold over many seeds; each mutation of the model list fails a test.
    Outcome 2026-12-01: `tests/real-client-sim.mjs` (real script, 2 browsers, many tabs, fake Supabase, virtual
    clock; limitations in its header); npm test 5 seeds x 7 min, about 20 s; CLI 0 violations in 30 seeds x 15 min
    and 4 x 75 min (15 min runs: 4,602 rounds, 2,785 failed, 408 two-leader, 107 crashes, 277 lost answers).
    5 source mutations caught (delete before confirm, max seen merge, tick without leader, re-record known, queued
    round anywhere). Bug fixed in 7.47 (`e2768ab`): a queued round ran after its tab lost leadership.
45. [TODO] **medium** Review the metrics after about a week of real use (task 41 data): Download from every
    browser, `node tools/metrics-report/report.mjs <files>`. Look at requests per hour against the Free-plan
    egress, echo rows and unchanged entries (redundant transfer), unsent age max, failed rounds, cache-fold
    time. Check: a dated findings table in NOTE section 12 and a decision on the 3 s tick and the pull
    cadence (keep or change).
    Preliminary 2026-12-02 (one Chrome, 7.47, about 1.5 days since 7.45): 1,084 requests, 0 failed; load pulls
    765 (71 %), focus rounds 169 of 258; 944 of 1,023 pulls empty (92 %); 211 rows pulled, 148 of them
    echo, 2 received from another browser; about 230 KB down and 17 KB up in total (0.1 % of the egress
    quota per month at this rate); requests avg 1.16 s, 106 over 2 s, max 6.4 s; unsent age avg 2 s, max
    7 s; cache fold max 343 ms. Redundant in request count, not in bytes. Next: JSON from both browsers
    after a week for the per-kind slow counts.
46. [TODO] **medium** Dashboard housekeeping: confirm "Allow new users to sign up" is off. Keep the
    contract-test user (the contract test signs in with it, `SYNC_TEST_EMAIL`/`SYNC_TEST_PASSWORD`; it never
    creates one), but give it a new password, since the old one was in a chat attachment on 2026-11-29.
    Check: the setting reads off; the contract test passes with the new password and the old one is refused.
47. [DONE] **medium** False "reload all tabs" warning: `noteTabVersions` counts a tab whose record is still
    empty (script not started yet, e.g. tabs restored after a browser restart or a new tab loading) as an
    older version; the log shows 92 lines `an older tab without version`. Inferred cause, to confirm in a
    test: Tampermonkey lists such tabs with an empty object. Fix: count a tab as older only if it has a
    `seenTabId` but no `scriptVersion` (pre-7.46 tabs saved `seenTabId`). Also add the `tab lost focus`
    log line (check F). Check: a test with an empty tab record shows no warning; a pre-7.46 record still
    does.
    Outcome 2026-12-02 (7.48): cause confirmed by measurement, not only inferred: C3 data shows empty tab
    objects (`undefined@undefined` in 18 of 64 lists). An empty tab object is now skipped; a non-empty one
    without `scriptVersion` (7.42 `seenOutboxId`, 7.43-7.45 `seenTabId`) still counts as older, so the
    outbox guard keeps working. `tab lost focus` log line added (window blur). Tests: empty object shows no
    line and does not hold back a 7.42 queue; blur is logged.
48. [TODO] **medium** Collision detector instead of qualified keys (proposal 2026-12-01, not decided):
    keep keys `/<id>`; record the marketplace of each observation from the listing URL; optional server
    column `market` (null for old rows and old clients; additive, NOTE section 9). A different market for
    the same key is a collision: log line, metric, panel notice; the server keeps the first market and
    counts conflicts. A null market is filled the first time the item is seen again, so rows still null
    after some months were never seen again (the "obsolete old keys" signal). Data 2026-12-01 backup
    (43,259 IDs, inferred markets by shape): letter + 10 digits 22,972 (Yahoo auctions, 1.00e9-1.25e9),
    `m` + 11 digits 14,407 (Mercari), 22 characters 1,314 (Mercari Shops?), `z` + 9 digits 1,641 (PayPay
    Flea Market? no other letter has many 9-digit IDs), 10 digits only 996 (same range as Yahoo), eBay 1,463,
    `shop:item` 23 and `shop_item` 24 (ZenMarket shops); 0 IDs differ only by case. Only overlap by shape:
    `z` + 9 digits (Flea Market) against old 9-digit Yahoo auctions with letter z. Check: tests for
    detection, backfill and old clients; contract test with and without `market`.
50. [TODO] **medium** K4 against C0 (NOTE section 5.1.1): rows this tab pulls after load hide their cards
    mid-visit, unlike K5. Chrome check: Buyee search, scroll to the middle, let another browser record an
    item whose card is on screen, then one above the screen, then make the page short enough to reach the
    bottom; note whether the page shifts (scroll anchoring) and whether unread cards get recorded (verbose
    log `scan: wrote batch_`). Then decide with the user whether K4 follows K5. Check: findings table in
    NOTE, decision as a D-entry, the K4 tests changed only if the rule changes.
49. [TODO] **low** Self-check for a missing tab object (known gap in NOTE section 5.5; user chose to skip for
    now, 2026-12-02): on each existing look at the tab list (no new timer), a tab checks that its own
    `seenTabId` is listed; missing on two looks in a row (the list lags about 1 s, C3) gives a log warning
    `this tab is not in the tab list`, a metric and a red panel line `This tab is not registered: reload
    it`. Check: tests for missing twice (line shows) and missing once (no line).
35. [TODO] **low** Server delete operation: a separate RPC that deletes the caller's items (all or a list),
    for a Restore that replaces and for a later forget feature; D57 stays (nothing automatic). Needs a
    compatibility table (NOTE section 9). Check: SQL tests (own rows only, D65; unsigned callers refused).
32. [TODO] **low** Cards react to items from other tabs, only when a tab gets focus (never in the
    background): re-read the view and hide cards whose items became known since load. Live updates need a
    fixed-name signal key (batch keys get new names; NOTE section 12). Check: a two-tab test.
    2026-12-02: hiding on focus breaks C0 (NOTE section 5.1.1); any reaction must keep card size and
    position. The user kept K5 as is (a card another tab recorded stays plain until reload).
43. [TODO] **low** Server-based version source for when the script leaves public GitHub: every client sends
    its version with `pull` (new optional parameter), the server keeps the highest version per user (new
    column, additive) and returns it; the client shows the higher of this and the GitHub check. Must ship
    before GitHub goes away. Check: contract test with old and new call shapes; one migration SQL run by
    the user.
13. [TODO] **future** Market-qualified keys `<market>/<id>` in the client (D32; design in
    [PLAN_UserscriptsIdentity.md](PLAN_UserscriptsIdentity.md)): detect the market from the listing URL,
    write qualified keys, look up qualified then empty-market keys, carry marks over as new batch keys.
    Mixed versions treat a qualified-only item as new (a duplicate, harmless); update every browser
    together. Check: tests first, then a compatibility table (NOTE section 9).
    2026-12-01: user prefers not to qualify keys until a collision is shown to happen; task 48 detects it.
36. [TODO] **future** More per item: rethink marks and other attributes; the server may need a
    description, link and thumbnail per item. Check: a design proposal with options for the user.
38. [TODO] **future** Server push (Supabase Realtime, websocket) instead of pulls at load, focus and rounds;
    consider after task 45. Check: a measured reason from the metrics.

## Done (summary)

| Task | Date | Version or commit | What |
| --- | --- | --- | --- |
| 1 | 11-17 | - | Decisions confirmed: Supabase, hide-forever mark. |
| 2 | 11-26 | 7.34 (`29b401e`) | Local storage model: keys `/<id>`, 100-character id cap; later rebuilt by task 28. |
| 3 | 11-26 | 7.34 | Crossed-eye Hide forever button on search cards. |
| 4 | 11-26 | - | Local multi-tab fix: made obsolete by one writer per key. |
| 5 | 11-26 | `2f01131` | Backup version 2, version 1 import, backup reminder. |
| 7 | 11-26 | 7.34 (`0e3cbe1`..`60a99af`) | First sync client (send, pull, status line, setup); its queue design replaced by task 28. |
| 9 | 12-01 | 7.46 | Full suite green: 271 tests, 0 fail, no pre-existing failures left. |
| 11 | 12-01 | docs commit | README describes sync as of 7.46, with the setup steps (D23). |
| 12 | 12-01 | 7.43 | Automatic sync: 3 s tick, load pull, focus round (no Sync now button). |
| 14 | 11-26 | `2555221` | No automatic deletion, client and server (D57). |
| 16 | 11-26 | `df1e1bf` | `createStore` and `createSync` separated from the page (D58). |
| 17 | 11-26 | `7b9586c` | Local Supabase stand-in. |
| 18 | 11-26 | `9604e66` | Storage group in the panel. |
| 21 | 11-27 | 7.40 (`0b98bfc`) | Random 10-20 s retry, 429 60 s, `online` event; queue parts replaced by task 28. |
| 23 | 12-01 | - | Daily use described in one place: NOTE sections 3-6. |
| 24 | 11-28 | 7.41, 7.42 (`f4bf193`, `2f9a7fa`, `0741ee0`, `e2837d4`) | Database id, mismatch pause, server snapshots removed; test speed-up `a462aa6`. |
| 25 | 11-28 | 7.42 (`e2837d4`) | Reset local data. |
| 26 | 11-29 | `df9c8fd` | Contract test tool; real run 10/10. |
| 27 | 12-01 | `75be842` | No re-encounters (D66). |
| 28 | 12-01 | 7.43 (`40c6cee`, `8c78c92`, `75be842`) | Batch keys and leader (D67-D69): server click time and first-seen rules, rounds, folds, cache parts; 19 of 19 mutations caught. |
| 29 | 12-01 | 7.45 | Client counters: done as the task 41 metrics; the re-encounter count and the "age in new items" idea were not built. |
| 31 | 12-01 | `75be842` | Storage write failure: no read-back, red line, items kept for the next scan. |
| 33 | 12-01 | `75be842` | Pages start at the top (toggle, default on); first-load check moved to task 37. |
| 34 | 12-01 | `8c78c92` | Fold on a failed round. |
| 39 (model) | 12-01 | `93af228`, `62deb41`, `038914d` | Model simulation: 0 violations in 40 runs, 4 broken variants caught; focus check dropped. |
| 39 (real client) | 12-01 | 7.47 (`e2768ab`, `5ef5b12`, `c2249c0`) | Real-client simulation in npm test, 5 source mutations caught, I7 test; queued round now re-checks the leader. |
| 40 | 12-01 | 7.44 (`1e719fb`) | No backup reminder while the server holds a copy. |
| 41 | 12-01 | 7.45 (`1591d73`, `99f7203`, `032519d`) | Received and Checked lines, usage metrics, report tool. |
| 42 | 12-01 | 7.46 (`08efe91`, `5e4becb`, `c255ef8`) | Compatibility rules, client contract test, mixed-version warning, update reminder, `@sync-min-version`. |
| 22 | 12-01 | - | Every browser moved to the real project (main Chrome and the second browser). |
| 47 | 12-02 | 7.48 (`634af06`) | No "Reload all tabs" flash after a browser start: empty tab objects skipped; `tab lost focus` log line. |

Dropped: 0, 6, 8, 15 (snapshot era and the database-switch design, D64); 12a (purge, D57); 19, 20, 30
(replaced by the leader design, D67).

## Handoff (2026-12-03)

Goal: the highlighter's seen items and hide marks are the same in every browser of the user (several PCs,
many tabs), through one Supabase project (Free plan); local first; nothing deleted automatically.

Where things stand:
- Published on GitHub `main` (Tampermonkey updates the browsers): highlighter 7.48, item links 1.15. Local
  `main` equals `origin/main` (last `a2d6aa6`); nothing uncommitted in the repo.
- Real project: database id `ce1995b0...`, about 43,560 items; every browser moved (task 22 done).
- Verified in real use (Buyee, 29 tabs, 12-01 log): Chrome checks A-F pass (task 37); 0 failed rounds;
  metrics 12-01/12-02 (one Chrome): 0 failed requests, unsent age max 7 s, about 5 MB a month (task 45
  preliminary). Not verified: ZenMarket, Neokyo, eBay in real use (task 37 G1-G3); 7.48 in a browser start.
- Tests: `npm test` 292 tests, all pass, about 25 s; they never call Supabase.
- Decided 12-02: load pull kept, pulls are deltas from the cursor (D70); empty tab object is a known gap,
  self-check deferred (NOTE 5.5, task 49); item keys stay unqualified until a collision is shown (task 48
  proposes a detector with an optional `market` column, not decided).
- Item links 1.14-1.15 (outside this plan): a Buyee button at the end of Google result titles for Yahoo!
  Auctions, Mercari and PayPay Flea Market links (README section Cross-Platform Item Links). Checked on a
  live Google page with an injected copy; not yet seen by the user with the installed 1.15.
- Other chat (12-02): card rules K1-K6, C0, R1 in NOTE 5.1.1, task 50.

Open questions: task 48 (build the collision detector?); task 46 (rotate the test user's password).

Next steps, each with its check:
1. User: update both scripts in Tampermonkey, restart the browser once. Check: no "Reload all tabs" line;
   Google results for Japanese marketplaces show a Buyee button after the title.
2. Task 44 keep-alive. Check: `heartbeat.at` changes on two following days.
3. Task 46: sign-ups off, new test-user password. Check: setting reads off; contract test passes.
4. Task 37 G1-G3 on ZenMarket, Neokyo, eBay. Check: items seen on Buyee show as seen there.
5. About 2026-12-08, task 45: Metrics, Download in both browsers;
   `node tools/metrics-report/report.mjs <files>`. Check: findings table in NOTE section 12, tick and pull
   cadence decision.

Key files: `Cross-Market-Seen-Item-Highlighter.user.js`, `Cross-Platform-Item-Links.user.js`,
`supabase/schema.sql`, `kb/NOTE_UserscriptsSync.md` (design, decisions D1-D70), this plan,
`tests/userscripts.test.cjs`, `tests/real-client-sim.mjs`, `tools/metrics-report/`.

Constraints and pitfalls:
- Secrets (URL, key, emails, passwords, access token) are never in files or chat; the user sets them as
  environment variables and runs the real-project tools himself. Pushes pass the local pre-push secret
  check (NOTE section 7.3; hook and `.git/info/secret-strings` are local, recreate them in a new clone);
  never bypass it with `--no-verify` without the user's OK. Node behind the company proxy needs
  `--use-system-ca`.
- A push updates every browser at once (Tampermonkey auto-update); ask first. Server changes follow NOTE
  section 9 (additive first; breaking only with a D-entry and the user's approval).
- Another chat may commit to this repo and NOTE at the same time; check `git log` before editing and never
  rewrite its commits.
- JS and test files are CRLF, `supabase/schema.sql` is LF, `kb/` is CRLF; ASCII only.
- `npm test` prints an info symbol; filter with `'^\S+ (tests|pass|fail|todo) \d+'`.
- In tests, `await syncScan(...)` waits for the load pull, plain `scan(...)` does not; tab ids are random,
  so sort expected key lists; verbose-log assertions need `debug_verbose: true`, which adds log writes;
  run mutation checks one after another.
- Google: with cookies rejected, result links are opaque `/goto?url=` links without the item id; the
  user's Chrome gets plain links.

First message for a new chat: "Continue the seen-item sync: read .agent-tmp/userscripts/kb/NOTE_UserscriptsSync.md
and the Handoff in kb/PLAN_UserscriptsSync.md. Start with next step 1 (ask me what I saw), then task 44.
Test first for any code, local commits only, push only after I say so."
## Lessons

- Measure in Chrome before designing: C5 (no request from `pagehide` arrives), C6 (hidden timers run once a
  minute) and C10 (3.6 % and 67 % lost updates on shared keys) each changed the design.
- Never read-modify-write a storage key that several tabs write; write-once keys with one deleter need no
  timing guards.
- Make a second leader harmless instead of impossible: repeat-safe, order-independent server writes (I8)
  turned every race into a duplicate.
- Mutation checks find untested rules: a `>`/`>=` boundary, a purge without the user filter, a mismatch
  rule that looked only at the cursor, a sum of maximum counters were all missed by the first tests.
- Random runs need a stress profile: the single rewritten cache key failed only in a stress seed, never in
  10 normal seeds.
- Find what drives volume before adding UI: re-encounters (97 hidden cards = 97 entries per page load) caused
  the unsent counts and leave prompts, not the prompt logic.
- A cursor is only valid with its database: identify the database and pause on a mismatch instead of
  trusting a number.
- Breaking a client is easy (a parameter without a default gave HTTP 404 to 7.42): keep a contract test of
  the last released client's calls and old storage formats readable.
- Ask before building: the user decides options from a menu with pros, cons and a recommendation; record
  each decision as a D-entry.
