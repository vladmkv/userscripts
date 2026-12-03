// Secret check for pushes: scans the patches (added lines) and messages of commits for Supabase keys, access
// tokens, JWTs and personal strings (project id, email, passwords). Personal strings come from the local file
// .git/info/secret-strings (one per line, never committed) and from SYNC_* variables when set.
//   node tools/secret-check/scan.mjs --pre-push     (the pre-push hook; reads the refs git passes on stdin)
//   node tools/secret-check/scan.mjs --range a..b   (or any git log revision arguments)
//   node tools/secret-check/scan.mjs --all          (every commit reachable from any ref)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const PATTERNS = [
    ['publishable key', /sb_publishable_[A-Za-z0-9_-]{20,}/],
    ['secret key', /sb_secret_[A-Za-z0-9_-]{20,}/],
    ['access token', /sbp_[A-Za-z0-9]{20,}/],
    ['JWT', /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/]
];
const ZERO = /^0+$/;

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mask = (line, match) => line.replace(match, `${match.slice(0, 4)}...(${match.length} chars)`).trim().slice(0, 160);

// Text is `git log -p` output; only added lines and commit message lines count.
export function findSecrets(text, personal = []) {
    const patterns = [...PATTERNS, ...personal.filter(Boolean).map((value, index) =>
        [`personal string ${index + 1}`, new RegExp(escape(value), 'i')])];
    const hits = [];
    let commit = '';
    let file = '(commit message)';
    for (const line of text.split(/\r?\n/)) {
        const header = /^commit ([0-9a-f]{7,40})/.exec(line);
        if (header) {
            commit = header[1];
            file = '(commit message)';
            continue;
        }
        if (line.startsWith('+++ ')) {
            file = line.replace(/^\+\+\+ (b\/)?/, '');
            continue;
        }
        const scanned = line.startsWith('+') || (file === '(commit message)' && line.startsWith('    '));
        if (!scanned) continue;
        for (const [name, pattern] of patterns) {
            const match = pattern.exec(line)?.[0];
            if (match) hits.push({ commit, file, name, text: mask(line, match) });
        }
    }
    return hits;
}

function git(args, input) {
    return execFileSync('git', args, { encoding: 'utf8', input, maxBuffer: 512 * 1024 * 1024 });
}

function personalStrings() {
    const list = [];
    try {
        const file = git(['rev-parse', '--git-path', 'info/secret-strings']).trim();
        list.push(...fs.readFileSync(file, 'utf8').split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')));
    } catch {
        console.warn('secret check: no .git/info/secret-strings; only the generic patterns are checked');
    }
    const host = /^https?:\/\/([^./]+)\./.exec(process.env.SYNC_URL || '')?.[1];
    for (const value of [host, process.env.SYNC_KEY, process.env.SYNC_EMAIL, process.env.SYNC_PASSWORD,
        process.env.SYNC_TEST_EMAIL, process.env.SYNC_TEST_PASSWORD, process.env.SUPABASE_ACCESS_TOKEN]) {
        if (value && value.length >= 4) list.push(value);
    }
    return list;
}

function prePushRanges(input) {
    return input.split(/\r?\n/).filter(Boolean).flatMap(line => {
        const [, localSha, , remoteSha] = line.split(' ');
        if (!localSha || ZERO.test(localSha)) return [];
        return [ZERO.test(remoteSha) ? [localSha, '--not', '--remotes'] : [`${remoteSha}..${localSha}`]];
    });
}

function main(argv) {
    let ranges;
    if (argv[0] === '--pre-push') ranges = prePushRanges(fs.readFileSync(0, 'utf8'));
    else if (argv[0] === '--all') ranges = [['--all']];
    else if (argv[0] === '--range' && argv.length > 1) ranges = [argv.slice(1)];
    else {
        console.error('usage: scan.mjs --pre-push | --all | --range <git log revisions>');
        return 2;
    }
    const personal = personalStrings();
    const hits = ranges.flatMap(range => findSecrets(git(['log', '-p', '--no-color', '--no-ext-diff', ...range]), personal));
    if (hits.length === 0) {
        console.log(`secret check: OK (${PATTERNS.length} patterns, ${personal.length} personal strings)`);
        return 0;
    }
    for (const hit of hits) console.error(`secret check: ${hit.name} in ${hit.commit.slice(0, 8)} ${hit.file}: ${hit.text}`);
    console.error(`secret check: ${hits.length} finding(s); push stopped. Fix the commits, or push with --no-verify if they are false positives.`);
    return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
