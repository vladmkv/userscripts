// One-time population of a real database from a backup file of the highlighter (plan task 22, step 4).
// Run: node tools/populate-database/populate.mjs <backup.json> [--go]   (behind a company proxy that re-signs HTTPS: node --use-system-ca ...)
// Without --go it only signs in, reads the server's items and compares them with the file (read-only).
// With --go it sends the items the server lacks (or has with a later seen time; the earlier one wins) in chunks of 5,000, then
// reads the server again and compares. Marks are not sent, only counted. Rerunning is harmless.
// URL, key, email and password come from SYNC_URL, SYNC_KEY, SYNC_EMAIL, SYNC_PASSWORD or are asked for;
// nothing is stored or printed.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import readline from 'node:readline';
import { Writable } from 'node:stream';

// These rules are copies of the highlighter's (isValidKey, FIRST_VALID_MINUTE, SYNC_URL_PATTERN) and must stay equal.
const BACKUP_FORMAT = 'cross-market-seen-items-backup';
const FIRST_VALID_MINUTE = 26297280;
const CLOCK_TOLERANCE_MINUTES = 10;
const MARKET_PATTERN = /^[a-z0-9]{0,20}$/;
const ID_PATTERN = /^[a-zA-Z0-9_:-]+$/;
const MAX_ID_LENGTH = 100;
const MARK_NONE = 'none';
export const URL_PATTERN = /^(?:https:\/\/[a-z0-9-]+\.supabase\.co|http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5})$/;
const CHUNK_SIZE = 5000;

class PopulateError extends Error {}

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function isValidKey(key) {
    const slash = key.indexOf('/');
    const id = key.slice(slash + 1);
    return slash >= 0 && MARKET_PATTERN.test(key.slice(0, slash)) && id.length <= MAX_ID_LENGTH && ID_PATTERN.test(id);
}

function parseBackup(text) {
    let backup = null;
    try {
        backup = JSON.parse(text);
    } catch {
        backup = null;
    }
    if (backup?.format !== BACKUP_FORMAT || backup.version !== 2 || !isPlainObject(backup.items)) {
        throw new PopulateError('This is not a seen-items backup file (format version 2 expected).');
    }
    return backup.items;
}

function classify(items) {
    const latest = Math.floor(Date.now() / 60000) + CLOCK_TOLERANCE_MINUTES;
    const valid = {};
    let marks = 0;
    const entries = Object.entries(items);
    for (const [key, entry] of entries) {
        const s = entry?.s;
        if (!isValidKey(key) || !Number.isInteger(s) || s < FIRST_VALID_MINUTE || s > latest) continue;
        valid[key] = s;
        if (typeof entry.m === 'string' && entry.m !== MARK_NONE) marks++;
    }
    const validCount = Object.keys(valid).length;
    return { valid, file: { entries: entries.length, valid: validCount, invalid: entries.length - validCount, marks } };
}

async function request(base, path, body, headers) {
    let response;
    try {
        response = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    } catch (error) {
        throw new PopulateError(`Network error: ${error?.cause?.code ?? error?.message ?? error}`);
    }
    const text = await response.text();
    let parsed = null;
    try {
        parsed = text ? JSON.parse(text) : null;
    } catch {
        parsed = null;
    }
    return { status: response.status, body: parsed };
}

async function signIn({ url, key, email, password }) {
    const { status, body } = await request(url, '/auth/v1/token?grant_type=password', { email, password }, { apikey: key });
    if (status !== 200 || typeof body?.access_token !== 'string') {
        throw new PopulateError(`Sign-in failed: ${body?.error_description || body?.msg || `HTTP ${status}`}`);
    }
    return body.access_token;
}

async function callRpc({ url, key }, token, name, args) {
    const { status, body } = await request(url, `/rest/v1/rpc/${name}`, args, { apikey: key, Authorization: `Bearer ${token}` });
    if (status < 200 || status >= 300) {
        const detail = typeof body?.message === 'string' ? `: ${body.message.slice(0, 100)}` : '';
        throw new PopulateError(`Server error (HTTP ${status}) in ${name}${detail}`);
    }
    return body;
}

