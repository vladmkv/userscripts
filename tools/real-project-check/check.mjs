// One-time check of a real Supabase project (plan task 22, step 3).
// Run: node tools/real-project-check/check.mjs   (behind a company proxy that re-signs HTTPS: node --use-system-ca ...)
// Prints PASS or FAIL per check and exits with 1 if any check fails. It reads only; the single write is the
// daily keep-alive timestamp. URL, key, email and password come from SYNC_URL, SYNC_KEY, SYNC_EMAIL,
// SYNC_PASSWORD or are asked for; nothing is stored or printed.
import { pathToFileURL } from 'node:url';
import { ask, URL_PATTERN } from '../populate-database/populate.mjs';

const TABLES = ['sync_user', 'sync_item', 'sync_meta', 'heartbeat'];
const FUNCTIONS = [
    ['push_seen', { entries: {} }],
    ['set_mark', { item_key: '/check', new_mark: null, click_time: Date.now() }],
    ['pull', { since: 0 }]
];
const TABLE_DENIED = [401, 403, 404];
const FUNCTION_DENIED = [401, 403];
const CLOCK_TOLERANCE_MINUTES = 10;
const DATABASE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CheckError extends Error {}

export async function call(method, url, headers, body) {
    let response;
    try {
        response = await fetch(url, {
            method,
            headers: { 'Content-Type': 'application/json', ...headers },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
    } catch (error) {
        throw new CheckError(`Network error: ${error?.cause?.code ?? error?.message ?? error}`);
    }
    const text = await response.text();
    let parsed = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        parsed = null;
    }
    return { status: response.status, body: parsed, date: response.headers.get('date') };
}

export async function checkProject({ url, key, email, password, log = () => {} }) {
    const base = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    if (!URL_PATTERN.test(base)) {
        throw new CheckError('Enter the project URL (https://<project>.supabase.co, or http://127.0.0.1:<port> for a local test server).');
    }
    const checks = [];
    const record = (name, ok, detail) => {
        checks.push({ name, ok, detail });
        log(`${ok ? 'PASS' : 'FAIL'} ${name} (${detail})`);
    };
    const expectStatus = (name, response, allowed) => record(
        name, allowed.includes(response.status),
        allowed.includes(response.status) ? `HTTP ${response.status}` : `HTTP ${response.status}, expected ${allowed.join(' or ')}`
    );
    const anonymous = { apikey: key };

    for (const table of TABLES) {
        expectStatus(`direct table read is denied: ${table}`, await call('GET', `${base}/rest/v1/${table}?select=*&limit=1`, anonymous), TABLE_DENIED);
    }
    for (const [name, args] of FUNCTIONS) {
        expectStatus(`sync functions need a signed-in user: ${name}`, await call('POST', `${base}/rest/v1/rpc/${name}`, anonymous, args), FUNCTION_DENIED);
    }
    const keepAlive = await call('POST', `${base}/rest/v1/rpc/keep_alive`, anonymous, {});
    record('keep_alive works without signing in', keepAlive.status === 200 && Date.parse(keepAlive.body) > 0,
        keepAlive.status === 200 ? 'HTTP 200' : `HTTP ${keepAlive.status}, expected 200 with a timestamp`);

    const signInUrl = `${base}/auth/v1/token?grant_type=password`;
    const wrong = await call('POST', signInUrl, anonymous, { email, password: `wrong-${Math.random().toString(36).slice(2)}` });
    expectStatus('a wrong password is refused', wrong, [400]);

    const signedIn = await call('POST', signInUrl, anonymous, { email, password });
    const token = signedIn.body?.access_token;
    record('sign-in works', signedIn.status === 200 && typeof token === 'string',
        signedIn.status === 200 && typeof token === 'string' ? 'HTTP 200' : `HTTP ${signedIn.status}, expected 200 with a session`);
    if (typeof token === 'string' && signedIn.status === 200) {
        const pulled = await call('POST', `${base}/rest/v1/rpc/pull`, { ...anonymous, Authorization: `Bearer ${token}` }, { since: 0 });
        const answer = pulled.body;
        const good = pulled.status === 200 && Number.isInteger(answer?.cursor) && answer.items && typeof answer.items === 'object'
            && DATABASE_ID_PATTERN.test(answer.database?.id ?? '');
        record('pull answers with a cursor, items and a database id', good,
            good ? `cursor ${answer.cursor}, ${Object.keys(answer.items).length} items, database ${answer.database.id.slice(0, 8)}`
                : `HTTP ${pulled.status}; run the current supabase/schema.sql if the database id is missing`);
        const offset = Math.abs(Date.now() - Date.parse(pulled.date ?? '')) / 60000;
        record('the server clock is within 10 minutes of this PC', offset <= CLOCK_TOLERANCE_MINUTES,
            Number.isFinite(offset) ? `${offset.toFixed(1)} min apart` : 'the server sent no Date header');
    }
    return { checks, ok: checks.every(check => check.ok) };
}

async function main() {
    const env = process.env;
    try {
        const report = await checkProject({
            url: env.SYNC_URL ?? await ask('Project URL: '),
            key: env.SYNC_KEY ?? await ask('Publishable key: '),
            email: env.SYNC_EMAIL ?? await ask('Email: '),
            password: env.SYNC_PASSWORD ?? await ask('Password: ', true),
            log: console.log
        });
        const failed = report.checks.filter(check => !check.ok).length;
        console.log(failed === 0 ? `All ${report.checks.length} checks passed.` : `${failed} of ${report.checks.length} checks FAILED.`);
        process.exitCode = failed === 0 ? 0 : 1;
    } catch (error) {
        console.error(error instanceof CheckError ? error.message : error);
        process.exitCode = 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
