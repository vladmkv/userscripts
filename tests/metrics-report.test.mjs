import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMetricsFile, mergeDownloads, formatReport } from '../tools/metrics-report/report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tool = path.join(here, '..', 'tools', 'metrics-report', 'report.mjs');
const chrome = path.join(here, 'fixtures', 'metrics-report', 'chrome.json');
const firefox = path.join(here, 'fixtures', 'metrics-report', 'firefox.json');
const run = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' });
const columns = (text, label) => text.split('\n').find(line => line.trim().startsWith(`${label} `))?.trim().split(/\s+/);

test('metrics report: downloads merge by browser and day; the total is summed from the tabs, maximum fields take the maximum', () => {
    const merged = mergeDownloads([readMetricsFile(chrome), readMetricsFile(firefox)]);
    assert.deepEqual(Object.keys(merged.browsers).sort(), ['Chrome 131 Windows', 'Firefox 133 Windows']);
    const day = merged.browsers['Chrome 131 Windows'].days['2026-11-30'];
    assert.deepEqual(Object.keys(day.tabs).sort(), ['t1', 't2']);
    assert.equal(day.total.pushSeenCount, 2, 'the stored total is not trusted');
    assert.equal(day.total.pullLoadCount, 2);
    assert.equal(day.total.pullRoundMaxMs, 2600);
    assert.equal(day.total.unsentAgeMaxMs, 5000, 'the larger of two tabs, not their sum');
    assert.equal(day.total.setMarkCount, 0, 'missing counters are 0');
    assert.equal(day.derived.echoShare, 0.6);
    assert.equal(day.derived.unchangedShare, 0.25);
    assert.equal(day.derived.emptyPullShare, 0.5);
    assert.equal(day.derived.requestAvgMs, 550);
    assert.equal(day.derived.requestMaxMs, 2600);
});

test('metrics report: the same tab in two downloads of one browser is counted once (the larger value of each counter)', () => {
    const once = mergeDownloads([readMetricsFile(chrome)]);
    const twice = mergeDownloads([readMetricsFile(chrome), readMetricsFile(chrome)]);
    assert.deepEqual(twice, once);
});

test('metrics report: a table per day and browser with derived ratios', () => {
    const result = run(chrome, firefox);
    assert.equal(result.status, 0, result.stderr);
    const blocks = result.stdout.split(/\n(?=\d{4}-\d\d-\d\d )/).map(block => block.trim());
    assert.deepEqual(blocks.map(block => block.split('\n')[0].replace(/\s+/g, ' ')), [
        '2026-11-30 Chrome 131 Windows (2 tabs)',
        '2026-12-01 Chrome 131 Windows (1 tab)',
        '2026-12-01 Firefox 133 Windows (1 tab)'
    ]);
    const [first, , last] = blocks;
    assert.deepEqual(columns(first, 'pushSeen'), ['pushSeen', '2', '0.3', '0.0', '100', '150', '0', '0']);
    assert.deepEqual(columns(first, 'pullRound'), ['pullRound', '2', '0.0', '2.0', '1500', '2600', '1', '0']);
    assert.deepEqual(columns(first, 'pullLoad'), ['pullLoad', '2', '0.0', '0.1', '50', '60', '0', '0']);
    assert.equal(columns(first, 'setMark'), undefined, 'kinds without requests are left out');
    const lines = first.split('\n').map(line => line.trim());
    assert.ok(lines.includes('echo 60% of 10 pulled rows; unchanged 25% of 8 sent entries; empty pulls 50% of 4'), first);
    assert.ok(lines.includes('0.26 KB down per new item (8 new); requests avg 550 ms, max 2600 ms, slow 17% (1 of 6)'), first);
    assert.ok(lines.includes('unsent age avg 3.0 s, max 5.0 s (4 keys); 0 failed rounds, 0 retries'), first);
    const lastLines = last.split('\n').map(line => line.trim());
    assert.ok(lastLines.includes('echo n/a of 0 pulled rows; unchanged n/a of 0 sent entries; empty pulls n/a of 0'), last);
    assert.ok(lastLines.includes('unsent age n/a (0 keys); 1 failed round, 1 retry'), last);
    assert.deepEqual(columns(last, 'pushSeen'), ['pushSeen', '1', '0.1', '0.0', '3000', '3000', '1', '1']);
    assert.equal(formatReport(mergeDownloads([readMetricsFile(chrome), readMetricsFile(firefox)])).trim(), result.stdout.trim());
});

test('metrics report: --json prints the merged data; a file that is not a metrics download is refused', () => {
    const result = run('--json', chrome, firefox);
    assert.equal(result.status, 0, result.stderr);
    const merged = JSON.parse(result.stdout);
    assert.equal(merged.browsers['Firefox 133 Windows'].days['2026-12-01'].total.pushSeenFailed, 1);
    assert.equal(merged.browsers['Chrome 131 Windows'].days['2026-11-30'].derived.echoShare, 0.6);
    const bad = run(path.join(here, '..', 'package.json'));
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /package\.json: not a cross-market-highlighter-metrics download/);
    assert.equal(run().status, 1, 'no file given');
});
