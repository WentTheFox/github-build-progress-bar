/*
 * The estimation model.
 *
 * Input: the live job list of a run plus per-job runtimes learnt from previous
 * runs of the same workflow. Output: how far along the run probably is, and
 * how much longer it should take.
 *
 * The model is deliberately simple and explainable:
 *  - every job gets an expected duration (median of its own history, then the
 *    median of its base name, then the median of all jobs, then a default);
 *  - finished jobs count as 100%, running jobs as elapsed/expected capped just
 *    below 1, queued jobs as 0%;
 *  - the duration-weighted mean of those gives the work still to do, which is
 *    converted to wall-clock seconds with the median length of past runs (that
 *    total already absorbs queueing and jobs running in parallel);
 *  - the ETA is never shorter than the longest running job still needs, and
 *    the percentage is derived from the same remaining time, so the bar, the
 *    percentage and the ETA cannot contradict each other.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.GHPBEstimate = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULTS = {
    defaultJobSeconds: 45,
    minExpectedSeconds: 3,
    maxExpectedSeconds: 6 * 3600,
    maxSamplesPerJob: 10,
    runningCap: 0.97,
    overallCap: 0.995
  };

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function median(values) {
    const clean = (values || [])
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);
    if (!clean.length) return null;
    const mid = Math.floor(clean.length / 2);
    return clean.length % 2 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
  }

  function normalizeName(name) {
    return String(name || '')
      .toLowerCase()
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** "test (ubuntu-latest, 18)" -> "test", for matrix cells whose name varies. */
  function baseName(name) {
    return normalizeName(name)
      .replace(/\s*[([][^)\]]*[)\]]\s*$/, '')
      .trim();
  }

  function buildIndex(history) {
    const exact = new Map();
    const base = new Map();
    const all = [];

    function add(map, key, samples) {
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      const bucket = map.get(key);
      for (const sample of samples || []) {
        const n = Number(sample);
        if (Number.isFinite(n) && n > 0) {
          bucket.push(n);
          all.push(n);
        }
      }
    }

    for (const [rawName, samples] of Object.entries((history && history.jobs) || {})) {
      const name = normalizeName(rawName);
      if (!name) continue;
      add(exact, name, samples);
      add(base, baseName(rawName), samples);
    }

    return { exact, base, globalMedian: median(all), jobCount: exact.size };
  }

  function expectedFromHistory(name, index, defaults) {
    const exact = median(index.exact.get(normalizeName(name)));
    if (exact != null) return { seconds: exact, matched: 'exact' };

    const base = median(index.base.get(baseName(name)));
    if (base != null) return { seconds: base, matched: 'base' };

    if (index.globalMedian != null) return { seconds: index.globalMedian, matched: 'global' };

    return { seconds: defaults.defaultJobSeconds, matched: 'default' };
  }

  function toMillis(value) {
    if (value == null) return null;
    if (typeof value === 'number') return value;
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }

  /**
   * @param {object} input
   * @param {Array} input.jobs
   * @param {object} [input.history]
   * @param {string|number} [input.runCreatedAt]
   * @param {string|number} [input.runUpdatedAt]
   * @param {string} [input.runStatus]
   * @param {number} [input.now]
   * @param {object} [input.defaults]
   */
  function estimateProgress(input) {
    const options = Object.assign({}, DEFAULTS, (input && input.defaults) || {});
    const now = input && input.now ? input.now : Date.now();
    const runCreatedAt = toMillis(input && input.runCreatedAt);
    const runUpdatedAt = toMillis(input && input.runUpdatedAt);

    const rawJobs = Array.isArray(input && input.jobs) ? input.jobs : [];
    const history = (input && input.history) || null;
    const index = buildIndex(history);

    const jobs = rawJobs.map((job) => {
      const expected = expectedFromHistory(job.name, index, options);
      const status = job.status === 'completed' || job.status === 'in_progress' ? job.status : 'queued';
      const conclusion = job.conclusion || null;
      const skipped = status === 'completed' && (conclusion === 'skipped' || conclusion === 'cancelled');

      const startedAt = toMillis(job.startedAt);
      const firstSeenAt = toMillis(job.firstSeenAt);
      let elapsed = null;
      if (startedAt != null) elapsed = Math.max(0, (now - startedAt) / 1000);
      else if (firstSeenAt != null) elapsed = Math.max(0, (now - firstSeenAt) / 1000);

      return {
        key: job.key != null ? String(job.key) : normalizeName(job.name),
        name: job.name || 'job',
        status,
        conclusion,
        expectedSeconds: clamp(expected.seconds, options.minExpectedSeconds, options.maxExpectedSeconds),
        matched: expected.matched,
        elapsedSeconds: elapsed,
        skipped
      };
    });

    const counts = {
      total: jobs.length,
      completed: jobs.filter((j) => j.status === 'completed').length,
      running: jobs.filter((j) => j.status === 'in_progress').length,
      queued: jobs.filter((j) => j.status === 'queued').length
    };

    const allDone = counts.total > 0 && counts.completed === counts.total;
    const knownStatus = String((input && input.runStatus) || '').toLowerCase();
    const state = allDone || knownStatus === 'completed'
      ? 'completed'
      : counts.running > 0
        ? 'running'
        : 'queued';

    // For a finished run the elapsed time is its duration, not the age since it
    // started: a completed run viewed hours later must not read "Completed in
    // 3h". Reruns keep the original created_at, so updated_at is the end.
    let runElapsed = null;
    if (runCreatedAt != null) {
      const end = state === 'completed' && runUpdatedAt != null && runUpdatedAt > runCreatedAt
        ? runUpdatedAt
        : now;
      runElapsed = Math.max(0, (end - runCreatedAt) / 1000);
    }

    if (!jobs.length) {
      return {
        state,
        indeterminate: state !== 'completed',
        percent: state === 'completed' ? 1 : 0,
        remainingSeconds: null,
        expectedTotalSeconds: median((history && history.totals) || []),
        elapsedSeconds: runElapsed,
        counts,
        jobs: [],
        confidence: 0,
        hasHistory: !!(history && Object.keys(history.jobs || {}).length)
      };
    }

    const weights = jobs.map((job) => (job.skipped ? 2 : job.expectedSeconds));
    const weightTotal = weights.reduce((a, b) => a + b, 0) || 1;

    // The wall clock of past runs already accounts for queueing and for jobs
    // running in parallel, which a plain sum of job durations cannot.
    let expectedTotal = median((history && history.totals) || []);
    if (expectedTotal == null) expectedTotal = weightTotal * 1.25;

    let achieved = 0;
    const detailed = jobs.map((job, i) => {
      let progress;
      if (job.status === 'completed') {
        progress = 1;
      } else if (job.status === 'in_progress') {
        const elapsed = job.elapsedSeconds;
        // Without a start time (a job that was already running when the page
        // was opened) assume a little progress rather than zero. The caller
        // fills in first-seen timestamps where it can.
        progress = elapsed == null
          ? 0.35
          : clamp(elapsed / job.expectedSeconds, 0.02, options.runningCap);
      } else {
        progress = 0;
      }

      achieved += weights[i] * progress;

      return Object.assign({}, job, {
        weight: weights[i],
        progress,
        expectedPercent: weights[i] / weightTotal
      });
    });

    // Share of the weighted work that is done. Uniform rescaling cancels out,
    // so this stays proportional even with very wide parallel matrices.
    const ratio = achieved / weightTotal;

    // A wide matrix finishes most of its weighted work early while one long
    // job is still running, so the weighted remainder alone would race the bar
    // to 99%. The longest running job always needs at least its own remaining
    // time, and that is a hard floor for the ETA.
    let criticalSeconds = 0;
    for (const job of detailed) {
      if (job.status !== 'in_progress') continue;
      const left = job.elapsedSeconds == null
        ? job.expectedSeconds * (1 - job.progress)
        : job.expectedSeconds - job.elapsedSeconds;
      if (left > criticalSeconds) criticalSeconds = left;
    }

    let remaining = Math.max((1 - ratio) * expectedTotal, criticalSeconds);
    remaining = Math.max(0, remaining);

    // If the run is already past its expected length, stretch the total instead
    // of pinning the ETA to zero, and keep the percentage consistent with it.
    const clock = state === 'running' && runElapsed != null ? runElapsed : 0;
    expectedTotal = Math.max(expectedTotal, clock + remaining);

    let percent = expectedTotal > 0 ? 1 - remaining / expectedTotal : 0;
    if (state === 'completed') percent = 1;
    else percent = clamp(percent, 0, options.overallCap);

    const matchedJobs = jobs.filter((j) => j.matched === 'exact' || j.matched === 'base').length;

    return {
      state,
      indeterminate: false,
      percent,
      remainingSeconds: state === 'completed' ? 0 : Math.max(0, Math.round(remaining)),
      expectedTotalSeconds: Math.round(expectedTotal),
      elapsedSeconds: runElapsed == null ? null : Math.round(runElapsed),
      counts,
      jobs: detailed,
      confidence: jobs.length ? matchedJobs / jobs.length : 0,
      hasHistory: !!(history && Object.keys(history.jobs || {}).length)
    };
  }

  /** 64 -> "1m 4s", 8 -> "8s", 7325 -> "2h 2m" */
  function formatDuration(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    if (total < 60) return total + 's';
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours > 0) return hours + 'h ' + minutes + 'm';
    if (minutes >= 10) return minutes + 'm';
    return minutes + 'm ' + secs.toString().padStart(2, '0') + 's';
  }

  return {
    DEFAULTS,
    clamp,
    median,
    normalizeName,
    baseName,
    estimateProgress,
    formatDuration
  };
});
