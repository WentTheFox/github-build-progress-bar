'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const parse = require('../src/lib/parse.js');

test('parseDurationText handles GitHub duration strings', () => {
  assert.equal(parse.parseDurationText('11s'), 11);
  assert.equal(parse.parseDurationText('1m 4s'), 64);
  assert.equal(parse.parseDurationText('2 minutes'), 120);
  assert.equal(parse.parseDurationText('1h 2m 3s'), 3723);
  assert.equal(parse.parseDurationText('1 hour 5 minutes'), 3900);
  assert.equal(parse.parseDurationText('in 3m'), 180);
  assert.equal(parse.parseDurationText('PT1M4S'), 64);
  assert.equal(parse.parseDurationText('in progress'), null);
  assert.equal(parse.parseDurationText(''), null);
  assert.equal(parse.parseDurationText(null), null);
});

test('normalizeConclusion maps GitHub conclusion names', () => {
  assert.equal(parse.normalizeConclusion('success'), 'success');
  assert.equal(parse.normalizeConclusion('WORKFLOW_RUN_CONCLUSION_FAILURE'), 'failure');
  assert.equal(parse.normalizeConclusion('timed_out'), 'failure');
  assert.equal(parse.normalizeConclusion('cancelled'), 'cancelled');
  assert.equal(parse.normalizeConclusion('skipped'), 'skipped');
  assert.equal(parse.normalizeConclusion(null), null);
});

test('normalizeStatus maps run and job statuses', () => {
  assert.equal(parse.normalizeStatus('WORKFLOW_RUN_STATUS_IN_PROGRESS'), 'in_progress');
  assert.equal(parse.normalizeStatus('WORKFLOW_RUN_STATUS_COMPLETED'), 'completed');
  assert.equal(parse.normalizeStatus('in_progress'), 'in_progress');
  assert.equal(parse.normalizeStatus('waiting'), 'queued');
  assert.equal(parse.normalizeStatus('completed'), 'completed');
});

test('parseJobGroups flattens flat and nested groups', () => {
  const payload = {
    jobGroups: [
      {
        name: 'build',
        nonNested: {
          jobs: [
            { id: 1, displayName: 'build (ubuntu)', status: 'completed', conclusion: 'success', jobId: 'build' },
            { id: 2, displayName: 'build &amp; test', status: 'in_progress', conclusion: null, jobId: 'build-2' }
          ]
        }
      },
      {
        name: 'ci',
        nested: {
          groups: [
            {
              name: 'inner',
              nonNested: {
                jobs: [
                  { id: 3, displayName: 'inner job', status: 'queued', conclusion: null, jobId: 'job' }
                ]
              }
            }
          ]
        }
      }
    ],
    totalCount: 3,
    hasMore: false
  };

  const jobs = parse.parseJobGroups(payload);
  assert.equal(jobs.length, 3);
  assert.deepEqual(
    jobs.map((job) => job.name),
    ['build (ubuntu)', 'build & test', 'inner job']
  );
  assert.equal(jobs[1].status, 'in_progress');
  assert.equal(jobs[2].status, 'queued');
  assert.equal(jobs[0].id, '1');
});

test('parseJobGroups tolerates unknown shapes and misses', () => {
  assert.deepEqual(parse.parseJobGroups(null), []);
  assert.deepEqual(parse.parseJobGroups({ jobGroups: [] }), []);
  const jobs = parse.parseJobGroups({ jobGroups: [{ name: 'x' }] });
  assert.deepEqual(jobs, []);
});

const GRAPH_HTML = `
<streaming-graph-job
  class="js-socket-channel WorkflowJob"
    data-concluded="true"
    data-job-id="build" data-group-id="group-_">
  <a class="WorkflowJob-title" id="workflow-job-name-build">
    <svg aria-label="completed successfully: "></svg>
    <span class="css-truncate css-truncate-overflow" data-target="streaming-graph-job.name">
      build
    </span>
          <div class="flex-self-baseline text-small color-fg-muted flex-shrink-0 pl-1">
              1m 4s
          </div>
  </a>
</streaming-graph-job>
<streaming-graph-job
  class="js-socket-channel WorkflowJob"
    data-concluded="false"
    data-job-id="test">
  <a class="WorkflowJob-title">
    <svg aria-label="currently running: "></svg>
    <span data-target="streaming-graph-job.name">
      test &amp; lint
    </span>
          <div class="flex-self-baseline text-small color-fg-muted flex-shrink-0 pl-1">
              <relative-time format="elapsed" datetime="2026-12-09T03:55:33Z"></relative-time>
          </div>
  </a>
</streaming-graph-job>
<streaming-graph-job data-concluded="true" data-job-id="skip">
  <a><svg aria-label="skipped: "></svg>
    <span data-target="streaming-graph-job.name">optional</span>
    <div class="flex-self-baseline text-small color-fg-muted flex-shrink-0 pl-1">2s</div>
  </a>
</streaming-graph-job>
`;

