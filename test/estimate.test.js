'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const estimate = require('../src/lib/estimate.js');

const NOW = Date.parse('2026-12-09T12:00:00Z');
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

function run(jobs, history, extra) {
  return estimate.estimateProgress(
    Object.assign(
      {
        jobs,
        history,
        now: NOW,
        runCreatedAt: new Date(NOW).toISOString()
      },
      extra || {}
    )
  );
}

test('median ignores bad samples', () => {
  assert.equal(estimate.median([3, 1, 2]), 2);
  assert.equal(estimate.median([4, 1, 3, 2]), 2.5);
  assert.equal(estimate.median([]), null);
  assert.equal(estimate.median([0, -1, NaN, null]), null);
});

test('finished and running jobs are weighted by expected duration', () => {
  const result = run(
    [
      { key: 'a', name: 'build', status: 'completed', conclusion: 'success' },
      { key: 'b', name: 'test', status: 'in_progress', startedAt: iso(60 * 1000) }
    ],
    { jobs: { build: [120], test: [120] }, totals: [240] }
  );

  assert.equal(result.state, 'running');
  assert.equal(result.counts.total, 2);
  assert.equal(result.counts.completed, 1);
  assert.equal(result.counts.running, 1);
  assert.equal(result.percent, 0.75);
  assert.equal(result.remainingSeconds, 60);
  assert.equal(result.jobs[0].progress, 1);
  assert.equal(result.jobs[1].progress, 0.5);
  assert.equal(result.confidence, 1);
});

test('a long job moves the bar more than a short one', () => {
  const result = run(
    [
      { key: 'a', name: 'long', status: 'in_progress', startedAt: iso(300 * 1000) },
      { key: 'b', name: 'short', status: 'queued' }
    ],
    { jobs: { long: [600], short: [60] }, totals: [660] }
  );

  assert.ok(result.jobs[0].weight > result.jobs[1].weight);
  assert.ok(Math.abs(result.percent - 300 / 660) < 0.01, 'percent should reflect the weights');
});

test('a completed run is 100%', () => {
  const result = run(
    [
      { key: 'a', name: 'build', status: 'completed', conclusion: 'success' },
      { key: 'b', name: 'test', status: 'completed', conclusion: 'failure' }
    ],
    { jobs: { build: [60], test: [60] }, totals: [120] }
  );

  assert.equal(result.state, 'completed');
  assert.equal(result.percent, 1);
  assert.equal(result.remainingSeconds, 0);
});

test('a completed run reports its duration, not its age', () => {
  const result = run(
    [{ key: 'a', name: 'build', status: 'completed', conclusion: 'success' }],
    { jobs: { build: [120] }, totals: [120] },
    { runCreatedAt: iso(10 * 60 * 1000), runUpdatedAt: iso(8 * 60 * 1000) }
  );

  assert.equal(result.state, 'completed');
  assert.equal(result.elapsedSeconds, 120);
});

test('queued runs have no progress but a sane expectation', () => {
  const result = run(
    [
      { key: 'a', name: 'build', status: 'queued' },
      { key: 'b', name: 'test', status: 'queued' }
    ],
    { jobs: { build: [100], test: [100] }, totals: [200] }
  );

  assert.equal(result.state, 'queued');
  assert.equal(result.percent, 0);
  assert.equal(result.remainingSeconds, 200);
  assert.equal(result.counts.queued, 2);
});

test('matrix cells fall back to their base name', () => {
  const result = run(
    [{ key: 'a', name: 'test (windows)', status: 'queued' }],
    { jobs: { 'test (ubuntu)': [100], 'test (macos)': [300] }, totals: [] }
  );

  assert.equal(result.jobs[0].matched, 'base');
  assert.equal(result.jobs[0].expectedSeconds, 200);
});

test('unknown jobs use the global median, then the default', () => {
  const withGlobal = run([{ key: 'a', name: 'mystery', status: 'queued' }], {
    jobs: { build: [90], test: [30] },
    totals: []
  });
  assert.equal(withGlobal.jobs[0].matched, 'global');
  assert.equal(withGlobal.jobs[0].expectedSeconds, 60);

  const noHistory = run([{ key: 'a', name: 'mystery', status: 'queued' }], null);
  assert.equal(noHistory.jobs[0].matched, 'default');
  assert.equal(noHistory.jobs[0].expectedSeconds, estimate.DEFAULTS.defaultJobSeconds);
  assert.equal(noHistory.hasHistory, false);
});

