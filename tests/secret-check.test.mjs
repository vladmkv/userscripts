import test from 'node:test';
import assert from 'node:assert/strict';
import { findSecrets } from '../tools/secret-check/scan.mjs';

const log = (...lines) => ['commit 1111111111111111111111111111111111111111', '+++ b/notes.md', ...lines].join('\n');
const names = hits => hits.map(hit => hit.name);

test('secret check: real-looking keys, tokens and JWTs are found', () => {
    const hits = findSecrets(log(
        `+const key = 'sb_publishable_${'A'.repeat(30)}';`,
        `+secret sb_secret_${'b'.repeat(30)}`,
        `+token sbp_${'0'.repeat(40)}`,
        `+jwt eyJ${'h'.repeat(20)}.eyJ${'p'.repeat(20)}.${'s'.repeat(20)}`
    ));
    assert.deepEqual(names(hits), ['publishable key', 'secret key', 'access token', 'JWT']);
    assert.equal(hits[0].commit, '1111111111111111111111111111111111111111');
    assert.equal(hits[0].file, 'notes.md');
    assert.ok(!hits.some(hit => hit.text.includes('A'.repeat(30))), 'the match is masked in the report');
});

test('secret check: bare prefixes in docs, removed lines and file headers are not findings', () => {
    assert.deepEqual(findSecrets(log(
        '+  the project id, `sb_publishable_`, `sb_secret_` and the user\'s email. Node behind',
        `-old sb_secret_${'b'.repeat(30)}`,
        '--- a/notes.md'
    )), []);
});

test('secret check: personal strings from the local list are found, case-insensitively', () => {
    const hits = findSecrets(log('+url https://ABCDEFGHIJ.supabase.co', '+mail someone@example.com'), ['abcdefghij', 'someone@example.com']);
    assert.deepEqual(names(hits), ['personal string 1', 'personal string 2']);
    assert.ok(!hits[0].text.toLowerCase().includes('abcdefghij'));
});

test('secret check: commit messages are scanned too', () => {
    const hits = findSecrets(['commit 2222222222222222222222222222222222222222', 'Author: x', '', '    pasted sb_secret_' + 'c'.repeat(30)].join('\n'));
    assert.deepEqual(names(hits), ['secret key']);
    assert.equal(hits[0].file, '(commit message)');
});
