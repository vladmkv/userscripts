// Contract test of the sync API with dummy data: scale, marks, cursor and database id, over HTTP.
// Run: node tools/real-project-check/contract.mjs [--items 42000]   (behind a company proxy: node --use-system-ca ...)
// The same scenario runs in npm test against the local stand-in and, by hand, against a real project.
// Use a TEST user that only exists for this: the run refuses an account that already has data, and the
// dummy items are removed by deleting that user in the Supabase dashboard (Authentication, Users).
// URL and key come from SYNC_URL and SYNC_KEY, the test login from SYNC_TEST_EMAIL and SYNC_TEST_PASSWORD,
// or they are asked for; nothing is stored or printed.
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { ask, URL_PATTERN } from '../populate-database/populate.mjs';
import { call, CheckError } from './check.mjs';

const CHUNK_SIZE = 5000;
const DEFAULT_ITEMS = 42000;
// Supabase gives a signed-in API request 8 s; 5 s leaves room.
const DEFAULT_MAX_MS = 5000;

export async function runContract({ url, key, email, password, items = DEFAULT_ITEMS, maxMs = DEFAULT_MAX_MS, log = () => {} }) {
    const base = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    if (!URL_PATTERN.test(base)) {
        throw new CheckError('Enter the project URL (https://<project>.supabase.co, or http://127.0.0.1:<port> for a local test server).');
    }
    const signedIn = await call('POST', `${base}/auth/v1/token?grant_type=password`, { apikey: key }, { email, password });
    const token = signedIn.body?.access_token;
    if (signedIn.status !== 200 || typeof token !== 'string') {
        throw new CheckError(`Sign-in failed: ${signedIn.body?.error_description || signedIn.body?.msg || `HTTP ${signedIn.status}`}`);
    }
    const auth = { apikey: key, Authorization: `Bearer ${token}` };
    const rpc = async (name, args) => {
        const started = performance.now();
        const answer = await call('POST', `${base}/rest/v1/rpc/${name}`, auth, args);
        return { ...answer, ms: Math.round(performance.now() - started) };
    };
    const checks = [];
    const record = (name, ok, detail) => {
        checks.push({ name, ok, detail });
        log(`${ok ? 'PASS' : 'FAIL'} ${name} (${detail})`);
    };
    const finish = () => ({ checks, ok: checks.every(check => check.ok), items });
    const databaseIds = new Set();
    const pull = async since => {
        const answer = await rpc('pull', { since });
        databaseIds.add(answer.body?.database?.id);
        return answer;
    };

    const first = await pull(0);
    const empty = first.status === 200 && first.body?.cursor === 0 && Object.keys(first.body.items ?? {}).length === 0;
    record('the test account is empty', empty, empty ? 'cursor 0, no items' : `HTTP ${first.status}, cursor ${first.body?.cursor}`);
    if (!empty) throw new CheckError('This account already has data. The contract test needs an empty test user: create a new user in the dashboard and use its login.');

    const minute = Math.floor(Date.now() / 60000);
    const chunk = (start, end) => Object.fromEntries(Array.from({ length: end - start }, (_, index) => [`/zc${start + index}`, minute - 1 - ((start + index) % 5000)]));
    let slowest = 0;
    let pushes = 0;
    let refused = null;
    for (let start = 0; start < items && !refused; start += CHUNK_SIZE) {
        const answer = await rpc('push_seen', { entries: chunk(start, Math.min(start + CHUNK_SIZE, items)) });
        pushes++;
        slowest = Math.max(slowest, answer.ms);
        if (answer.status !== 200) refused = answer;
    }
    const pushOk = !refused && slowest <= maxMs;
    record('every push of up to 5,000 items is accepted in time', pushOk,
        refused ? `HTTP ${refused.status}: ${refused.body?.message ?? 'no message'}` : `slowest of ${pushes} pushes ${slowest} ms, limit ${maxMs} ms`);
    if (refused) return finish();

    const full = await pull(0);
    const count = Object.keys(full.body?.items ?? {}).length;
    record('a full pull returns every item and the cursor', full.status === 200 && count === items && full.body.cursor === pushes,
        `${count} of ${items} items, cursor ${full.body?.cursor}, expected ${pushes}`);
    record('a full pull is fast enough', full.ms <= maxMs, `${full.ms} ms, limit ${maxMs} ms`);

    const resend = await rpc('push_seen', { entries: chunk(0, Math.min(CHUNK_SIZE, items)) });
    const unchanged = await pull(full.body.cursor);
    record('resending unchanged items changes no rows', resend.status === 200 && Object.keys(unchanged.body?.items ?? {}).length === 0,
        `${Object.keys(unchanged.body?.items ?? {}).length} rows changed`);

    let cursor = unchanged.body?.cursor ?? 0;
    const click = Date.now() - 60000;
    const set = await rpc('set_mark', { item_key: '/zc0', new_mark: 'hide', click_time: click });
    const afterSet = await pull(cursor);
    const setOk = set.status === 200 && Number.isInteger(set.body) && Object.keys(afterSet.body?.items ?? {}).join() === '/zc0' && afterSet.body.items['/zc0'].m === 'hide';
    record('a mark is set and pulled', setOk, setOk ? `change ${set.body}` : `HTTP ${set.status}, answer ${JSON.stringify(set.body)}`);
    cursor = afterSet.body?.cursor ?? cursor;

    const repeat = await rpc('set_mark', { item_key: '/zc0', new_mark: 'hide', click_time: click });
    record('repeating a click answers null', repeat.status === 200 && repeat.body === null, `HTTP ${repeat.status}, answer ${JSON.stringify(repeat.body)}`);

    const clear = await rpc('set_mark', { item_key: '/zc0', new_mark: null, click_time: click + 1 });
    const afterClear = await pull(cursor);
    const clearOk = clear.status === 200 && Number.isInteger(clear.body) && afterClear.body?.items?.['/zc0']?.m === null;
    record('clearing a mark is pulled', clearOk, clearOk ? `change ${clear.body}` : `HTTP ${clear.status}, answer ${JSON.stringify(clear.body)}`);
    cursor = afterClear.body?.cursor ?? cursor;

    await rpc('set_mark', { item_key: '/zc1', new_mark: null, click_time: click + 10 });
    const stale = await rpc('set_mark', { item_key: '/zc1', new_mark: 'hide', click_time: click + 5 });
    const afterStale = await pull(cursor);
    const staleOk = stale.status === 200 && stale.body === null && afterStale.body?.items?.['/zc1']?.m === null;
    record('an older click arriving late is refused', staleOk, `answer ${JSON.stringify(stale.body)}, mark ${JSON.stringify(afterStale.body?.items?.['/zc1']?.m)}`);

    record('the database id stays the same', databaseIds.size === 1 && !databaseIds.has(undefined), `${databaseIds.size} different id(s)`);
    return finish();
}