test('parseGraphJobCards reads status, times and names', () => {
  const cards = parse.parseGraphJobCards(GRAPH_HTML);
  assert.equal(cards.length, 3);

  assert.equal(cards[0].slug, 'build');
  assert.equal(cards[0].name, 'build');
  assert.equal(cards[0].status, 'completed');
  assert.equal(cards[0].conclusion, 'success');
  assert.equal(cards[0].duration_seconds, 64);

  assert.equal(cards[1].name, 'test & lint');
  assert.equal(cards[1].status, 'in_progress');
  assert.equal(cards[1].started_at, '2026-12-09T03:55:33Z');
  assert.equal(cards[1].duration_seconds, null);

  assert.equal(cards[2].conclusion, 'skipped');
  assert.equal(cards[2].duration_seconds, 2);
});

test('parseGraphJobCards derives completed_at from start plus duration', () => {
  const html = `
<streaming-graph-job data-concluded="true" data-job-id="build">
  <a>
    <svg aria-label="completed successfully: "></svg>
    <span data-target="streaming-graph-job.name">build</span>
    <div class="flex-self-baseline text-small color-fg-muted flex-shrink-0 pl-1">
      <relative-time format="elapsed" datetime="2026-12-09T03:55:33Z"></relative-time>
      1m 4s
    </div>
  </a>
</streaming-graph-job>`;
  const cards = parse.parseGraphJobCards(html);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].completed_at, '2026-12-09T03:56:37.000Z');
});

test('parseRunPage extracts trigger time, attempt and links', () => {
  const html = `
    <span>Triggered via pull request
      <relative-time tense="past" datetime="2026-12-09T03:12:33Z">December 9</relative-time>
    </span>
    <script type="application/json" data-target="react-partial.embeddedData">
      {"props":{"jobGroupsFetchUrl":"/acme/app/actions/runs/42/job_groups_batch?attempt=2"}}
    </script>
    <a href="/acme/app/actions/workflows/ci.yml">CI</a>
  `;

  const info = parse.parseRunPage(html);
  assert.equal(info.created_at, '2026-12-09T03:12:33Z');
  assert.equal(info.attempt, 2);
  assert.equal(info.job_groups_url, '/acme/app/actions/runs/42/job_groups_batch?attempt=2');
  assert.equal(info.workflow_href, '/acme/app/actions/workflows/ci.yml');
});

test('parseWorkflowRuns reads the embedded run list', () => {
  const payload = {
    payload: {
      workflowRunsRoute: {
        workflowRuns: [
          {
            id: '111',
            workflowName: 'CI',
            state: { status: 'WORKFLOW_RUN_STATUS_COMPLETED', conclusion: 'WORKFLOW_RUN_CONCLUSION_SUCCESS' },
            createdAt: { timestamp: '2026-12-09T00:25:56Z' },
            timing: { kind: 'WORKFLOW_RUN_TIMING_KIND_DURATION', text: '6m 12s' },
            branch: { title: 'main' },
            workflowFilePath: '.github/workflows/ci.yml'
          },
          {
            id: '110',
            state: { status: 'WORKFLOW_RUN_STATUS_IN_PROGRESS', conclusion: null },
            createdAt: { timestamp: '2026-12-09T00:00:00Z' },
            timing: { text: 'in progress' },
            branch: { title: 'main' }
          }
        ]
      }
    }
  };

  const html =
    '<script type="application/json" data-target="react-app.embeddedData">' +
    JSON.stringify(payload) +
    '</script>';

  const runs = parse.parseWorkflowRuns(html);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].id, '111');
  assert.equal(runs[0].status, 'completed');
  assert.equal(runs[0].conclusion, 'success');
  assert.equal(runs[0].total_seconds, 372);
  assert.equal(runs[0].branch, 'main');
  assert.equal(runs[1].total_seconds, null);
});

test('parseWorkflowRuns survives pages without a run list', () => {
  assert.deepEqual(parse.parseWorkflowRuns('<html></html>'), []);
  assert.deepEqual(parse.parseWorkflowRuns(''), []);
});
