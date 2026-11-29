-- One-time migration of a project created with the earlier schema.sql (definer functions, no row policies)
-- to the current one (D65): paste into the Supabase SQL editor and run once. Safe to run again.
-- A project created from the current schema.sql does not need it.

alter function public.sync_next_change() security invoker;
alter function public.push_seen(jsonb) security invoker;
alter function public.set_mark(text, text, bigint) security invoker;
alter function public.pull(bigint) security invoker;

revoke all on public.sync_user, public.sync_item, public.sync_meta from anon, authenticated;
grant select, insert, update on public.sync_user, public.sync_item to authenticated;
grant select on public.sync_meta to authenticated;

drop policy if exists sync_user_own on public.sync_user;
drop policy if exists sync_item_own on public.sync_item;
drop policy if exists sync_meta_read on public.sync_meta;
create policy sync_user_own on public.sync_user to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy sync_item_own on public.sync_item to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy sync_meta_read on public.sync_meta for select to authenticated using (true);

revoke execute on function public.sync_next_change() from public, anon;
grant execute on function public.sync_next_change() to authenticated;
