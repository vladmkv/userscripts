// Merges metrics downloads of the Cross-Market Seen Item Highlighter (panel group Metrics, button Download; format
// "cross-market-highlighter-metrics", version 1) from one or more browsers and prints a table per day and browser
// with derived ratios. Downloads are grouped by their "browser" label. The same tab in two downloads of one browser
// counts once: a later download holds at least the counts of an earlier one, so each counter takes the larger
// value; day totals are summed again from the tabs.
// Run: node tools/metrics-report/report.mjs [--json] <download.json>...
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const FORMAT = 'cross-market-highlighter-metrics';
const KINDS = ['pushSeen', 'setMark', 'pullRound', 'pullLoad', 'refresh', 'signIn'];
const SUFFIXES = ['Count', 'BytesUp', 'BytesDown', 'Ms', 'MaxMs', 'Slow', 'Failed'];
const OTHER_COUNTERS = ['pullRoundRows', 'pullRoundEmpty', 'pullLoadRows', 'pullLoadEmpty', 'sentEntries', 'echoRows',
    'unchangedEntries', 'receivedRows', 'nullMarks', 'failedRounds', 'retriesScheduled', 'unsentAgeSumMs', 'unsentAgeMaxMs',
    'unsentAgeCount', 'newItems', 'clicks', 'batchKeysWritten', 'batchFolds', 'cacheFolds', 'cacheFoldMs', 'cacheFoldMaxMs'];

const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;

export function readMetricsFile(file) {
    let data = null;
    try {
        data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        data = null;
    }
    if (data?.format !== FORMAT || data.version !== 1 || typeof data.days !== 'object' || data.days === null) {
        throw new Error(`${path.basename(file)}: not a ${FORMAT} download (version 1)`);
    }
    return data;
}

// Ratios are null when their base is 0.
export function derive(total) {
    const value = name => total[name] ?? 0;
    const sum = suffix => KINDS.reduce((result, kind) => result + value(`${kind}${suffix}`), 0);
    const ratio = (part, base) => (base > 0 ? part / base : null);
    const pulledRows = value('pullRoundRows') + value('pullLoadRows');
    const pulls = value('pullRoundCount') + value('pullLoadCount');
    const emptyPulls = value('pullRoundEmpty') + value('pullLoadEmpty');
    const requests = sum('Count');
    const kbDown = sum('BytesDown') / 1024;
    return {
        pulledRows,
        echoShare: ratio(value('echoRows'), pulledRows),
        sentEntries: value('sentEntries'),
        unchangedShare: ratio(value('unchangedEntries'), value('sentEntries')),
        pulls,
        emptyPulls,
        emptyPullShare: ratio(emptyPulls, pulls),
        kbDown,
        kbUp: sum('BytesUp') / 1024,
        kbDownPerNewItem: ratio(kbDown, value('newItems')),
        requests,
        requestAvgMs: ratio(sum('Ms'), requests),
        requestMaxMs: Math.max(0, ...KINDS.map(kind => value(`${kind}MaxMs`))),
        slowRequests: sum('Slow'),
        slowShare: ratio(sum('Slow'), requests),
        failedRequests: sum('Failed'),
        unsentAgeAvgMs: ratio(value('unsentAgeSumMs'), value('unsentAgeCount')),
        unsentAgeMaxMs: value('unsentAgeMaxMs')
    };
}

