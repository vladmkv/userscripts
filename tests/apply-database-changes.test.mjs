import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createDatabase, USER_A } from './supabase-fake.mjs';
import { applyChanges, projectRef } from '../tools/apply-database-changes/apply.mjs';

const migrationSql = readFileSync(new URL('../supabase/migrate-to-row-policies.sql', import.meta.url), 'utf8');

// Stands in for the Supabase management API: runs the SQL in a database that is put back to the pre-D65 state.
async function startManagementApi(t) {
    const db = await createDatabase();
    await db.exec(`
        alter function public.sync_next_change() security definer;
        alter function public.push_seen(jsonb) security definer;
        alter function public.set_mark(text, text, bigint) security definer;
        alter function public.pull(bigint) security definer;
        drop policy sync_user_own on public.sync_user;
        drop policy sync_item_own on public.sync_item;
        drop policy sync_meta_read on public.sync_meta;
        insert into public.sync_item (user_id, key, seen_at, changed) values ('${USER_A}', '/a1', 30000000, 1);
        insert into public.sync_user (user_id, last_change) values ('${USER_A}', 1);`);
    const requests = [];
    const server = createServer((request, response) => {
        let body = '';
        request.on('data', chunk => (body += chunk));
        request.on('end', async () => {
            requests.push({ url: request.url, auth: request.headers.authorization });
            try {
                const results = await db.exec(JSON.parse(body).query);
                response.end(JSON.stringify(results.at(-1).rows));
            } catch (error) {
                response.statusCode = 400;
                response.end(JSON.stringify({ message: error.message }));
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        server.close();
        await db.close();
    });
    return { apiBase: `http://127.0.0.1:${server.address().port}`, requests, db };
}

test('apply: a run without --go only reads', async t => {
    const api = await startManagementApi(t);
    const result = await applyChanges({ ref: 'abcdefghijklmn', token: 'tok', apiBase: api.apiBase, migrationSql });
    assert.match(result.lines[0], /Before: 1 items, 1 change counters, 0 of 3 row policies, 4 sync functions/);
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].url, '/v1/projects/abcdefghijklmn/database/query');
    assert.equal(api.requests[0].auth, 'Bearer tok');
    assert.equal(Number((await api.db.query('select count(*) as n from public.sync_item')).rows[0].n), 1);
});

test('apply: --go migrates and keeps the data, --wipe also deletes it', async t => {
    const api = await startManagementApi(t);
    const kept = await applyChanges({ ref: 'abcdefghijklmn', token: 'tok', apiBase: api.apiBase, migrationSql, go: true });
    assert.equal(kept.ok, true);
    assert.match(kept.lines.at(-2), /After: 1 items, 1 change counters, 3 of 3 row policies, 0 sync functions/);
    const wiped = await applyChanges({ ref: 'abcdefghijklmn', token: 'tok', apiBase: api.apiBase, migrationSql, go: true, wipe: true });
    assert.equal(wiped.ok, true);
    assert.match(wiped.lines.at(-2), /After: 0 items, 0 change counters/);
    assert.equal((await api.db.query('select count(*)::int as n from public.sync_meta')).rows[0].n, 1, 'the database id stays');
});

test('apply: a server error is reported without the token', async t => {
    const api = await startManagementApi(t);
    await assert.rejects(applyChanges({ ref: 'abcdefghijklmn', token: 'tok', apiBase: api.apiBase, migrationSql: 'select nonsense_column', go: true }), error => /Management API error \(HTTP 400\)/.test(error.message) && !error.message.includes('tok'));
});

test('apply: the project reference comes from SYNC_URL', () => {
    assert.equal(projectRef('https://abcdefghijklmn.supabase.co'), 'abcdefghijklmn');
    assert.throws(() => projectRef('https://example.com'), /SYNC_URL must look like/);
    assert.throws(() => projectRef(undefined), /SYNC_URL must look like/);
});
