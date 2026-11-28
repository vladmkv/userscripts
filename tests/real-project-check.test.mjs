import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startLocalSupabase } from '../tools/supabase-local/server.mjs';
import { checkProject } from '../tools/real-project-check/check.mjs';

const SCRIPT = fileURLToPath(new URL('../tools/real-project-check/check.mjs', import.meta.url));

async function startServer(t) {
    const server = await startLocalSupabase({ port: 0, dataDir: null, quiet: true });
    t.after(() => server.close());
    return server;
}

const connection = server => ({ url: server.url, key: server.key, email: server.email, password: server.password });
const failed = report => report.checks.filter(check => !check.ok).map(check => check.name);

test('real-project check: a correctly set up project passes every check', async t => {
    const server = await startServer(t);
    const report = await checkProject(connection(server));
    assert.deepEqual(failed(report), []);
    assert.equal(report.ok, true);
    assert.deepEqual(report.checks.map(check => check.name), [
        'direct table read is denied: sync_user',
        'direct table read is denied: sync_item',
        'direct table read is denied: sync_meta',
        'direct table read is denied: heartbeat',
        'sync functions need a signed-in user: push_seen',
        'sync functions need a signed-in user: set_mark',
        'sync functions need a signed-in user: pull',
        'keep_alive works without signing in',
        'a wrong password is refused',
        'sign-in works',
        'pull answers with a cursor, items and a database id',
        'the server clock is within 10 minutes of this PC'
    ]);
});

test('real-project check: a project that leaks data or accepts anyone fails the checks that matter', async t => {
    const leaky = http.createServer((request, response) => {
        request.resume();
        request.on('end', () => {
            response.writeHead(200, { 'Content-Type': 'application/json' });
            response.end('[]');
        });
    });
    await new Promise(resolve => leaky.listen(0, '127.0.0.1', resolve));
    t.after(() => leaky.close());
    const report = await checkProject({ url: `http://127.0.0.1:${leaky.address().port}`, key: 'k', email: 'me@example.com', password: 'pw' });
    assert.equal(report.ok, false);
    const names = failed(report);
    assert.ok(names.includes('direct table read is denied: sync_item'));
    assert.ok(names.includes('sync functions need a signed-in user: push_seen'));
    assert.ok(names.includes('keep_alive works without signing in'), 'a body that is no timestamp is not keep_alive');
    assert.ok(names.includes('a wrong password is refused'));
    assert.ok(names.includes('sign-in works'));
    assert.ok(!report.checks.some(check => check.name === 'pull answers with a cursor, items and a database id'), 'nothing is pulled without a session');
});

test('real-project check: a pull answer without a database id and a server clock 20 minutes off both fail, with a hint', async t => {
    const startMini = async ({ withDatabase, dateOffsetMs }) => {
        const mini = http.createServer((request, response) => {
            let body = '';
            request.on('data', chunk => { body += chunk; });
            request.on('end', () => {
                const send = (status, value) => {
                    response.writeHead(status, { 'Content-Type': 'application/json', Date: new Date(Date.now() + dateOffsetMs).toUTCString() });
                    response.end(JSON.stringify(value));
                };
                const signedIn = request.headers.authorization?.startsWith('Bearer ');
                if (request.url.startsWith('/auth/v1/token')) {
                    return JSON.parse(body).password === 'pw' ? send(200, { access_token: 'token' }) : send(400, { error: 'invalid_grant' });
                }
                if (request.url.endsWith('/rpc/keep_alive')) return send(200, new Date().toISOString());
                if (request.url.endsWith('/rpc/pull') && signedIn) {
                    return send(200, { cursor: 0, items: {}, ...(withDatabase ? { database: { id: '00000000-0000-4000-8000-000000000001' } } : {}) });
                }
                return send(request.url.startsWith('/rest/v1/rpc/') ? 401 : 404, { message: 'denied' });
            });
        });
        await new Promise(resolve => mini.listen(0, '127.0.0.1', resolve));
        t.after(() => mini.close());
        return { url: `http://127.0.0.1:${mini.address().port}`, key: 'k', email: 'me@example.com', password: 'pw' };
    };
    const good = await checkProject(await startMini({ withDatabase: true, dateOffsetMs: 0 }));
    assert.deepEqual(failed(good), [], 'the stand-in server of this test passes');
    const noDatabase = await checkProject(await startMini({ withDatabase: false, dateOffsetMs: 0 }));
    assert.deepEqual(failed(noDatabase), ['pull answers with a cursor, items and a database id']);
    assert.match(noDatabase.checks.find(check => !check.ok).detail, /schema\.sql/);
    const skewed = await checkProject(await startMini({ withDatabase: true, dateOffsetMs: 20 * 60000 }));
    assert.deepEqual(failed(skewed), ['the server clock is within 10 minutes of this PC']);
});

test('real-project check: an unsafe URL is refused before any request, and a wrong password stops after the failed sign-in', async t => {
    const server = await startServer(t);
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (...args) => { calls.push(args[0]); return realFetch(...args); };
    t.after(() => { globalThis.fetch = realFetch; });
    await assert.rejects(checkProject({ ...connection(server), url: 'http://example.com' }), /project URL/);
    assert.deepEqual(calls, []);
    const report = await checkProject({ ...connection(server), password: 'wrong' });
    assert.ok(failed(report).includes('sign-in works'));
    assert.equal(report.ok, false);
});

test('real-project check: the command line prints one line per check, exits 0 on success and never prints the password', async t => {
    const server = await startServer(t);
    const env = { ...process.env, SYNC_URL: server.url, SYNC_KEY: server.key, SYNC_EMAIL: server.email, SYNC_PASSWORD: server.password };
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [SCRIPT], { env });
    assert.equal(stdout.split('\n').filter(line => line.startsWith('PASS ')).length, 12);
    assert.match(stdout, /All 12 checks passed/);
    assert.doesNotMatch(stdout + stderr, new RegExp(server.password));
    assert.doesNotMatch(stdout + stderr, new RegExp(server.key));
});