export function mergeDownloads(downloads) {
    const names = new Set([...KINDS.flatMap(kind => SUFFIXES.map(suffix => `${kind}${suffix}`)), ...OTHER_COUNTERS]);
    const browsers = {};
    for (const download of downloads) {
        Object.keys(download.fields || {}).forEach(name => names.add(name));
        const browser = browsers[String(download.browser || 'unknown browser')] ||= { scriptVersions: [], days: {} };
        if (!browser.scriptVersions.includes(download.scriptVersion)) browser.scriptVersions.push(download.scriptVersion);
        for (const [day, data] of Object.entries(download.days)) {
            const tabs = (browser.days[day] ||= { tabs: {} }).tabs;
            for (const [tab, counters] of Object.entries(data?.tabs || {})) {
                const merged = tabs[tab] ||= {};
                for (const [name, value] of Object.entries(counters || {})) {
                    if (!Number.isFinite(value)) continue;
                    names.add(name);
                    merged[name] = Math.max(merged[name] ?? 0, value);
                }
            }
        }
    }
    for (const browser of Object.values(browsers)) {
        for (const day of Object.values(browser.days)) {
            const total = Object.fromEntries([...names].map(name => [name, 0]));
            Object.values(day.tabs).forEach(counters => Object.entries(counters).forEach(([name, value]) => {
                total[name] = name.includes('Max') ? Math.max(total[name], value) : total[name] + value;
            }));
            day.total = total;
            day.derived = derive(total);
        }
    }
    return { browsers };
}

export function formatReport(merged) {
    const percent = share => (share === null ? 'n/a' : `${Math.round(share * 100)}%`);
    const rows = Object.entries(merged.browsers).flatMap(([browser, data]) => Object.entries(data.days).map(([day, values]) => ({ browser, day, ...values })))
        .sort((a, b) => a.day.localeCompare(b.day) || a.browser.localeCompare(b.browser));
    const blocks = rows.map(({ browser, day, tabs, total, derived }) => {
        const cells = values => values.map((text, index) => (index === 0 ? String(text).padEnd(10) : String(text).padStart(index === 1 ? 5 : 8))).join(' ');
        const lines = [`${day}  ${browser}  (${plural(Object.keys(tabs).length, 'tab')})`, `  ${cells(['kind', 'count', 'KB up', 'KB down', 'avg ms', 'max ms', 'slow', 'failed'])}`];
        KINDS.filter(kind => total[`${kind}Count`] > 0).forEach(kind => {
            const count = total[`${kind}Count`];
            lines.push(`  ${cells([kind, count, (total[`${kind}BytesUp`] / 1024).toFixed(1), (total[`${kind}BytesDown`] / 1024).toFixed(1),
                Math.round(total[`${kind}Ms`] / count), total[`${kind}MaxMs`], total[`${kind}Slow`], total[`${kind}Failed`]])}`);
        });
        lines.push(`  echo ${percent(derived.echoShare)} of ${derived.pulledRows} pulled rows; unchanged ${percent(derived.unchangedShare)} of `
            + `${derived.sentEntries} sent entries; empty pulls ${percent(derived.emptyPullShare)} of ${derived.pulls}`);
        lines.push(`  ${derived.kbDownPerNewItem === null ? 'n/a' : derived.kbDownPerNewItem.toFixed(2)} KB down per new item (${total.newItems} new); `
            + `requests avg ${derived.requestAvgMs === null ? 'n/a' : Math.round(derived.requestAvgMs)} ms, max ${derived.requestMaxMs} ms, `
            + `slow ${percent(derived.slowShare)} (${derived.slowRequests} of ${derived.requests})`);
        const age = total.unsentAgeCount > 0
            ? `avg ${(derived.unsentAgeAvgMs / 1000).toFixed(1)} s, max ${(derived.unsentAgeMaxMs / 1000).toFixed(1)} s` : 'n/a';
        lines.push(`  unsent age ${age} (${plural(total.unsentAgeCount, 'key')}); ${plural(total.failedRounds, 'failed round')}, `
            + `${plural(total.retriesScheduled, 'retry', 'retries')}`);
        return lines.join('\n');
    });
    return `${blocks.join('\n\n')}\n`;
}

function main(args) {
    const json = args.includes('--json');
    const files = args.filter(arg => arg !== '--json');
    if (files.length === 0) {
        console.error('Usage: node tools/metrics-report/report.mjs [--json] <metrics download .json>...');
        return 1;
    }
    try {
        const merged = mergeDownloads(files.map(readMetricsFile));
        process.stdout.write(json ? `${JSON.stringify(merged, null, 2)}\n` : formatReport(merged));
        return 0;
    } catch (error) {
        console.error(error.message);
        return 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