test('running jobs never reach 100% and the ETA stays finite when overdue', () => {
  const result = run(
    [{ key: 'a', name: 'slow', status: 'in_progress', startedAt: iso(300 * 1000) }],
    { jobs: { slow: [100] }, totals: [100] },
    { runCreatedAt: iso(300 * 1000) }
  );

  assert.equal(result.jobs[0].progress, estimate.DEFAULTS.runningCap);
  assert.ok(result.percent <= estimate.DEFAULTS.overallCap);
  assert.ok(result.remainingSeconds > 0);
  assert.ok(result.expectedTotalSeconds > 300);
});

test('skipped jobs barely affect the bar', () => {
  const result = run(
    [
      { key: 'a', name: 'optional', status: 'completed', conclusion: 'skipped' },
      { key: 'b', name: 'build', status: 'in_progress', startedAt: iso(30 * 1000) }
    ],
    { jobs: { optional: [600], build: [100] }, totals: [100] }
  );

  assert.ok(result.percent < 0.75, 'skipped job must not count as a long finished job');
  assert.ok(result.jobs.find((job) => job.name === 'optional').weight < 5);
});

test('elapsed time is taken from the run creation time', () => {
  const result = run(
    [{ key: 'a', name: 'build', status: 'in_progress', startedAt: iso(60 * 1000) }],
    { jobs: { build: [120] }, totals: [120] },
    { runCreatedAt: iso(600 * 1000) }
  );
  assert.equal(result.elapsedSeconds, 600);
});

test('a single long job in a parallel matrix keeps the ETA and percent honest', () => {
  // 99 cells of a 7 minute matrix finished, one is half way: almost all of the
  // weighted work is done, but there are still 3.5 minutes of wall clock left.
  const jobs = [];
  for (let i = 0; i < 99; i += 1) {
    jobs.push({ key: 'cell ' + i, name: 'test (ubuntu, ' + i + ')', status: 'completed', conclusion: 'success' });
  }
  jobs.push({ key: 'last', name: 'deploy', status: 'in_progress', startedAt: iso(210 * 1000) });

  const result = run(
    jobs,
    { jobs: { 'test (ubuntu)': [420], deploy: [420] }, totals: [480] },
    { runCreatedAt: iso(270 * 1000) }
  );

  assert.equal(result.remainingSeconds, 210);
  assert.ok(Math.abs(result.percent - (1 - 210 / 480)) < 0.01, 'percent follows the remaining wall clock');
  assert.ok(result.percent < 0.97, 'the bar must not race ahead of the remaining time');
});

test('percent, ETA and expected total always agree', () => {
  const scenarios = [
    [
      [
        { key: 'a', name: 'build', status: 'completed', conclusion: 'success' },
        { key: 'b', name: 'test', status: 'in_progress', startedAt: iso(60 * 1000) }
      ],
      { jobs: { build: [120], test: [120] }, totals: [240] }
    ],
    [
      [{ key: 'a', name: 'slow', status: 'in_progress', startedAt: iso(300 * 1000) }],
      { jobs: { slow: [100] }, totals: [100] }
    ],
    [
      [{ key: 'a', name: 'build', status: 'queued' }],
      { jobs: { build: [90] }, totals: [100] }
    ]
  ];

  for (const [jobs, history] of scenarios) {
    const result = run(jobs, history);
    const fromTotal = 1 - result.remainingSeconds / result.expectedTotalSeconds;
    assert.ok(Math.abs(result.percent - fromTotal) < 0.02, 'percent should come from the shown ETA');
  }
});

test('formatDuration is compact and stable', () => {
  assert.equal(estimate.formatDuration(0), '0s');
  assert.equal(estimate.formatDuration(8), '8s');
  assert.equal(estimate.formatDuration(64), '1m 04s');
  assert.equal(estimate.formatDuration(600), '10m');
  assert.equal(estimate.formatDuration(3725), '1h 2m');
});
