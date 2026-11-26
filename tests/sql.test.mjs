import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

// Runs supabase/schema.sql in PGlite (Postgres in WebAssembly) with a small emulation of Supabase roles,
// auth.uid(), and default grants. Concurrent writers are not covered: PGlite has one connection.
const SCHEMA = new URL('../supabase/schema.sql', import.meta.url);
const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const DAY = 1440;
const nowMin = () => Math.floor(Date.now() / 60000);

const SUPABASE_EMULATION = `
create role anon nologin;
create role authenticated nologin;
create schema auth;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema public, auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
alter default privileges in schema public grant all on tables to anon, authenticated;
alter default privileges in schema public grant all on functions to anon, authenticated;
insert into auth.users values ('${A}'), ('${B}');
`;

const schemaSql = () => readFileSync(SCHEMA, 'utf8');

let db;

async function as(role, sub, sql, params) {
    await db.exec(`set role ${role}`);
    await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [sub || '']);
    try {
        return await db.query(sql, params);
    } finally {
        await db.exec('reset role');
    }
}

const num = v => (v === null ? null : Number(v));
const push = (sub, entries) =>
    as('authenticated', sub, 'select public.push_seen($1::jsonb) as n', [JSON.stringify(entries)]).then(r => num(r.rows[0].n));
const mark = (sub, key, value) =>
    as('authenticated', sub, 'select public.set_mark($1, $2) as n', [key, value]).then(r => num(r.rows[0].n));
const pull = (sub, since) =>
    as('authenticated', sub, 'select public.pull($1) as p', [since]).then(r => r.rows[0].p);
const rawRow = key => db.query('select * from public.sync_item where user_id = $1 and key = $2', [A, key]).then(r => r.rows[0]);

before(async () => {
    db = new PGlite();
    await db.exec(SUPABASE_EMULATION);
    await db.exec(schemaSql());
});

test('push inserts, keeps the larger time, and resends change nothing', async () => {
    const t = nowMin() - 60;
    const n1 = await push(A, { '/p1': t, '/p2': t });
    assert.equal((await rawRow('/p1')).seen_at, t);
    const n2 = await push(A, { '/p1': t - 10 });
    assert.equal((await rawRow('/p1')).seen_at, t, 'older time ignored');
    assert.equal(num((await rawRow('/p1')).changed), n1, 'unchanged row keeps its change number');
    const n3 = await push(A, { '/p1': t + 5 });
    assert.ok(n3 > n2);
    assert.equal(num((await rawRow('/p1')).changed), n3);
    const p = await pull(A, n2);
    assert.deepEqual(Object.keys(p.items), ['/p1'], 'pull since n2 returns only the updated row');
});

test('pull returns changes since a cursor and an empty set when nothing changed', async () => {
    const before = await pull(A, 0);
    const cursor = num(before.cursor);
    assert.ok(cursor > 0);
    const idle = await pull(A, cursor);
    assert.deepEqual(idle.items, {});
    assert.equal(num(idle.cursor), cursor);
    assert.ok(num(idle.db_bytes) > 0);
    await push(A, { '/p3': nowMin() });
    const after = await pull(A, cursor);
    assert.deepEqual(Object.keys(after.items), ['/p3']);
    assert.ok(num(after.cursor) > cursor);
});

test('change numbers increase across calls, so a cursor never skips a change', async () => {
    let cursor = num((await pull(A, 0)).cursor);
    const steps = [
        () => push(A, { '/o1': nowMin() }),
        () => mark(A, '/o1', 'hide'),
        () => push(A, { '/o2': nowMin() }),
        () => mark(A, '/o1', null)
    ];
    for (const step of steps) {
        const n = await step();
        assert.ok(n > cursor, 'each write gets a number above the previous cursor');
        const p = await pull(A, cursor);
        assert.ok(Object.keys(p.items).length >= 1, 'the change is visible to a pull from the old cursor');
        cursor = num(p.cursor);
    }
});

