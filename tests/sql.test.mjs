import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase, USER_A as A, USER_B as B } from './supabase-fake.mjs';

// Runs supabase/schema.sql in PGlite with a small emulation of Supabase roles (see supabase-fake.mjs).
// Concurrent writers are not covered: PGlite has one connection.
const DAY = 1440;
const nowMin = () => Math.floor(Date.now() / 60000);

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
// Click times rise by 1 ms per call unless a test passes its own.
let lastClick = Date.now() - 3600000;
const mark = (sub, key, value, clickTime = ++lastClick) =>
    as('authenticated', sub, 'select public.set_mark($1, $2, $3) as n', [key, value, clickTime]).then(r => num(r.rows[0].n));
const pull = (sub, since) =>
    as('authenticated', sub, 'select public.pull($1) as p', [since]).then(r => r.rows[0].p);
const rawRow = key => db.query('select * from public.sync_item where user_id = $1 and key = $2', [A, key]).then(r => r.rows[0]);

before(async () => {
    db = await createDatabase();
});

test('push inserts, keeps the earlier (first seen) time, and repeats or later times change nothing', async () => {
    const t = nowMin() - 60;
    const n1 = await push(A, { '/p1': t, '/p2': t });
    assert.equal((await rawRow('/p1')).seen_at, t);
    const n2 = await push(A, { '/p1': t + 10 });
    assert.equal((await rawRow('/p1')).seen_at, t, 'a later time is ignored');
    assert.equal(num((await rawRow('/p1')).changed), n1, 'unchanged row keeps its change number');
    await push(A, { '/p1': t });
    assert.equal(num((await rawRow('/p1')).changed), n1, 'a repeat changes nothing');
    const n3 = await push(A, { '/p1': t - 5 });
    assert.ok(n3 > n2);
    assert.equal((await rawRow('/p1')).seen_at, t - 5, 'an earlier time from a late send wins');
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

test('set_mark: the later click wins; a repeat or an older click changes nothing; unknown items are created', async () => {
    const t = nowMin() - 3 * DAY;
    const click = Date.now() - 600000;
    await push(A, { '/m1': t });
    const n1 = await mark(A, '/m1', 'hide', click);
    assert.ok(n1);
    const row = await rawRow('/m1');
    assert.equal(row.mark, 'hide');
    assert.equal(Number(row.mark_time), click);
    assert.equal(row.seen_at, t, 'a click keeps the first seen time');
    assert.equal(await mark(A, '/m1', 'hide', click), null, 'the same click again is a no-op');
    assert.equal(await mark(A, '/m1', null, click - 1), null, 'an older click arriving late is ignored');
    assert.equal((await rawRow('/m1')).mark, 'hide');
    assert.equal(num((await rawRow('/m1')).changed), n1);
    assert.ok(await mark(A, '/m1', null, click + 1));
    assert.equal((await rawRow('/m1')).mark, null);
    assert.ok(await mark(A, '/m-new', 'show', click + 2));
    const created = await rawRow('/m-new');
    assert.equal(created.mark, 'show');
    assert.ok(created.seen_at >= nowMin() - 1, 'an unknown item counts as seen now');
    const pulled = await pull(A, 0);
    assert.deepEqual(pulled.items['/m-new'], { s: created.seen_at, m: 'show', mt: click + 2 }, 'pull returns the click time');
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
    await assert.rejects(mark(A, '/v1', 'hide', 5), /invalid click time/, 'a click before 2020');
    await assert.rejects(mark(A, '/v1', 'hide', Date.now() + 3600000), /invalid click time/, 'a click an hour ahead');
    await assert.rejects(mark(A, '/v1', 'hide', null), /invalid click time/);
    assert.ok(await push(A, { 'mercari/m1': nowMin(), '/zen:1-2_x': nowMin() }), 'market prefix and colon accepted');
    assert.ok(await mark(A, '/v2', 'pinned'), 'unknown lowercase mark value accepted');
});

test('pull reports the same database id and metadata every time; another database has another id', async () => {
    const first = await pull(A, 0);
    const again = await pull(A, 0);
    assert.match(first.database.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(again.database.id, first.database.id);
    assert.equal(first.database.schema_version, 1);
    assert.ok(Date.parse(first.database.created_at) > 0);
    const other = await createDatabase();
    try {
        await other.exec('set role authenticated');
        await other.query(`select set_config('request.jwt.claim.sub', $1, false)`, [A]);
        const otherPull = (await other.query('select public.pull(0) as p')).rows[0].p;
        assert.notEqual(otherPull.database.id, first.database.id);
    } finally {
        await other.close();
    }
    const meta = await as('authenticated', A, 'select id from public.sync_meta');
    assert.equal(meta.rows.length, 1, 'a signed-in user can read the database id row');
    await assert.rejects(db.exec('insert into public.sync_meta default values'), /unique|duplicate/i, 'a database has one id row');
});

test('old items are never purged', async () => {
    const t = nowMin();
    const rows = [['/old', t - 400 * DAY, null], ['/show-old', t - 400 * DAY, 'show'], ['/hide-old', t - 400 * DAY, 'hide']];
    for (const [key, seen, m] of rows) {
        await db.query('insert into public.sync_item (user_id, key, seen_at, mark, changed) values ($1, $2, $3, $4, 1)', [A, key, seen, m]);
    }
    await push(A, { '/trigger': t });
    await mark(A, '/trigger', 'hide');
    const left = (await db.query('select key from public.sync_item where user_id = $1', [A])).rows.map(r => r.key);
    for (const kept of ['/old', '/show-old', '/hide-old']) assert.ok(left.includes(kept), kept);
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

test('the database itself limits every signed-in user to their own rows', async () => {
    await push(A, { '/own-a': nowMin() });
    await push(B, { '/own-b': nowMin() });
    const countA = Number((await db.query('select count(*) as n from public.sync_item where user_id = $1', [A])).rows[0].n);
    assert.ok(countA > 1);
    const asB = sql => as('authenticated', B, sql);
    const seen = await asB('select distinct user_id from public.sync_item');
    assert.deepEqual(seen.rows.map(r => r.user_id), [B], 'a table read shows only the caller rows');
    assert.deepEqual((await asB('select user_id from public.sync_user')).rows.map(r => r.user_id), [B]);
    await db.exec('create function public.leaky() returns bigint language sql as $$ select count(*) from public.sync_item $$');
    try {
        const leaked = Number((await asB('select public.leaky() as n')).rows[0].n);
        assert.ok(leaked < countA, 'a function that forgets the filter still sees only the caller rows');
    } finally {
        await db.exec('drop function public.leaky()');
    }
    await assert.rejects(asB(`insert into public.sync_item (user_id, key, seen_at, changed) values ('${A}', '/forged', 1, 1)`), /row-level security/);
    const hideA = () => db.query(`select count(*)::int as n from public.sync_item where user_id = $1 and mark = 'hide'`, [A]).then(r => r.rows[0].n);
    const hideBefore = await hideA();
    assert.equal((await asB(`update public.sync_item set mark = 'hide' where user_id = '${A}'`)).affectedRows, 0);
    assert.equal(await hideA(), hideBefore, "A's marks are unchanged");
    assert.equal((await db.query('select count(*)::int as n from public.sync_item where user_id = $1', [A])).rows[0].n, countA, "A's rows are unchanged");
});

test('sync functions run as the caller, so the table rules apply to them', async () => {
    const r = await db.query(`select proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosecdef order by 1`);
    assert.deepEqual(r.rows.map(x => x.proname), ['keep_alive']);
});

test('deleting, writing the database id, anonymous access, and unsigned calls are denied', async () => {
    for (const table of ['sync_item', 'sync_user', 'sync_meta']) {
        await assert.rejects(as('anon', A, `select * from public.${table}`), /permission denied/);
        await assert.rejects(as('authenticated', A, `delete from public.${table}`), /permission denied/);
    }
    await assert.rejects(as('authenticated', A, 'update public.sync_meta set schema_version = 2'), /permission denied/);
    await assert.rejects(as('authenticated', A, 'insert into public.sync_meta default values'), /permission denied/);
    await assert.rejects(as('anon', A, 'select public.sync_next_change()'), /permission denied/);
    await assert.rejects(as('anon', null, 'select public.pull(0)'), /permission denied/);
    await assert.rejects(as('anon', null, `select public.push_seen('{}'::jsonb)`), /permission denied/);
    await assert.rejects(as('anon', null, `select public.set_mark('/x', 'hide', ${Date.now()})`), /permission denied/);
});

test('a late click from another browser never undoes a newer one, whatever the arrival order', async () => {
    const click = Date.now() - 300000;
    await push(A, { '/b1': nowMin() });
    assert.ok(await mark(A, '/b1', 'hide', click + 100), 'the newer click arrives first');
    assert.equal(await mark(A, '/b1', null, click + 50), null, 'the older click arrives late and is ignored');
    assert.equal((await rawRow('/b1')).mark, 'hide');
    assert.ok(await mark(A, '/b2', null, click + 50), 'in the other order');
    assert.ok(await mark(A, '/b2', 'hide', click + 100));
    assert.equal((await rawRow('/b2')).mark, 'hide', 'both orders end the same');
});

test('signed-in role without a user is refused', async () => {
    await assert.rejects(as('authenticated', null, 'select public.pull(0)'), /not signed in/);
    await assert.rejects(as('authenticated', null, `select public.push_seen('{}'::jsonb)`), /not signed in/);
    await assert.rejects(as('authenticated', null, `select public.set_mark('/x', 'hide', ${Date.now()})`), /not signed in/);
});

test('keep_alive works with the anonymous role and only touches the heartbeat', async () => {
    const r = await as('anon', null, 'select public.keep_alive() as at');
    assert.ok(r.rows[0].at);
    const count = await db.query('select count(*)::int as n from public.heartbeat');
    assert.equal(count.rows[0].n, 1);
    await assert.rejects(as('anon', null, 'select * from public.heartbeat'), /permission denied/);
});
