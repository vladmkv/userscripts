# Seen-Item Sync and Weekly Purge: Handoff Plan

Companions: [NOTE_Userscripts.md](NOTE_Userscripts.md) (implemented behavior, last full review at v7.24),
[NOTE_UserscriptsSync.md](NOTE_UserscriptsSync.md) (earlier sync design, superseded where it conflicts),
[NOTE_ItemCollector.md](NOTE_ItemCollector.md) (future collector system, separate track).
Date: 2026-11-17. Status: technical design drafted (2026-11-18), awaiting user review; nothing implemented.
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

## Decisions

Current decisions only; the Devlog keeps the dated history, including superseded choices. Details are
in the sections named in the last column.

| # | Date | Decision | Reason | Details |
| --- | --- | --- | --- | --- |
| D1 | 11-17 | Scope is manual browsing only, separate from the collector. | Ship sync and purge without waiting for the collector. | Scope |
| D2 | 11-17 | Purge `seen` entries not encountered for 7 days. | Bounds the registry to about one week (at most about 7,000 IDs). | Local format and purge |
| D3 | 11-17 | Existing IDs get the current time on upgrade; about 7 days later unseen ones are purged at once. | User choice; simplest migration. | Local format and purge |
| D4 | 11-18 | Migration has no separate step: validation turns legacy `"hide"` values and the flat registry into `seen` with now. | One rule covers legacy and corrupt values. | Local format and purge |
| D5 | 11-18 | Registry shape `{ seen: { id: minutes }, hide: [ids], show: [ids] }`. | Explicit schema without magic values. | Local format and purge |
| D6 | 11-18 | Timestamps are whole minutes since the Unix epoch (8 digits). | Exact in JSON, JavaScript, and Postgres; precise enough for a 7-day purge. | Local format and purge |
| D7 | 11-18 | `hide` is never purged; set by a crossed button on each card. | User wants items that return after a week to stay hidden. | Tasks 2-3 |
| D8 | 11-18 | `show` entries are dropped when their ID is purged; no UI for now. | Short list; star feature from an older prototype not in the repo. | Local format and purge |
| D9 | 11-18 | Merge: max time per ID in `seen`, union of each list; an ID in both `hide` and `show` is removed from both. | Merges never lose an added ID; contradictory marks cancel. | Local format and purge |
| D10 | 11-18 | Removed `hide` marks and deleted IDs do not sync. | Accepted cost of union merge. | Sync Safety |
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
| D26 | 11-18 | Server rejects registries that are not `{seen: object, hide: array, show: array}`; `backup2_at` added; no reset function (O2). | A buggy client cannot store garbage; restore can show both backup ages. | Supabase Design |
| D27 | 11-18 | No hard size limit on the registry. Warn only near real limits: panel warning when the database exceeds 400 MB (80% of the Free 500 MB), from `db_bytes` returned by `sync_read`. | User prefers warnings to hard caps; the 500 MB quota is the nearest real limit (3 copies per row). | Limits |
| D28 | 11-18 | Item IDs (the part after `/`, D32) longer than 100 characters are refused by the script like IDs with invalid characters; cloud data containing them is invalid cloud data (D16). | Catches bad page parses before they spread. | Limits |
| D29 | 11-18 | Panel warning when `hide` exceeds 20,000 IDs; no automatic removal. | `hide` is never purged. | Limits |
| D30 | 11-18 | Every Supabase request has a 30 s timeout, counted as a sync failure. | `GM_xmlhttpRequest` has no default timeout. | Limits |
| D31 | 11-18 | Before refreshing the session, reread the stored session; if another tab already refreshed it, use that. | Refresh tokens are single use. | Limits |
| D32 | 11-18 | Keys are `<market>/<id>`, valid if they match `^[a-z0-9]{0,20}/[a-zA-Z0-9_:-]{1,100}$`. Until the script knows markets, every key (legacy and new, including `ebay_<number>`) uses an empty market: `/x123`. Validation (D4) converts legacy `x123` to `/x123`. | Markets can be added later without changing the format, database, or merge; `/` is outside `ID_PATTERN` so parsing is unambiguous. Costs 1 byte per key. | Limits |

Open:
- None. O1 (rotation in `sync_write`) and O2 (database review) decided 2026-11-18: D25, D26.
- None. O3 (limits) decided 2026-11-18: D27-D31.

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

