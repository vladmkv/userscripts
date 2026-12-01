import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runRealClientSim } from './real-client-sim.mjs';

// The model's hard cases against the real highlighter (task 39): see the header of real-client-sim.mjs for what the
// harness drives, what it checks during the run, and its limitations. Longer runs: REAL_SIM_SEEDS and
// REAL_SIM_MINUTES, or node tests/real-client-sim.mjs --seeds 30 --minutes 15.
const SEEDS = Number(process.env.REAL_SIM_SEEDS || 5);
const MINUTES = Number(process.env.REAL_SIM_MINUTES || 7);
const runs = [];

test('real client: no item, seen time or click is lost and the invariants hold over seeded runs', async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
        const run = await runRealClientSim({ seed, minutes: MINUTES });
        runs.push(run);
        assert.deepEqual(run.violations.slice(0, 5), [], `seed ${seed}`);
        assert.ok(run.serverItems > 0, `seed ${seed} recorded nothing`);
    }
});

test('real client: the runs reach the hard cases', () => {
    const total = key => runs.reduce((sum, run) => sum + run.stats[key], 0);
    for (const key of ['itemsRecorded', 'sharedItems', 'clicks', 'sharedClicks', 'sendAll', 'rounds', 'failedRounds',
        'twoLeaderRounds', 'queuedRounds', 'batchFolds', 'cacheFolds', 'focusSwitches', 'appSwitches', 'newTabs',
        'closedTabs', 'closedLeaders', 'reloads', 'autoReloads', 'crashes', 'restartsWithBatchKeys', 'offlinePeriods',
        'cutRequests', 'lostResponses', 'timeouts', 'serverErrors', 'tooManyRequests', 'serverOutages', 'slowResponses',
        'hiddenTimerDelays']) {
        assert.ok(total(key) > 0, `${key} never happened`);
    }
});

test('real client: the same seed gives the same run', async () => {
    const first = await runRealClientSim({ seed: 3, minutes: 2 });
    const second = await runRealClientSim({ seed: 3, minutes: 2 });
    assert.deepEqual(second.stats, first.stats);
    assert.equal(second.fingerprint, first.fingerprint);
    assert.ok(first.serverItems > 0);
});

// Each patch breaks one rule of the real code (MUTATIONS in real-client-sim.mjs); some seed must catch it with the
// check named here.
const MUTATION_CHECKS = {
    'delete-before-confirm': /I4: /,
    'max-seen-merge': /server seen time of|cache differs from the server/,
    'tick-without-leader': /I3: .* without leading/,
    're-record-known': /I9: /,
    'queued-round-anywhere': /I3: .* without leading|I7: /
};
for (const [mutation, check] of Object.entries(MUTATION_CHECKS)) {
    test(`real client: a broken variant is detected: ${mutation}`, async () => {
        let caught = null;
        for (let seed = 1; seed <= 8 && !caught; seed++) {
            const run = await runRealClientSim({ seed, minutes: MINUTES, mutation });
            caught = run.violations.find(text => check.test(text));
        }
        assert.ok(caught, `${mutation} passed every seed`);
    });
}