test('set_mark sets, repeats as a no-op, clears, and creates unknown items', async () => {
    const t = nowMin() - 3 * DAY;
    await push(A, { '/m1': t });
    const n1 = await mark(A, '/m1', 'hide');
    assert.ok(n1);
    assert.equal((await rawRow('/m1')).mark, 'hide');
    assert.ok((await rawRow('/m1')).seen_at >= nowMin() - 1, 'marking counts as an encounter');
    assert.equal(await mark(A, '/m1', 'hide'), null, 'same mark again is a no-op');
    assert.equal(num((await rawRow('/m1')).changed), n1);
    assert.ok(await mark(A, '/m1', null));
    assert.equal((await rawRow('/m1')).mark, null);
    assert.ok(await mark(A, '/m-new', 'show'));
    const created = await rawRow('/m-new');
    assert.equal(created.mark, 'show');
    assert.ok(created.seen_at >= nowMin() - 1);
});

test('unmark is visible to a browser that pulls later', async () => {
    await push(A, { '/u1': nowMin() });
    await mark(A, '/u1', 'hide');
    const cursorB = num((await pull(A, 0)).cursor);
    await mark(A, '/u1', null);
    const p = await pull(A, cursorB);
    assert.deepEqual(p.items['/u1'].m, null);
});

test('validation rejects bad keys, marks, times, and shapes', async () => {
    await assert.rejects(push(A, []), /entries must be an object/);
    await assert.rejects(push(A, { '/v1': 'x' }), /invalid seen time/);
    await assert.rejects(push(A, { '/v1': 1.5 }), /invalid seen time/);
    await assert.rejects(push(A, { '/v1': 100 }), /invalid seen time/);
    await assert.rejects(push(A, { '/v1': nowMin() + 60 }), /invalid seen time/);
    await assert.rejects(push(A, { 'no-slash': nowMin() }), /check constraint/);
    await assert.rejects(push(A, { [`/${'a'.repeat(101)}`]: nowMin() }), /check constraint/);
    await assert.rejects(mark(A, '/v1', 'HIDE'), /invalid mark/);
    await assert.rejects(mark(A, 'bad key', 'hide'), /check constraint/);
    assert.ok(await push(A, { 'mercari/m1': nowMin(), '/zen:1-2_x': nowMin() }), 'market prefix and colon accepted');
    assert.ok(await mark(A, '/v2', 'pinned'), 'unknown lowercase mark value accepted');
});

test('purge drops items after 7 days, hide-marked after 180 days', async () => {
    const t = nowMin();
    const rows = [
        ['/old', t - 8 * DAY, null], ['/fresh', t - 6 * DAY, null],
        ['/show-old', t - 8 * DAY, 'show'],
        ['/hide-mid', t - 100 * DAY, 'hide'], ['/hide-old', t - 181 * DAY, 'hide']
    ];
    for (const [key, seen, m] of rows) {
        await db.query('insert into public.sync_item values ($1, $2, $3, $4, 1)', [A, key, seen, m]);
    }
    await db.query('insert into public.sync_item values ($1, $2, $3, null, 1)', [B, '/b-old', t - 8 * DAY]);
    await push(A, { '/trigger': t });
    const bLeft = (await db.query('select key from public.sync_item where user_id = $1', [B])).rows.map(r => r.key);
    assert.ok(bLeft.includes('/b-old'), "A's purge must not touch B's rows");
    await db.query('delete from public.sync_item where user_id = $1', [B]);
    const left = (await db.query('select key from public.sync_item where user_id = $1', [A])).rows.map(r => r.key);
    assert.ok(left.includes('/fresh'));
    assert.ok(left.includes('/hide-mid'));
    for (const gone of ['/old', '/show-old', '/hide-old']) assert.ok(!left.includes(gone), gone);
});

test('users only see and change their own items', async () => {
    await push(B, { '/p1': nowMin() });
    await mark(B, '/u1', 'hide');
    const pb = await pull(B, 0);
    assert.deepEqual(Object.keys(pb.items).sort(), ['/p1', '/u1']);
    assert.equal((await rawRow('/u1')).mark, null, "B's mark did not touch A's row");
    const pa = await pull(A, 0);
    assert.ok(num(pa.cursor) !== num(pb.cursor));
});

test('a reset server reports a cursor below the client cursor', async () => {
    const cursor = num((await pull(A, 0)).cursor);
    const p = await pull(A, cursor + 1000);
    assert.ok(num(p.cursor) < cursor + 1000);
});

