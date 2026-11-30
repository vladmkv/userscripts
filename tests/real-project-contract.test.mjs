import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startLocalSupabase } from '../tools/supabase-local/server.mjs';
import { call } from '../tools/real-project-check/check.mjs';
import { runContract } from '../tools/real-project-check/contract.mjs';

const SCRIPT = fileURLToPath(new URL('../tools/real-project-check/contract.mjs', import.meta.url));

async function startServer(t) {
    const server = await startLocalSupabase({ port: 0, dataDir: null, quiet: true });
    t.after(() => server.close());
    return server;
}

const connection = server => ({ url: server.url, key: server.key, email: server.email, password: server.password });
const failed = report => report.checks.filter(check => !check.ok).map(check => check.name);

// Sits between the test and the stand-in and lets a test change one answer, to prove the contract notices it.
async function startFaulty(t, upstream, change) {
    const proxy = http.createServer((request, response) => {
        let body = '';
        request.on('data', chunk => { body += chunk; });
        request.on('end', async () => {
            const headers = { 'Content-Type': 'application/json' };
            for (const name of ['apikey', 'authorization']) if (request.headers[name]) headers[name] = request.headers[name];
            const answer = await fetch(upstream + request.url, { method: request.method, headers, body: request.method === 'POST' ? body : undefined });
            let reply = { status: answer.status, text: await answer.text(), delayMs: 0 };
            reply = change({ path: request.url, request: body ? JSON.parse(body) : null, ...reply }) ?? reply;
            if (reply.delayMs) await new Promise(resolve => setTimeout(resolve, reply.delayMs));
            response.writeHead(reply.status, { 'Content-Type': 'application/json', Date: answer.headers.get('date') ?? new Date().toUTCString() });
            response.end(reply.text);
        });
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => proxy.close());
    return `http://127.0.0.1:${proxy.address().port}`;
}

test('contract: a correct server passes every scenario with 12,000 dummy items', async t => {
    const server = await startServer(t);
    const report = await runContract({ ...connection(server), items: 12000 });
    assert.deepEqual(failed(report), []);
    assert.deepEqual(report.checks.map(check => check.name), [
        'the test account is empty',
        'every push of up to 5,000 items is accepted in time',
        'a full pull returns every item and the cursor',
        'a full pull is fast enough',
        'resending unchanged items changes no rows',
        'a mark is set and pulled',
        'repeating a click answers null',
        'clearing a mark is pulled',
        'an older click arriving late is refused',
        'the database id stays the same'
    ]);
    assert.equal(report.ok, true);
    assert.equal(report.items, 12000);
});

test('contract: an account that already has data is refused before anything is written', async t => {
    const server = await startServer(t);
    const signedIn = await call('POST', `${server.url}/auth/v1/token?grant_type=password`, { apikey: server.key }, { email: server.email, password: server.password });
    const auth = { apikey: server.key, Authorization: `Bearer ${signedIn.body.access_token}` };
    await call('POST', `${server.url}/rest/v1/rpc/push_seen`, auth, { entries: { '/mine': Math.floor(Date.now() / 60000) - 5 } });
    await assert.rejects(runContract({ ...connection(server), items: 1000 }), /empty test user/);
    const pulled = await call('POST', `${server.url}/rest/v1/rpc/pull`, auth, { since: 0 });
    assert.deepEqual(Object.keys(pulled.body.items), ['/mine'], 'nothing was added');
});

test('contract: an unsafe URL is refused before any request, and a wrong login stops with a message', async t => {
    const server = await startServer(t);
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (...args) => { calls.push(args[0]); return realFetch(...args); };
    t.after(() => { globalThis.fetch = realFetch; });
    await assert.rejects(runContract({ ...connection(server), url: 'http://example.com' }), /project URL/);
    assert.deepEqual(calls, []);
    await assert.rejects(runContract({ ...connection(server), password: 'wrong' }), /Sign-in failed/);
});

test('contract: a server that repeats a mark answer instead of null fails the two checks that rely on it', async t => {
    const server = await startServer(t);
    const url = await startFaulty(t, server.url, ({ path, text }) => (path.endsWith('/rpc/set_mark') && text === 'null' ? { status: 200, text: '7' } : undefined));
    const report = await runContract({ ...connection(server), url, items: 1000 });
    assert.deepEqual(failed(report), ['repeating a click answers null', 'an older click arriving late is refused']);
});

test('contract: a full pull that loses an item fails the completeness check', async t => {
    const server = await startServer(t);
    const url = await startFaulty(t, server.url, ({ path, request, status, text }) => {
        if (!path.endsWith('/rpc/pull') || request.since !== 0) return undefined;
        const answer = JSON.parse(text);
        delete answer.items['/zc0'];
        return { status, text: JSON.stringify(answer) };
    });
    const report = await runContract({ ...connection(server), url, items: 1000 });
    assert.deepEqual(failed(report), ['a full pull returns every item and the cursor']);
});

test('contract: a slow push fails the time check', async t => {
    const server = await startServer(t);
    const url = await startFaulty(t, server.url, ({ path, status, text }) => (path.endsWith('/rpc/push_seen') ? { status, text, delayMs: 500 } : undefined));
    const report = await runContract({ ...connection(server), url, items: 1000, maxMs: 300 });
    assert.deepEqual(failed(report), ['every push of up to 5,000 items is accepted in time']);
});

// Each case changes the answer of one pull and expects exactly one check to notice.
const pullFaults = [
    ['a slow full pull', 'a full pull is fast enough', { maxMs: 300 },
        ({ path, request, status, text }) => (path.endsWith('/rpc/pull') && request.since === 0 ? { status, text, delayMs: 500 } : undefined)],
    ['a full pull with a wrong cursor', 'a full pull returns every item and the cursor', {},
        ({ path, request, status, text }) => {
            if (!path.endsWith('/rpc/pull') || request.since !== 0) return undefined;
            const answer = JSON.parse(text);
            if (Object.keys(answer.items).length === 0) return undefined;
            answer.cursor += 1;
            return { status, text: JSON.stringify(answer) };
        }],
    ['a pull that reports changes for unchanged items', 'resending unchanged items changes no rows', {},
        ({ path, request, status, text }) => {
            if (!path.endsWith('/rpc/pull') || request.since !== 1) return undefined;
            const answer = JSON.parse(text);
            answer.items = { '/zc0': { s: 5, m: null } };
            return { status, text: JSON.stringify(answer) };
        }],
    ['a pull that drops marks', 'a mark is set and pulled', {},
        ({ path, request, status, text }) => {
            if (!path.endsWith('/rpc/pull') || request.since === 0) return undefined;
            const answer = JSON.parse(text);
            for (const item of Object.values(answer.items)) item.m = null;
            return { status, text: JSON.stringify(answer) };
        }],
    ['a pull that keeps a cleared mark', 'clearing a mark is pulled', {},
        ({ path, request, status, text }) => {
            if (!path.endsWith('/rpc/pull') || request.since === 0) return undefined;
            const answer = JSON.parse(text);
            if (answer.items['/zc0']) answer.items['/zc0'].m = 'hide';
            return { status, text: JSON.stringify(answer) };
        }],
    ['a pull that reports another database id each time', 'the database id stays the same', {},
        ({ path, request, status, text }) => {
            if (!path.endsWith('/rpc/pull') || request.since === 0) return undefined;
            const answer = JSON.parse(text);
            answer.database.id = `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`;
            return { status, text: JSON.stringify(answer) };
        }]
];

for (const [fault, expected, options, change] of pullFaults) {
    test(`contract: ${fault} fails exactly the check "${expected}"`, async t => {
        const server = await startServer(t);
        const url = await startFaulty(t, server.url, change);
        const report = await runContract({ ...connection(server), url, items: 1000, ...options });
        assert.deepEqual(failed(report), [expected]);
    });
}

test('contract: a push that the server refuses stops the run with the server message', async t => {
    const server = await startServer(t);
    const url = await startFaulty(t, server.url, ({ path }) => (path.endsWith('/rpc/push_seen') ? { status: 500, text: JSON.stringify({ message: 'canceling statement due to statement timeout' }) } : undefined));
    const report = await runContract({ ...connection(server), url, items: 1000 });
    assert.deepEqual(failed(report), ['every push of up to 5,000 items is accepted in time']);
    assert.match(report.checks.find(check => !check.ok).detail, /statement timeout/);
    assert.equal(report.checks.length, 2, 'nothing else runs after a failed push');
});

test('contract: the command line uses only the test login, prints one line per check and a wipe reminder, and never prints secrets', async t => {
    const server = await startServer(t);
    const env = { ...process.env, SYNC_URL: server.url, SYNC_KEY: server.key, SYNC_TEST_EMAIL: server.email, SYNC_TEST_PASSWORD: server.password };
    delete env.SYNC_EMAIL;
    const run = args => promisify(execFile)(process.execPath, [SCRIPT, ...args], { env });
    const { stdout, stderr } = await run(['--items', '6000']);
    assert.equal(stdout.split('\n').filter(line => line.startsWith('PASS ')).length, 10);
    assert.match(stdout, /All 10 checks passed\./);
    assert.match(stdout, /Delete the test user in the dashboard/);
    assert.doesNotMatch(stdout + stderr, new RegExp(server.password));
    assert.doesNotMatch(stdout + stderr, new RegExp(server.key));
});

test('contract: the command line refuses a test login that equals the real login', async t => {
    const server = await startServer(t);
    const env = { ...process.env, SYNC_URL: server.url, SYNC_KEY: server.key, SYNC_TEST_EMAIL: server.email, SYNC_TEST_PASSWORD: server.password, SYNC_EMAIL: server.email };
    await assert.rejects(promisify(execFile)(process.execPath, [SCRIPT, '--items', '1000'], { env }), error => /real login/.test(error.stderr));
});