async function main() {
    const args = process.argv.slice(2);
    const itemsFlag = args.indexOf('--items');
    const items = itemsFlag >= 0 ? Number(args[itemsFlag + 1]) : DEFAULT_ITEMS;
    const env = process.env;
    if (!Number.isInteger(items) || items < 1) {
        console.error('Usage: node tools/real-project-check/contract.mjs [--items N]');
        process.exitCode = 2;
        return;
    }
    if (env.SYNC_TEST_EMAIL && env.SYNC_EMAIL && env.SYNC_TEST_EMAIL.toLowerCase() === env.SYNC_EMAIL.toLowerCase()) {
        console.error('SYNC_TEST_EMAIL is your real login. Create a separate test user in the dashboard and use its login.');
        process.exitCode = 1;
        return;
    }
    try {
        const report = await runContract({
            url: env.SYNC_URL ?? await ask('Project URL: '),
            key: env.SYNC_KEY ?? await ask('Publishable key: '),
            email: env.SYNC_TEST_EMAIL ?? await ask('TEST user email (NOT your real login): '),
            password: env.SYNC_TEST_PASSWORD ?? await ask('TEST user password: ', true),
            items,
            log: console.log
        });
        const failed = report.checks.filter(check => !check.ok).length;
        console.log(failed === 0 ? `All ${report.checks.length} checks passed.` : `${failed} of ${report.checks.length} checks FAILED.`);
        console.log(`Delete the test user in the dashboard (Authentication, Users) to remove the ${report.items} dummy items.`);
        process.exitCode = failed === 0 ? 0 : 1;
    } catch (error) {
        console.error(error instanceof CheckError ? error.message : error);
        process.exitCode = 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