- Value format (revised 2026-11-18): the registry is
  `{ "seen": { "<market>/<id>": <minutes> }, "hide": ["<market>/<id>"], "show": ["<market>/<id>"] }`. `seen` values are the
  last-seen time in whole minutes since the Unix epoch (8 digits). JSON (RFC 8259) defines number syntax
  only; JavaScript reads every number as a 64-bit double (integers exact up to 2^53) and Postgres
  `jsonb` stores numbers as `numeric` (about 2 bytes per 4 digits), so 8-digit minutes are safe
  everywhere. `hide` (hide forever, crossed button on the card) is never purged; membership = in `seen`
  or in `hide`. `show` (show always, no UI for now) entries are dropped when their ID is purged from
  `seen`. Merge: max time per ID in `seen`, union of `hide` and union of `show`; then any ID found in
  both `hide` and `show` is removed from both (neither wins). Membership becomes "key present" instead
  of `=== 'hide'`; update every such check.
- Validation: a `seen` value is valid if it is an integer from 2020-01-01 (`26297280`) to now plus 10
  minutes. Anything else, including legacy `"hide"`, becomes now. A legacy flat registry (no `seen`
  key) is read as `seen`. This is the migration: no separate step; the next save writes the new shape.
  Consequence for the README: about 7 days after upgrading, every item not seen again since is purged at
  once and can show again if it reappears.
- Record encounters: when a card with a known ID is processed, refresh its last-seen time once per page
  visit (a per-visit Set), batched through the existing `pendingWrites` flush. New IDs get the current time.
- Merging two registries follows D9. Use it in `flushPendingWrites`, Merge data, Restore, and sync.
- Purge: remove entries with last-seen older than `PURGE_AFTER_MINUTES = 7 * 24 * 60`. Run it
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

Merge guarantee: a sync never replaces one side with the other. It reads the cloud row and its
`revision`, merges with local (D9), purges, saves locally, then uploads only if `revision` is unchanged;
otherwise it rereads and repeats. Merging never drops an added `seen` ID; only the purge does, and every
browser applies the same rule. The only other removal is an ID marked both `hide` and `show` (D9). No
locks, so no deadlock. Deletions do not propagate: Restore (replace) on one browser cannot remove IDs
from the other (accepted, D10).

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

