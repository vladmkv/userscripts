import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation } from '../tools/batch-model-sim/sim.mjs';

// Model of design B (plan "Current design: batch keys and leader", task 39): many tabs on two PCs, focus
// switches, closes, crashes, reloads, slow, failing and lost server answers, offline periods. The stress
// profile makes rare timing cases common (busy PC, slow server, fast tab switching, shared clicked items).
const MINUTES = 15;
const runs = [
    ...Array.from({ length: 20 }, (_, index) => ({ seed: index + 1, profile: 'normal' })),
    ...Array.from({ length: 10 }, (_, index) => ({ seed: index + 1, profile: 'stress' })),
    ...Array.from({ length: 5 }, (_, index) => ({ seed: index + 101, profile: 'normal', browserCount: 3 })),
    ...Array.from({ length: 5 }, (_, index) => ({ seed: index + 101, profile: 'stress', browserCount: 3 }))
].map(options => ({ ...options, ...runSimulation({ ...options, minutes: MINUTES }) }));

test('design B: no item, seen time or click is lost, and every invariant holds over many seeded runs', () => {
    for (const run of runs) assert.deepEqual(run.violations.slice(0, 5), [], `${run.profile} seed ${run.seed}, ${run.browserCount || 2} browsers`);
});

test('the runs reach the hard cases the design must survive', () => {
    const total = key => runs.reduce((sum, run) => sum + run.stats[key], 0);
    for (const key of ['itemsRecorded', 'clicks', 'rounds', 'failedRounds', 'twoLeaderRounds', 'notLeaderRounds',
        'unchangedEntries', 'batchFolds', 'cacheFolds', 'crashes', 'reloads', 'closedTabs',
        'lostResponses', 'offlinePeriods', 'cutRequests', 'longOutages', 'serverOutages']) {
        assert.ok(total(key) > 0, `${key} never happened`);
    }
});

test('the same seed gives the same run', () => {
    assert.deepEqual(runSimulation({ seed: 7, minutes: 5 }).stats, runSimulation({ seed: 7, minutes: 5 }).stats);
});

// Each broken variant must be caught; otherwise the simulation could not see that fault.
for (const mutation of ['delete-before-confirm', 'single-cache-key', 'no-click-time', 'last-seen-time']) {
    test(`a broken variant is detected: ${mutation}`, () => {
        const caught = Array.from({ length: 30 }, (_, index) => index + 1)
            .find(seed => runSimulation({ seed, minutes: MINUTES, mutation, profile: 'stress' }).violations.length > 0);
        assert.ok(caught, `${mutation} passed every seed`);
    });
}