async function readServer(connection, token) {
    const pulled = await callRpc(connection, token, 'pull', { since: 0 });
    if (!isPlainObject(pulled?.items)) throw new PopulateError('The server answered pull with an unexpected result.');
    return Object.fromEntries(Object.entries(pulled.items).map(([key, row]) => [key, row.s]));
}

function compare(valid, server) {
    const keys = Object.keys(valid);
    return {
        serverItems: Object.keys(server).length,
        missing: keys.filter(key => server[key] === undefined).length,
        later: keys.filter(key => server[key] !== undefined && server[key] > valid[key]).length,
        serverOnly: Object.keys(server).filter(key => valid[key] === undefined).length
    };
}

export async function populateDatabase({ url, key, email, password, backupText, write = false, chunkSize = CHUNK_SIZE, log = () => {} }) {
    const base = typeof url === 'string' ? url.trim().replace(/\/+$/, '') : '';
    if (!URL_PATTERN.test(base)) {
        throw new PopulateError('Enter the project URL (https://<project>.supabase.co, or http://127.0.0.1:<port> for a local test server).');
    }
    const { valid, file } = classify(parseBackup(backupText));
    const connection = { url: base, key };
    const token = await signIn({ ...connection, email, password });
    log(`Signed in to ${base}.`);
    const server = await readServer(connection, token);
    const report = { file, before: compare(valid, server) };
    if (write) {
        const send = Object.keys(valid).filter(itemKey => server[itemKey] === undefined || server[itemKey] > valid[itemKey]);
        let requests = 0;
        for (let start = 0; start < send.length; start += chunkSize) {
            const chunk = send.slice(start, start + chunkSize);
            await callRpc(connection, token, 'push_seen', { entries: Object.fromEntries(chunk.map(itemKey => [itemKey, valid[itemKey]])) });
            requests++;
            log(`Sent ${Math.min(start + chunkSize, send.length)} of ${send.length} items.`);
        }
        report.write = { sent: send.length, requests };
        report.after = compare(valid, await readServer(connection, token));
    }
    const final = report.after ?? report.before;
    report.ok = final.missing === 0 && final.later === 0;
    return report;
}

function describe(report, write) {
    const { file, before, after } = report;
    const counts = c => `${c.serverItems} items on the server; ${c.missing} missing, ${c.later} with a later seen time, ${c.serverOnly} only on the server`;
    const lines = [
        `File: ${file.entries} entries, ${file.valid} valid, ${file.invalid} invalid (skipped), ${file.marks} marks (not sent).`,
        `Server before: ${counts(before)}.`
    ];
    if (report.write) {
        lines.push(`Sent ${report.write.sent} items in ${report.write.requests} requests.`, `Server after: ${counts(after)}.`);
    }
    if (!write) lines.push(`This was a read-only run, nothing was written.${report.ok ? '' : ' Run again with --go to send the missing items.'}`);
    lines.push(report.ok ? 'OK: the server has every valid item of the file.' : 'NOT OK: the server lacks some items of the file.');
    return lines;
}

export async function ask(question, secret = false) {
    let muted = false;
    const output = new Writable({ write(chunk, encoding, done) { if (!muted) process.stdout.write(chunk, encoding); done(); } });
    const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
    const answer = new Promise(resolve => rl.question(question, resolve));
    muted = secret;
    const text = await answer;
    rl.close();
    if (secret) process.stdout.write('\n');
    return text;
}

async function main() {
    const args = process.argv.slice(2);
    const write = args.includes('--go');
    const file = args.find(arg => !arg.startsWith('--'));
    if (!file) {
        console.error('Usage: node tools/populate-database/populate.mjs <backup.json> [--go]');
        process.exitCode = 2;
        return;
    }
    const env = process.env;
    try {
        const report = await populateDatabase({
            url: env.SYNC_URL ?? await ask('Project URL: '),
            key: env.SYNC_KEY ?? await ask('Publishable key: '),
            email: env.SYNC_EMAIL ?? await ask('Email: '),
            password: env.SYNC_PASSWORD ?? await ask('Password: ', true),
            backupText: readFileSync(file, 'utf8'),
            write,
            log: console.log
        });
        describe(report, write).forEach(line => console.log(line));
        process.exitCode = write && !report.ok ? 1 : 0;
    } catch (error) {
        console.error(error instanceof PopulateError ? error.message : error);
        process.exitCode = 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
