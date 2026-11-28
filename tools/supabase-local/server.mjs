// Local stand-in for Supabase, to try the sync in Chrome without a cloud project: supabase/schema.sql in
// PGlite with the sign-in and RPC calls the highlighter uses, over plain HTTP on 127.0.0.1. Single user.
// The database and the sessions are kept in ./data, so they survive restarts (dataDir: null keeps them in memory, for tests).
// Run: npm run supabase-local, then in the panel's Sync - Setup enter the URL, key, email and password it prints.
// Test switches: GET /__mock/status, /__mock/offline/on, /__mock/offline/off (offline drops every request).
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createFakeSupabase } from '../../tests/supabase-fake.mjs';

const DEFAULT_DATA_DIR = fileURLToPath(new URL('./data', import.meta.url));

const parseHeaders = text => Object.fromEntries(text.split(/\r?\n/).filter(Boolean).map(line => {
    const colon = line.indexOf(':');
    return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
}));

export async function startLocalSupabase({
    port = 54321, dataDir = DEFAULT_DATA_DIR, quiet = false,
    email = 'me@example.com', password = 'local-password', key = 'local-publishable-key'
} = {}) {
    if (dataDir) mkdirSync(dataDir, { recursive: true });
    const fake = await createFakeSupabase({ dataDir: dataDir || undefined, email, password, key, url: 'http://127.0.0.1' });
    const log = quiet ? () => {} : line => console.log(`${new Date().toTimeString().slice(0, 8)} ${line}`);

    const sendJson = (res, status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
    };

    async function handleMock(path, res) {
        if (path === '/__mock/offline/on' || path === '/__mock/offline/off') {
            fake.offline = path.endsWith('/on');
            log(`offline ${fake.offline ? 'ON: requests are dropped' : 'OFF'}`);
            return sendJson(res, 200, { offline: fake.offline });
        }
        if (path === '/__mock/status') {
            const count = async sql => Number((await fake.db.query(sql)).rows[0].n);
            return sendJson(res, 200, {
                items: await count('select count(*) as n from public.sync_item'),
                marked: await count('select count(*) as n from public.sync_item where mark is not null'),
                lastChange: await count('select coalesce(max(last_change), 0) as n from public.sync_user'),
                offline: fake.offline
            });
        }
        return sendJson(res, 404, { message: 'unknown mock switch' });
    }

    const httpServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            const path = new URL(req.url, 'http://local').pathname;
            if (path.startsWith('/__mock/')) {
                handleMock(path, res).catch(error => sendJson(res, 500, { message: String(error) }));
                return;
            }
            const started = Date.now();
            fake.request({
                method: req.method,
                url: `http://127.0.0.1${req.url}`,
                headers: req.headers,
                data: body,
                onload: response => {
                    res.writeHead(response.status, parseHeaders(response.responseHeaders));
                    res.end(response.responseText);
                    const size = body.length > 200 ? ` (${body.length} bytes)` : ` ${body}`;
                    log(`${path} -> ${response.status} in ${Date.now() - started} ms${path.includes('token') ? '' : size}`);
                },
                onerror: () => {
                    log(`${path} dropped (offline)`);
                    req.socket.destroy();
                }
            });
        });
    });
    await new Promise(resolve => httpServer.listen(port, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${httpServer.address().port}`;
    return {
        url, key, email, password,
        close: async () => {
            await new Promise(resolve => httpServer.close(resolve));
            await fake.close();
        }
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const server = await startLocalSupabase();
    console.log(`Local Supabase stand-in running. Panel Setup values:\n  Project URL:     ${server.url}\n  Publishable key: ${server.key}\n  Email:           ${server.email}\n  Password:        ${server.password}\nData: ${DEFAULT_DATA_DIR}  (delete the folder to start empty). Stop with Ctrl+C.`);
    const stop = () => server.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
}
