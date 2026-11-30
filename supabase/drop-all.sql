-- Removes every sync object, so that schema.sql can be run again on a project that has no data to keep.
-- DESTRUCTIVE: all items, marks and change counters of every user are gone. Users and keys stay.
-- Paste into the Supabase SQL editor, run, then paste and run schema.sql.
drop table if exists public.sync_item, public.sync_user, public.sync_meta, public.heartbeat cascade;
drop function if exists public.sync_next_change(), public.push_seen(jsonb), public.set_mark(text, text, bigint),
  public.pull(bigint), public.keep_alive();
