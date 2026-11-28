import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocalSupabase } from '../tools/supabase-local/server.mjs';
import { populateDatabase } from '../tools/populate-database/populate.mjs';

const SCRIPT = fileURLToPath(new URL('../tools/populate-database/populate.mjs', import.meta.url));
const minute = Math.floor(Date.now() / 60000);

async function startServer(t) {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'populate-'));
    const server = await startLocalSupabase({ port: 0, dataDir, quiet: true });
    t.after(async () => {
        await server.close();
        rmSync(dataDir, { recursive: true, force: true });
    });
    return server;
}

const connection = server => ({ url: server.url, key: server.key, email: server.email, password: server.password });
const backupOf = items => JSON.stringify({ format: 'cross-market-seen-items-backup', version: 2, exportedAt: new Date().toISOString(), itemCount: Object.keys(items).length, items });
const bulk = count => Object.fromEntries(Array.from({ length: count }, (_, index) => [`/n${index}`, { s: minute - 1000 - (index % 500) }]));
const status = async server => (await fetch(`${server.url}/__mock/status`)).json();

async function post(url, body, headers) {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return response.json();
}

async function serverItems(server) {
    const session = await post(`${server.url}/auth/v1/token?grant_type=password`, { email: server.email, password: server.password }, { apikey: server.key });
    const pulled = await post(`${server.url}/rest/v1/rpc/pull`, { since: 0 }, { apikey: server.key, Authorization: `Bearer ${session.access_token}` });
    return pulled.items;
}

test('populate: writes every item in chunks of 5,000, and a second run sends nothing', async t => {
    const server = await startServer(t);
    const backupText = backupOf(bulk(12000));
    const first = await populateDatabase({ ...connection(server), backupText, write: true });
    assert.deepEqual(first.before, { serverItems: 0, missing: 12000, older: 0, serverOnly: 0 });
    assert.deepEqual(first.write, { sent: 12000, requests: 3 });
    assert.deepEqual(first.after, { serverItems: 12000, missing: 0, older: 0, serverOnly: 0 });
    assert.equal(first.ok, true);
    assert.deepEqual(await status(server), { items: 12000, marked: 0, lastChange: 3, offline: false });
    const second = await populateDatabase({ ...connection(server), backupText, write: true });
    assert.deepEqual(second.write, { sent: 0, requests: 0 });
    assert.equal(second.ok, true);
    assert.equal((await status(server)).lastChange, 3, 'no new change numbers');
});

test('populate: without write it only reads and reports what is missing', async t => {
    const server = await startServer(t);
    const report = await populateDatabase({ ...connection(server), backupText: backupOf(bulk(100)) });
    assert.equal(report.before.missing, 100);
    assert.equal(report.write, undefined);
    assert.equal(report.after, undefined);
    assert.equal(report.ok, false);
    assert.deepEqual(await status(server), { items: 0, marked: 0, lastChange: 0, offline: false });
});

test('populate: marks are skipped and counted, their seen time is sent, invalid entries are skipped', async t => {
    const server = await startServer(t);
    const items = {
        '/a': { s: minute - 10, m: 'hide', mt: Date.now() },
        '/b': { s: minute - 20 },
        '/bad key': { s: minute - 30 },
        '/old': { s: 5 },
        nokey: { s: minute - 40 }
    };
    const report = await populateDatabase({ ...connection(server), backupText: backupOf(items), write: true });
    assert.deepEqual(report.file, { entries: 5, valid: 2, invalid: 3, marks: 1 });
    assert.equal(report.write.sent, 2);
    assert.equal(report.ok, true);
    assert.deepEqual(await status(server), { items: 2, marked: 0, lastChange: 1, offline: false });
});

test('populate: a newer time or an extra item on the server is never lowered or removed', async t => {
    const server = await startServer(t);
    await populateDatabase({ ...connection(server), backupText: backupOf({ '/x': { s: minute - 10 }, '/extra': { s: minute - 5 } }), write: true });
    const report = await populateDatabase({ ...connection(server), backupText: backupOf({ '/x': { s: minute - 500 }, '/y': { s: minute - 20 } }), write: true });
    assert.deepEqual(report.before, { serverItems: 2, missing: 1, older: 0, serverOnly: 1 });
    assert.equal(report.write.sent, 1);
    assert.deepEqual(await serverItems(server), {
        '/x': { s: minute - 10, m: null },
        '/extra': { s: minute - 5, m: null },
        '/y': { s: minute - 20, m: null }
    });
});

test('populate: an older time on the server is raised', async t => {
    const server = await startServer(t);
    await populateDatabase({ ...connection(server), backupText: backupOf({ '/x': { s: minute - 500 } }), write: true });
    const report = await populateDatabase({ ...connection(server), backupText: backupOf({ '/x': { s: minute - 10 } }), write: true });
    assert.equal(report.before.older, 1);
    assert.equal(report.after.older, 0);
    assert.equal((await serverItems(server))['/x'].s, minute - 10);
});

test('populate: an unsafe URL is refused before any request, a wrong password is reported, a wrong file is refused', async t => {
    const server = await startServer(t);
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (...args) => { calls.push(args[0]); return realFetch(...args); };
    t.after(() => { globalThis.fetch = realFetch; });
    const backupText = backupOf(bulk(3));
    await assert.rejects(populateDatabase({ ...connection(server), url: 'http://example.com', backupText, write: true }), /project URL/);
    assert.deepEqual(calls, []);
    await assert.rejects(populateDatabase({ ...connection(server), password: 'wrong', backupText, write: true }), /Invalid login credentials/);
    await assert.rejects(populateDatabase({ ...connection(server), backupText: '{"format":"other"}', write: true }), /not a seen-items backup/);
    assert.equal((await status(server)).items, 0);
});

test('populate: the command line is read-only without --go and writes with --go', async t => {
    const server = await startServer(t);
    const dir = mkdtempSync(path.join(tmpdir(), 'populate-file-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'backup.json');
    writeFileSync(file, backupOf(bulk(50)));
    const env = { ...process.env, SYNC_URL: server.url, SYNC_KEY: server.key, SYNC_EMAIL: server.email, SYNC_PASSWORD: server.password };
    const run = (...args) => promisify(execFile)(process.execPath, [SCRIPT, file, ...args], { env });
    const dry = await run();
    assert.match(dry.stdout, /read-only/);
    assert.match(dry.stdout, /50 missing/);
    assert.equal((await status(server)).items, 0);
    const done = await run('--go');
    assert.match(done.stdout, /OK/);
    assert.equal((await status(server)).items, 50);
    assert.doesNotMatch(done.stdout + done.stderr, new RegExp(server.password));
});
