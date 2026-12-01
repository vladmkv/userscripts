import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeSupabase } from './supabase-fake.mjs';

// The exact RPC calls of every released client from 7.43 on, run against the current supabase/schema.sql
// (PGlite with the Supabase role emulation; arguments by name as PostgREST passes them). A failing case means
// a breaking server change, which needs the user's approval (kb/PLAN_UserscriptsManualSync.md, "Compatibility
// rules"). A new client release adds its call shapes here.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isInteger = value => Number.isInteger(value);

// Result types the client relies on, per function.
const RESULTS = {
    push_seen: body => assert.ok(isInteger(body), `push_seen returns a number, got ${JSON.stringify(body)}`),
    set_mark: body => assert.ok(body === null || isInteger(body), `set_mark returns a number or null, got ${JSON.stringify(body)}`),
    pull: body => {
        assert.ok(body !== null && typeof body === 'object', 'pull returns an object');
        assert.ok(isInteger(body.cursor), 'pull has a numeric cursor');
        assert.ok(body.items !== null && typeof body.items === 'object', 'pull has items');
        for (const [key, row] of Object.entries(body.items)) {
            assert.ok(isInteger(row.s), `${key}: s is a number`);
            assert.ok(row.m === null || typeof row.m === 'string', `${key}: m is text or null`);
            assert.ok(row.mt === null || isInteger(row.mt), `${key}: mt is a number or null`);
        }
        assert.match(body.database?.id ?? '', UUID, 'pull has database.id');
    }
};

// Calls in the order a client makes them in a round (push_seen with every entry, then set_mark per click, then
// pull); minute = seen time (minutes), click = click time (ms).
const CLIENTS = [
    {
        name: 'client 7.45',
        calls: ({ minute, click }) => [
            ['push_seen', { entries: { '/c1': minute, '/c2': minute - 5, '/c3': minute } }],
            ['set_mark', { item_key: '/c1', new_mark: 'hide', click_time: click }],
            ['set_mark', { item_key: '/c1', new_mark: 'hide', click_time: click }, body => assert.equal(body, null, 'a repeated click changes nothing')],
            ['set_mark', { item_key: '/c2', new_mark: null, click_time: click + 1 }],
            ['set_mark', { item_key: '/c3', new_mark: 'hide', click_time: click + 2 }],
            ['pull', { since: 0 }, body => {
                assert.deepEqual(Object.keys(body.items).sort(), ['/c1', '/c2', '/c3']);
                assert.deepEqual(body.items['/c1'], { s: minute, m: 'hide', mt: click });
            }],
            ['pull', { since: 'cursor' }, body => assert.deepEqual(body.items, {})]
        ]
    }
];

for (const client of CLIENTS) {
    test(`contract: the RPC calls of ${client.name} succeed against the current schema.sql`, async t => {
        const server = await createFakeSupabase();
        t.after(() => server.close());
        const token = server.session().access_token;
        const call = (name, args) => new Promise((resolve, reject) => server.request({
            method: 'POST',
            url: `${server.url}/rest/v1/rpc/${name}`,
            headers: { 'Content-Type': 'application/json', apikey: server.key, Authorization: `Bearer ${token}` },
            data: JSON.stringify(args),
            timeout: 30000,
            onload: resolve,
            onerror: reject,
            ontimeout: reject
        }));
        let cursor = 0;
        const minute = Math.floor(Date.now() / 60000) - 60;
        for (const [name, args, check] of client.calls({ minute, click: Date.now() - 60000 })) {
            const sent = name === 'pull' && args.since === 'cursor' ? { since: cursor } : args;
            const response = await call(name, sent);
            assert.equal(response.status, 200, `${name}(${JSON.stringify(sent)}): HTTP ${response.status} ${response.responseText}`);
            const body = JSON.parse(response.responseText);
            RESULTS[name](body);
            if (name === 'pull') cursor = body.cursor;
            check?.(body);
        }
    });
}