test('direct table access, helpers, and anonymous calls are denied', async () => {
    for (const role of ['anon', 'authenticated']) {
        for (const table of ['sync_item', 'sync_user']) {
            await assert.rejects(as(role, A, `select * from public.${table}`), /permission denied/);
            await assert.rejects(as(role, A, `delete from public.${table}`), /permission denied/);
        }
        await assert.rejects(as(role, A, 'select public.sync_next_change()'), /permission denied/);
        await assert.rejects(as(role, A, 'select public.sync_purge()'), /permission denied/);
    }
    await assert.rejects(as('anon', null, 'select public.pull(0)'), /permission denied/);
    await assert.rejects(as('anon', null, `select public.push_seen('{}'::jsonb)`), /permission denied/);
    await assert.rejects(as('anon', null, `select public.set_mark('/x', 'hide')`), /permission denied/);
});

test('scrolling past an item after base does not drop a mark resend (F1)', async () => {
    const base = num((await pull(A, 0)).cursor);
    await push(A, { '/f1': nowMin() });
    const n = await as('authenticated', A, 'select public.set_mark($1, $2, $3) as n', ['/f1', 'hide', base]);
    assert.ok(num(n.rows[0].n), 'an encounter is not a mark change');
    assert.equal((await rawRow('/f1')).mark, 'hide');
    await push(A, { '/f1': nowMin() + 1 });
    const stale = await as('authenticated', A, 'select public.set_mark($1, $2, $3) as n', ['/f1', null, base]);
    assert.equal(stale.rows[0].n, null, 'a mark change after base still drops the resend');
});

test('a resend with an old base never undoes a newer change', async () => {
    await push(A, { '/b1': nowMin() });
    const base = num((await pull(A, 0)).cursor);
    await mark(A, '/b1', 'hide');
    const stale = await as('authenticated', A, 'select public.set_mark($1, $2, $3) as n', ['/b1', null, base]);
    assert.equal(stale.rows[0].n, null, 'item changed after base: resend dropped');
    assert.equal((await rawRow('/b1')).mark, 'hide');
    const fresh = num((await pull(A, 0)).cursor);
    const ok = await as('authenticated', A, 'select public.set_mark($1, $2, $3) as n', ['/b1', null, fresh]);
    assert.ok(num(ok.rows[0].n), 'unchanged since base: applied');
    assert.equal((await rawRow('/b1')).mark, null);
    const created = await as('authenticated', A, 'select public.set_mark($1, $2, $3) as n', ['/b-new', 'hide', 0]);
    assert.ok(num(created.rows[0].n), 'unknown item with a base is created');
    const exact = num((await rawRow('/b-new')).changed);
    const atBase = await as('authenticated', A, 'select public.set_mark($1, $2, $3) as n', ['/b-new', null, exact]);
    assert.ok(num(atBase.rows[0].n), 'base equal to the last change of the item: applied');
});

test('signed-in role without a user is refused', async () => {
    await assert.rejects(as('authenticated', null, 'select public.pull(0)'), /not signed in/);
    await assert.rejects(as('authenticated', null, `select public.push_seen('{}'::jsonb)`), /not signed in/);
    await assert.rejects(as('authenticated', null, `select public.set_mark('/x', 'hide')`), /not signed in/);
    await assert.rejects(as('authenticated', null, 'select * from public.snapshots()'), /not signed in/);
    await assert.rejects(as('authenticated', null, `select public.restore_snapshot(current_date)`), /not signed in/);
});

const snapshots = (sub, withItems = false) =>
    as('authenticated', sub, 'select * from public.snapshots($1)', [withItems]).then(r => r.rows);
const restore = (sub, day) =>
    as('authenticated', sub, 'select public.restore_snapshot($1::date) as n', [day]).then(r => num(r.rows[0].n));
const isoDay = d => d.toISOString().slice(0, 10);

