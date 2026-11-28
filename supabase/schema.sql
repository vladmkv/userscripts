-- Seen-item sync schema for Supabase (Postgres). Paste into the Supabase SQL editor once.
-- Design and decisions: kb/PLAN_UserscriptsManualSync.md ("Per-record Sync Design", D41-D47).
-- Tests: tests/sql.test.mjs runs this file in PGlite with a small Supabase emulation.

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
  mark_changed bigint not null default 0,                    -- change number of the last mark change
  primary key (user_id, key)
);
create index sync_item_changed on public.sync_item (user_id, changed);
alter table public.sync_user enable row level security;      -- no policies: direct access denied
alter table public.sync_item enable row level security;
revoke all on public.sync_user, public.sync_item from anon, authenticated;

-- One row per database. Its id tells a browser which database its cache belongs to (D59, D64).
create table public.sync_meta (
  id             uuid        not null default gen_random_uuid(),
  created_at     timestamptz not null default now(),
  schema_version integer     not null default 1
);
create unique index sync_meta_single on public.sync_meta ((true));
insert into public.sync_meta default values;
alter table public.sync_meta enable row level security;
revoke all on public.sync_meta from anon, authenticated;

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

-- Encounters: { "<key>": <minutes>, ... }. Keeps the larger time; unchanged rows keep their number,
-- so resending is harmless. Nothing is deleted for its age (D57). Returns the change number used.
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
  return n;
end $$;

-- One click: sets or clears a mark. Also counts as an encounter (seen_at = now). base (optional, sent only
-- when resending a closed tab's outbox) is the cursor that tab had pulled; the resend is dropped if the
-- mark changed after it, so a late resend never undoes a newer click. Encounters do not count as mark
-- changes. Returns null if dropped or the item already had that mark.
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
               and (i.mark is not distinct from new_mark or i.mark_changed > base)) then
    return null;
  end if;
  insert into public.sync_item as i (user_id, key, seen_at, mark, changed, mark_changed)
  values (auth.uid(), item_key, now_min, new_mark, n, n)
  on conflict (user_id, key) do update
    set mark = excluded.mark, seen_at = greatest(i.seen_at, excluded.seen_at), changed = excluded.changed,
        mark_changed = excluded.mark_changed;
  return n;
end $$;

-- Changes since a change number: { "cursor": N, "items": { "<key>": { "s": minutes, "m": mark } },
-- "database": { "id", "created_at", "schema_version" }, "db_bytes": size }. One statement, so cursor and
-- items come from the same snapshot.
create function public.pull(since bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  perform public.sync_take_snapshot();
  select jsonb_build_object(
           'cursor', coalesce((select u.last_change from public.sync_user u where u.user_id = auth.uid()), 0),
           'items', coalesce(jsonb_object_agg(i.key, jsonb_build_object('s', i.seen_at, 'm', i.mark)), '{}'::jsonb),
           'database', (select jsonb_build_object('id', m.id, 'created_at', m.created_at, 'schema_version', m.schema_version)
                        from public.sync_meta m),
           'db_bytes', pg_database_size(current_database()))
    into result
  from public.sync_item i
  where i.user_id = auth.uid() and i.changed > since;
  return result;
end $$;

revoke execute on function public.sync_next_change() from public, anon, authenticated;
revoke execute on function public.push_seen(jsonb), public.set_mark(text, text, bigint), public.pull(bigint) from public, anon;
grant execute on function public.push_seen(jsonb), public.set_mark(text, text, bigint), public.pull(bigint) to authenticated;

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
  insert into public.sync_item as i (user_id, key, seen_at, mark, changed, mark_changed)
  select auth.uid(), e.key, (e.value ->> 's')::integer, e.value ->> 'm', n, n from jsonb_each(snap) e
  on conflict (user_id, key) do update
    set seen_at = greatest(i.seen_at, excluded.seen_at), mark = excluded.mark, changed = excluded.changed,
        mark_changed = case when i.mark is distinct from excluded.mark then excluded.changed else i.mark_changed end
  where excluded.seen_at > i.seen_at or i.mark is distinct from excluded.mark;
  return n;
end $$;

revoke execute on function public.sync_take_snapshot() from public, anon, authenticated;
revoke execute on function public.snapshots(boolean), public.restore_snapshot(date) from public, anon;
grant execute on function public.snapshots(boolean), public.restore_snapshot(date) to authenticated;

-- Keep-alive (D22): a scheduled job calls keep_alive() daily with the publishable key.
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
