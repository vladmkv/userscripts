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
  seen_at integer not null,                                  -- minutes since epoch, first seen (D6, D68)
  mark    text    check (mark ~ '^[a-z]{1,20}$'),            -- 'hide', 'show', null = unmarked
  mark_time bigint not null default 0,                       -- client time of the click that set the mark (ms, D68)
  changed bigint  not null,                                  -- change number of the last change
  primary key (user_id, key)
);
create index sync_item_changed on public.sync_item (user_id, changed);
alter table public.sync_user enable row level security;
alter table public.sync_item enable row level security;
revoke all on public.sync_user, public.sync_item from anon, authenticated;
-- Row ownership is enforced by the database (D65): a signed-in user sees and writes only their own rows,
-- whatever the functions below do. No delete right: nothing is deleted through the API (D57).
grant select, insert, update on public.sync_user, public.sync_item to authenticated;
create policy sync_user_own on public.sync_user to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy sync_item_own on public.sync_item to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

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
grant select on public.sync_meta to authenticated;
create policy sync_meta_read on public.sync_meta for select to authenticated using (true);

-- Next change number for the caller. Updating the caller's sync_user row locks it until the calling
-- transaction commits, so one user's writes run one after another and their change numbers become
-- visible in increasing order. A pull therefore never skips a number that commits later.
create function public.sync_next_change() returns bigint
language plpgsql set search_path = '' as $$
declare n bigint;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into public.sync_user (user_id) values (auth.uid()) on conflict (user_id) do nothing;
  update public.sync_user set last_change = last_change + 1 where user_id = auth.uid()
  returning last_change into n;
  return n;
end $$;

-- Encounters: { "<key>": <minutes>, ... }. Keeps the earlier (first seen) time; unchanged rows keep their number.
-- Repeats and late arrivals change nothing, on purpose: two leader tabs may send the same batch (D67, I8).
-- Nothing is deleted for its age (D57). Returns the change number used.
create function public.push_seen(entries jsonb) returns bigint
language plpgsql set search_path = '' as $$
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
  where excluded.seen_at < i.seen_at;
  return n;
end $$;

-- One click: sets or clears a mark. click_time is the client time of the click (ms); the later click wins, so a
-- repeated or late send (two leader tabs, a slow server, another PC) never undoes a newer click (D68, I8). An
-- unknown item is created as seen now; a known item keeps its first seen time. Returns null when a click at the
-- same or a later time is already stored.
create function public.set_mark(item_key text, new_mark text, click_time bigint) returns bigint
language plpgsql set search_path = '' as $$
declare
  n       bigint;
  now_min integer := floor(extract(epoch from now()) / 60);
begin
  if new_mark is not null and new_mark !~ '^[a-z]{1,20}$' then raise exception 'invalid mark'; end if;
  if click_time is null or click_time < 1577836800000
     or click_time > floor(extract(epoch from now()) * 1000)::bigint + 600000 then
    raise exception 'invalid click time';
  end if;
  n := public.sync_next_change();
  if exists (select 1 from public.sync_item i
             where i.user_id = auth.uid() and i.key = item_key and i.mark_time >= click_time) then
    return null;
  end if;
  insert into public.sync_item as i (user_id, key, seen_at, mark, mark_time, changed)
  values (auth.uid(), item_key, now_min, new_mark, click_time, n)
  on conflict (user_id, key) do update
    set mark = excluded.mark, mark_time = excluded.mark_time, changed = excluded.changed;
  return n;
end $$;

-- Changes since a change number: { "cursor": N, "items": { "<key>": { "s": minutes, "m": mark, "mt": click ms } },
-- "database": { "id", "created_at", "schema_version" }, "db_bytes": size }. One statement, so cursor and
-- items come from the same snapshot.
create function public.pull(since bigint) returns jsonb
language plpgsql set search_path = '' as $$
declare result jsonb;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select jsonb_build_object(
           'cursor', coalesce((select u.last_change from public.sync_user u where u.user_id = auth.uid()), 0),
           'items', coalesce(jsonb_object_agg(i.key, jsonb_build_object('s', i.seen_at, 'm', i.mark, 'mt', i.mark_time)), '{}'::jsonb),
           'database', (select jsonb_build_object('id', m.id, 'created_at', m.created_at, 'schema_version', m.schema_version)
                        from public.sync_meta m),
           'db_bytes', pg_database_size(current_database()))
    into result
  from public.sync_item i
  where i.user_id = auth.uid() and i.changed > since;
  return result;
end $$;

revoke execute on function public.sync_next_change(), public.push_seen(jsonb), public.set_mark(text, text, bigint), public.pull(bigint) from public, anon;
grant execute on function public.sync_next_change(), public.push_seen(jsonb), public.set_mark(text, text, bigint), public.pull(bigint) to authenticated;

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
