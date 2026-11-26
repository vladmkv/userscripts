// Local endpoint for the Chrome checks (C1-C9). No dependencies.
// Run: node tools/chrome-checks/server.mjs   (listens on http://127.0.0.1:8787, writes results.jsonl)
import http from 'node:http';
import { appendFileSync } from 'node:fs';

const LOG = new URL('./results.jsonl', import.meta.url);
const PORT = 8787;

http.createServer((req, res) => {
    const arrived = Date.now();
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
        const path = new URL(req.url, 'http://local').pathname;
        if (path === '/log') {
            let data;
            try { data = JSON.parse(body); } catch { data = { raw: body }; }
            const record = { arrived, transitMs: data.sentAt ? arrived - data.sentAt : null, ...data };
            appendFileSync(LOG, JSON.stringify(record) + '\n');
            const time = new Date(arrived).toISOString().slice(11, 23);
            console.log(`${time} ${data.check ?? '?'} ${data.site ?? ''} ${data.tabId ?? ''} ${data.event ?? ''}`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
        } else if (path === '/date') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ serverMs: arrived }));
        } else if (path === '/null') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('null');
        } else if (path === '/slow') {
            setTimeout(() => { res.writeHead(200); res.end('"slow"'); }, 35000);
        } else {
            res.writeHead(404);
            res.end();
        }
    });
}).listen(PORT, '127.0.0.1', () => console.log(`Chrome checks server on http://127.0.0.1:${PORT}, log: results.jsonl`));