## Supabase Design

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
  registry   jsonb  not null default '{"seen":{},"hide":[],"show":[]}'::jsonb,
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
  due boolean;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if jsonb_typeof(new_registry) is distinct from 'object'
     or jsonb_typeof(new_registry -> 'seen') is distinct from 'object'
     or jsonb_typeof(new_registry -> 'hide') is distinct from 'array'
     or jsonb_typeof(new_registry -> 'show') is distinct from 'array' then
    raise exception 'registry must be {seen: object, hide: array, show: array}';
  end if;
  update public.seen_registry r set
    registry   = new_registry,
    revision   = r.revision + 1,
    updated_at = now(),
    backup2    = case when rotate and (r.backup1_at is null or r.backup1_at < now() - interval '24 hours') then r.backup1    else r.backup2    end,
    backup2_at = case when rotate and (r.backup1_at is null or r.backup1_at < now() - interval '24 hours') then r.backup1_at else r.backup2_at end,
    backup1    = case when rotate and (r.backup1_at is null or r.backup1_at < now() - interval '24 hours') then r.registry   else r.backup1    end,
    backup1_at = case when rotate and (r.backup1_at is null or r.backup1_at < now() - interval '24 hours') then now()        else r.backup1_at end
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
expected_revision` against the new row, finds a mismatch, and updates nothing (`null`). One row, one
statement: no lost update and no deadlock. Shape and size errors are raised as exceptions (HTTP error),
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
refresh token, expiry), `sync_last_ok_at`, `sync_last_error`, `last_backup_download_at`.
Header: `@grant GM_xmlhttpRequest` and `@connect supabase.co` (Tampermonkey matches subdomains; the
project host is not known when the script is written).

### Sync now (one click)

1. Ensure a valid access token (refresh if expiring within 1 minute).
2. `sync_read`. Validate: object, valid IDs, valid values. If invalid: stop, persistent error, offer
   Download server data, then Overwrite server (`rotate = false`).
3. Clock check against `Date`. If off by more than 10 minutes: warn and stop.
4. Merge cloud into the latest local registry (max per ID), purge, save locally through the same reread
   and merge path as the flush.
5. `sync_write(revision, merged, true)`. On `null`: back to step 2, at most 3 times with a random 1-3 s
   delay, then warning.
6. Store `sync_last_ok_at`; panel shows "Last synced: HH:MM".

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

### Security check (task 6)

With a second test user: `sync_read` returns only that user's own new row; `sync_write` cannot reach
the first user's row; a direct `GET /rest/v1/seen_registry` and `/rest/v1/heartbeat` are denied; sync
RPC calls without a user token are denied; `sync_write` rejects a wrong shape; `sync_read` returns
`db_bytes`;
a stale `expected_revision` returns `null`; `keep_alive` works with only the publishable key. Delete
the test user afterwards.

## Limits (reviewed 2026-11-18)

Limits along the whole path, and whether we check them. "Unverified" means not confirmed in official
docs during planning.

| # | Layer | Limit | Reachable? | Handling |
| --- | --- | --- | --- | --- |
| 1 | ID length | None today (`ID_PATTERN` has no length) | Yes, through a bad page parse | Script refuses IDs over 100 characters (D28) |
| 2 | `hide` list | Never purged, outside `MAX_TRACKED_ITEMS` | Over years or by a bug | Panel warning above 20,000 IDs (D29) |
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
(D28). `hide` and `show` use the same strings. Cross-marketplace collisions remain out of scope
([PLAN_UserscriptsIdentity.md](PLAN_UserscriptsIdentity.md)). Future path for that plan, not part of this
work: write `yahoo/...`, `mercari/...`, `ebay/...`; look up the qualified key first, then the
empty-market key; on a match write the qualified key. Unrefreshed empty-market `seen` entries purge
themselves within 7 days; matched `hide` entries move to the qualified key.

## Test-First Rule

Each implementation task starts by adding failing tests to `tests\userscripts.test.cjs`, then the code
that makes them pass. The highlighter harness already runs the script in `vm` with fake GM storage and
an overridable `Date.now`; add an `options.http` fake as `GM_xmlhttpRequest` that answers sign-in,
refresh, `sync_read`, and `sync_write` from an in-memory row, including conflict, invalid-data, expired
token, and network-error cases.

## Tasks

1. [DONE] Confirm decisions with the user. Outcome (2026-11-17): option B (Supabase); purge after 7
   days; migration with today's timestamp approved, including the day-7 mass purge; add a manual
   hide-forever mark. Supabase project not yet created.
2. [TODO] **high** New registry shape (test first): `seen` with minute timestamps, `hide` and `show`
   lists, validation that turns legacy `"hide"` values and a flat legacy registry into `seen` with now,
   "key present" membership, encounter refresh once per page visit, merge (max per ID, list unions,
   ID in both lists removed from both) in flush/Merge/Restore, 7-day purge of `seen` (also drops
   purged IDs from `show`; never touches `hide`), `MAX_TRACKED_ITEMS` pruning oldest first. Tests:
   legacy conversion persisted, exact 7-day boundary, future and pre-2020 values, `hide` survives purge,
   `show` entry dropped with its purged ID, both-lists conflict, one refresh per visit, ID over 100
   characters refused (D28), `<market>/<id>` keys with empty market and legacy `x123` -> `/x123`
   (D32), panel warning above 20,000 `hide` IDs (D29). Update tests that assert
   `'hide'` values.
3. [TODO] **high** Hide-forever button (test first): a crossed button on each card adds the ID to `hide`
   (decided 2026-11-18). Removing an ID from `hide` does not sync; accepted 2026-11-18. `show` has no
   UI for now. Items that keep appearing already stay hidden because every encounter refreshes them;
   `hide` helps items absent for over a week that return with the same ID.4. [TODO] **high** Local multi-tab fix (test first): `unconfirmedWrites` set, recheck on the next flush,
   requeue missing IDs. Test: another tab overwrites the registry after a verified save.
5. [TODO] **high** Backup file version 2 with timestamps; version 1 import assigns now (falls out of
   validation). Backup reminder: panel line and "Back up now" button when the last download is over 1
   day old. Tests first.
6. [TODO] **medium** Supabase setup by the user following "One-time setup" (including the heartbeat SQL
   and the daily keep-alive task on Windows or Ubuntu; verify `heartbeat.at` updates), then the security
   check from Supabase Design with a second test user. Needs the user; no script changes.
7. [TODO] **medium** Client sync (test first, with the `options.http` fake): setup form, sign-in and
   refresh with single-use refresh tokens, "Sync now" flow steps 1-6, null `sync_write` result treated as
   conflict, at most 3 retries with jitter, clock check, status line, failure warning, 30 s request
   timeout (D30), session reread before refresh (D31), database size warning above 400 MB (D27). Add
   `@grant GM_xmlhttpRequest` and `@connect supabase.co`.
8. [TODO] **medium** Invalid cloud data and backups (test first): stop with persistent error, Download
   server data, explicit Overwrite server (`rotate = false`), Restore from cloud backup
   (`sync_read(with_backups)` merged into local, then a normal sync).
9. [TODO] **medium** Full suite: all highlighter tests pass; the 7 item-links failures are
   pre-existing.
10. [TODO] **medium** Verify in Chrome on both browsers: migration, purge, merge or sync convergence,
    panel status. Back up Tampermonkey data on both browsers first.
11. [TODO] **low** Update README (Supabase setup steps: sign-up, project, SQL, user, script setup;
    day-7 mass purge; deletions and removed hide-forever marks do not sync; report bad data quickly)
    and bump the highlighter version; then ask about commit and push.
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
    4. `hide` and `show`: on an empty-market match, move the entry to the qualified key.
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