test('first pull of a day takes one snapshot; later pulls that day do not', async () => {
    await db.query('delete from public.sync_snapshot');
    await push(A, { '/s1': nowMin() });
    await pull(A, 0);
    let list = await snapshots(A, true);
    assert.equal(list.length, 1);
    assert.ok(list[0].items['/s1'], 'snapshot holds the items present at the first pull');
    await push(A, { '/s2': nowMin() });
    await pull(A, 0);
    list = await snapshots(A, true);
    assert.equal(list.length, 1, 'no second snapshot on the same day');
    assert.equal(list[0].items['/s2'], undefined, 'snapshot is not refreshed during the day');
});

test('only the newest 2 snapshots are kept, even after a long pause', async () => {
    await db.query('delete from public.sync_snapshot');
    for (const daysAgo of [40, 30]) {
        await db.query(`insert into public.sync_snapshot values ($1, current_date - $2::int, '{}'::jsonb)`, [A, daysAgo]);
    }
    await db.query(`insert into public.sync_snapshot values ($1, current_date - 30, '{}'::jsonb)`, [B]);
    await db.query(`insert into public.sync_snapshot values ($1, current_date - 40, '{}'::jsonb)`, [B]);
    await pull(A, 0);
    const days = (await snapshots(A)).map(r => isoDay(r.day));
    const today = isoDay(new Date());
    assert.equal(days.length, 2);
    assert.equal(days[0], today);
    assert.equal((await snapshots(B)).length, 2, "A's cleanup leaves B's snapshots alone");
    assert.equal((await snapshots(A))[0].items, null, 'items only when asked');
});

test('restore merges a snapshot: old marks return, newer items stay, other browsers pull it', async () => {
    await db.query('delete from public.sync_snapshot');
    await push(A, { '/r1': nowMin(), '/r2': nowMin(), '/r4': nowMin() });
    await mark(A, '/r1', 'hide');
    await pull(A, 0);
    const day = (await snapshots(A))[0].day;
    await mark(A, '/r1', null);
    await mark(A, '/r2', 'show');
    await push(A, { '/r3': nowMin() });
    const cursor = num((await pull(A, 0)).cursor);
    const n = await restore(A, day);
    assert.ok(n > cursor);
    assert.equal((await rawRow('/r1')).mark, 'hide', 'mark from the snapshot restored');
    assert.equal((await rawRow('/r2')).mark, null, 'mark added after the snapshot removed');
    assert.ok(await rawRow('/r3'), 'item added after the snapshot kept');
    const p = await pull(A, cursor);
    assert.equal(p.items['/r1'].m, 'hide', 'restore is visible to a later pull');
    const lateResend = await as('authenticated', A, 'select public.set_mark($1, $2, $3) as n', ['/r1', null, cursor]);
    assert.equal(lateResend.rows[0].n, null, 'a resend from before the restore does not undo it');
    assert.equal(p.items['/r3'], undefined, 'items not in the snapshot are untouched');
    assert.equal(p.items['/r4'], undefined, 'rows equal to the snapshot keep their change number');
});

test('restore of a missing day fails; snapshots are per user', async () => {
    await assert.rejects(restore(A, '2000-01-01'), /no snapshot/);
    await db.query('delete from public.sync_snapshot where user_id = $1', [B]);
    assert.equal((await snapshots(B)).length, 0);
    await assert.rejects(restore(B, isoDay(new Date())), /no snapshot/);
});

test('snapshot table and helper are not reachable directly', async () => {
    for (const role of ['anon', 'authenticated']) {
        await assert.rejects(as(role, A, 'select * from public.sync_snapshot'), /permission denied/);
        await assert.rejects(as(role, A, 'select public.sync_take_snapshot()'), /permission denied/);
    }
    await assert.rejects(as('anon', null, 'select * from public.snapshots()'), /permission denied/);
    await assert.rejects(as('anon', null, `select public.restore_snapshot(current_date)`), /permission denied/);
});

test('keep_alive works with the anonymous role and only touches the heartbeat', async () => {
    const r = await as('anon', null, 'select public.keep_alive() as at');
    assert.ok(r.rows[0].at);
    const count = await db.query('select count(*)::int as n from public.heartbeat');
    assert.equal(count.rows[0].n, 1);
    await assert.rejects(as('anon', null, 'select * from public.heartbeat'), /permission denied/);
});
