import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acquireDatabase, releaseDatabase, USER_A } from './supabase-fake.mjs';

const scalar = async (db, sql) => Object.values((await db.query(sql)).rows[0])[0];

test('a released database comes back empty with a new database id, and a second one is a different database', async () => {
    const first = await acquireDatabase();
    const user = await scalar(first, 'select current_user');
    const id = await scalar(first, 'select id from public.sync_meta');
    await first.exec(`
        insert into public.sync_user (user_id, last_change) values ('${USER_A}', 5);
        insert into public.sync_item (user_id, key, seen_at, changed) values ('${USER_A}', '/x', 100, 5);
        insert into public.heartbeat (id, at) values (1, now());
        set role authenticated;
        select set_config('request.jwt.claim.sub', '${USER_A}', false);`);
    await releaseDatabase(first);

    const again = await acquireDatabase();
    assert.equal(again, first, 'a released database is reused');
    for (const table of ['sync_user', 'sync_item', 'heartbeat']) {
        assert.equal(await scalar(again, `select count(*)::int from public.${table}`), 0, `${table} is empty`);
    }
    assert.notEqual(await scalar(again, 'select id from public.sync_meta'), id, 'a reused database gets a new id');
    assert.equal(await scalar(again, 'select current_user'), user, 'the role is back to the default');
    assert.equal(await scalar(again, `select coalesce(current_setting('request.jwt.claim.sub', true), '')`), '', 'no user is left set');

    const other = await acquireDatabase();
    assert.notEqual(other, again, 'a database that is in use is not handed out twice');
    await releaseDatabase(again);
    await releaseDatabase(other);
});
