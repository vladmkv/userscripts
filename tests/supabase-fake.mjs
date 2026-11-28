import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

// Runs supabase/schema.sql in PGlite (Postgres in WebAssembly) with a small emulation of Supabase roles,
// auth.uid(), and default grants. createFakeSupabase puts GoTrue sign-in and PostgREST RPC calls in front
// of it, shaped like GM_xmlhttpRequest, for the script tests and for tools/supabase-local. PGlite has one
// connection, so requests run one at a time; the server's own clock is only used for tokens and the Date
// header, not inside SQL. With dataDir the database and the sessions are kept on disk.
const SCHEMA = new URL('../supabase/schema.sql', import.meta.url);
export const USER_A = '11111111-1111-1111-1111-111111111111';
export const USER_B = '22222222-2222-2222-2222-222222222222';
const ACCESS_SECONDS = 3600;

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
insert into auth.users values ('${USER_A}'), ('${USER_B}');
`;

// A database directory is set up once; later runs only open it.
export async function createDatabase(dataDir) {
    const db = dataDir ? new PGlite(dataDir) : new PGlite();
    const ready = dataDir && (await db.query(`select to_regclass('public.sync_item') as t`)).rows[0].t;
    if (!ready) {
        await db.exec(SUPABASE_EMULATION);
        await db.exec(readFileSync(SCHEMA, 'utf8'));
    }
    return db;
}

// Booting a database and running the schema takes about 2 s, emptying a used one a few milliseconds, so the
// tests of one process share the databases they have already booted.
const freeDatabases = [];

export async function acquireDatabase() {
    return freeDatabases.pop() ?? createDatabase();
}

export async function releaseDatabase(db) {
    await db.exec(`
        reset role;
        reset all;
        delete from public.sync_item;
        delete from public.sync_user;
        delete from public.heartbeat;
        update public.sync_meta set id = gen_random_uuid(), created_at = now();`);
    freeDatabases.push(db);
}

const jsonText = value => JSON.stringify(value, (key, item) => typeof item === 'bigint' ? Number(item) : item);

export async function createFakeSupabase({
    now = Date.now, url = 'https://test.supabase.co', dataDir, email = 'me@example.com', password = 'secret', key = 'test-publishable-key'
} = {}) {
    const db = dataDir ? await createDatabase(dataDir) : await acquireDatabase();
    const sessionFile = dataDir && path.join(dataDir, 'sessions.json');
    const saved = sessionFile && existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : {};
    const accessTokens = new Map(Object.entries(saved.access || {}));
    const refreshTokens = new Set(saved.refresh || []);
    const saveSessions = () => {
        if (sessionFile) writeFileSync(sessionFile, JSON.stringify({ access: Object.fromEntries(accessTokens), refresh: [...refreshTokens] }));
    };
    const inflight = new Set();
    const server = {
        url,
        key,
        email,
        password,
        db,
        offline: false,
        loseResponses: false,
        timeoutResponses: false,
        omitDatabase: false,
        failStatus: 0,
        requests: [],
        errors: []
    };

    const respond = (status, body) => ({
        status,
        responseText: jsonText(body),
        responseHeaders: `date: ${new Date(now()).toUTCString()}\r\ncontent-type: application/json\r\n`
    });

    server.session = () => {
        const seconds = Math.floor(now() / 1000);
        const session = {
            access_token: `access-${randomUUID()}`,
            refresh_token: `refresh-${randomUUID()}`,
            expires_at: seconds + ACCESS_SECONDS,
            expires_in: ACCESS_SECONDS
        };
        accessTokens.set(session.access_token, session.expires_at);
        refreshTokens.add(session.refresh_token);
        saveSessions();
        return session;
    };

    const authenticate = (token, log) => {
        if (!token) return { role: 'anon', sub: '' };
        const expires = accessTokens.get(token);
        if (expires === undefined) { log.status = 401; return { fail: respond(401, { code: 'PGRST301', message: 'JWT invalid' }) }; }
        if (expires <= Math.floor(now() / 1000)) { log.status = 401; return { fail: respond(401, { code: 'PGRST303', message: 'JWT expired' }) }; }
        return { role: 'authenticated', sub: USER_A };
    };

    const handleAuth = (grant, body, log) => {
        if (grant === 'password' && body.email === server.email && body.password === server.password) {
            return respond(200, server.session());
        }
        if (grant === 'refresh_token' && refreshTokens.delete(body.refresh_token)) {
            return respond(200, server.session());
        }
        log.status = 400;
        return respond(400, { error: 'invalid_grant', error_description: grant === 'password' ? 'Invalid login credentials' : 'Invalid Refresh Token' });
    };

    const handleRpc = async (name, headers, body, log) => {
        const caller = authenticate(headers.authorization?.replace(/^Bearer /, ''), log);
        if (caller.fail) return caller.fail;
        const names = Object.keys(body);
        const params = names.map(argument => {
            const value = body[argument];
            return value !== null && typeof value === 'object' ? JSON.stringify(value) : value === null ? null : String(value);
        });
        const call = `select public.${name}(${names.map((argument, index) => `${argument} => $${index + 1}`).join(', ')}) as result`;
        try {
            const result = await db.transaction(async tx => {
                await tx.exec(`set local role ${caller.role}`);
                await tx.query(`select set_config('request.jwt.claim.sub', $1, true)`, [caller.sub]);
                return tx.query(call, params);
            });
            const row = result.rows[0].result;
            if (name === 'pull' && server.dbBytes !== undefined) row.db_bytes = server.dbBytes;
            if (name === 'pull' && server.omitDatabase) delete row.database;
            return respond(200, row);
        } catch (error) {
            const code = error.code === '42501' ? (caller.role === 'anon' ? 401 : 403) : error.code === '42883' ? 404 : 400;
            log.status = code;
            return respond(code, { code: error.code, message: error.message });
        }
    };

    const handle = async details => {
        const url = new URL(details.url);
        const headers = Object.fromEntries(Object.entries(details.headers || {}).map(([key, value]) => [key.toLowerCase(), value]));
        const body = details.data ? JSON.parse(details.data) : {};
        const rpcName = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname)?.[1];
        const grant = url.pathname === '/auth/v1/token' ? url.searchParams.get('grant_type') : undefined;
        if (!rpcName && !grant) return respond(404, { message: 'not found' });
        const log = { name: rpcName || `auth:${grant}`, args: body, status: 200, timeout: details.timeout };
        server.requests.push(log);
        if (headers.apikey !== server.key) {
            log.status = 401;
            return respond(401, { message: 'No API key found in request' });
        }
        if (rpcName && server.failStatus) {
            log.status = server.failStatus;
            return respond(server.failStatus, { message: 'forced failure' });
        }
        return grant ? handleAuth(grant, body, log) : handleRpc(rpcName, headers, body, log);
    };

    server.request = details => {
        const pending = (async () => {
            await null;
            if (server.offline) return details.onerror?.({ error: 'offline' });
            const response = await handle(details);
            if (server.loseResponses) return details.onerror?.({ error: 'response lost' });
            if (server.timeoutResponses) return details.ontimeout?.({});
            return details.onload?.(response);
        })().catch(error => {
            server.errors.push(error);
            details.onerror?.({ error: String(error) });
        });
        inflight.add(pending);
        pending.then(() => inflight.delete(pending));
        return { abort() {} };
    };

    // Settles when no request is in flight, including requests started by response handlers.
    server.idle = async () => {
        do {
            await new Promise(resolve => setImmediate(resolve));
            await Promise.all([...inflight]);
        } while (inflight.size);
        if (server.errors.length) throw server.errors.shift();
    };

    server.busy = () => inflight.size > 0;
    let closed = false;
    server.close = async () => {
        if (closed) return;
        closed = true;
        await Promise.allSettled([...inflight]);
        if (dataDir) await db.close();
        else await releaseDatabase(db);
    };
    return server;
}
