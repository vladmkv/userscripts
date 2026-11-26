import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startLocalSupabase } from '../tools/supabase-local/server.mjs';

async function post(url, body, headers = {}) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json(), date: response.headers.get('date') };
}

test('local Supabase serves sign-in and the sync functions over HTTP and keeps data and sessions across restarts', async t => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'supabase-local-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    let server = await startLocalSupabase({ port: 0, dataDir, quiet: true });
    const { key, email, password } = server;
    assert.equal((await post(`${server.url}/auth/v1/token?grant_type=password`, { email, password: 'wrong' }, { apikey: key })).status, 400);
    const signIn = await post(`${server.url}/auth/v1/token?grant_type=password`, { email, password }, { apikey: key });
    assert.equal(signIn.status, 200);
    const auth = { apikey: key, Authorization: `Bearer ${signIn.body.access_token}` };
    const pushed = await post(`${server.url}/rest/v1/rpc/push_seen`, { entries: { '/h1': Math.floor(Date.now() / 60000) } }, auth);
    assert.equal(pushed.status, 200);
    assert.ok(Date.parse(pushed.date) > 0, 'the Date header feeds the clock check');
    assert.equal((await post(`${server.url}/rest/v1/rpc/push_seen`, { entries: {} }, { apikey: key })).status, 401);
    await server.close();

    server = await startLocalSupabase({ port: 0, dataDir, quiet: true });
    t.after(() => server.close());
    const again = await post(`${server.url}/rest/v1/rpc/pull`, { since: 0 }, auth);
    assert.equal(again.status, 200, 'the session survives a restart');
    assert.deepEqual(Object.keys(again.body.items), ['/h1'], 'the data survives a restart');
    const refreshed = await post(`${server.url}/auth/v1/token?grant_type=refresh_token`, { refresh_token: signIn.body.refresh_token }, { apikey: key });
    assert.equal(refreshed.status, 200, 'the refresh token survives a restart');

    assert.deepEqual(await (await fetch(`${server.url}/__mock/offline/on`)).json(), { offline: true });
    await assert.rejects(post(`${server.url}/rest/v1/rpc/pull`, { since: 0 }, auth), 'offline drops the connection');
    await fetch(`${server.url}/__mock/offline/off`);
    const status = await (await fetch(`${server.url}/__mock/status`)).json();
    assert.equal(status.items, 1);
    assert.equal(status.offline, false);
});
