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
 *  - remaining time is the critical path through the job graph, not the sum
 *    of all remaining work: jobs that run in parallel overlap instead of
 *    adding up. Dependencies are taken from explicit `needs` when a caller
 *    supplies them, otherwise inferred from how jobs overlapped in past
 *    runs' schedules, otherwise jobs are chained sequentially (the old
 *    behaviour). Live evidence wins: two jobs already running at the same
 *    time cannot depend on each other in this run;
 *  - the critical path is calibrated towards the median wall-clock length of
 *    past runs (which also absorbs queueing), the ETA is never shorter than
 *    the raw critical path, and the percentage is derived from the same
 *    remaining time, so the bar, the percentage and the ETA cannot
 *    contradict each other.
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

  /** Median that keeps zero/negative samples (unlike `median`, for gaps). */
  function medianAny(values) {
    const clean = (values || []).map(Number).filter((n) => Number.isFinite(n));
    if (!clean.length) return null;
    clean.sort((a, b) => a - b);
    const mid = Math.floor(clean.length / 2);
    return clean.length % 2 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
  }

  function firstFinite(obj, keys) {
    for (const key of keys) {
      const n = Number(obj && obj[key]);
      if (Number.isFinite(n)) return n;
    }
    return null;
  }

  /**
   * Normalise past-run schedules (`history.schedules`, as recorded by the
   * background worker: per job a start offset and a duration in seconds
   * relative to that run's start) to a list of Maps from normalised job
   * name to {start, finish, duration}. Entries may also be
   * [startOffset, duration] pairs or use finish/endOffsets.
   */
  function normalizeSchedules(history) {
    const raw = (history && (history.schedules || history.runs)) || [];
    const schedules = [];
    for (const entry of raw) {
      const jobs = entry && entry.jobs;
      if (!jobs || typeof jobs !== 'object') continue;
      const map = new Map();
      for (const [rawName, value] of Object.entries(jobs)) {
        const name = normalizeName(rawName);
        if (!name) continue;
        let timing = null;
        if (Array.isArray(value)) {
          const start = Number(value[0]);
          const duration = Number(value[1]);
          if (Number.isFinite(start) && Number.isFinite(duration) && duration > 0) {
            timing = { start, duration, finish: start + duration };
          }
        } else if (value && typeof value === 'object') {
          let start = firstFinite(value, ['start', 'startOffset', 'startedOffset', 'start_offset']);
          let finish = firstFinite(value, ['finish', 'finishOffset', 'finishedOffset', 'endOffset', 'end_offset']);
          let duration = firstFinite(value, ['duration', 'durationSeconds', 'seconds']);
          if (start == null && finish != null && duration != null) start = finish - duration;
          if (finish == null && start != null && duration != null) finish = start + duration;
          if (duration == null && start != null && finish != null) duration = finish - start;
          if (start != null && duration != null && duration > 0) {
            timing = { start, duration, finish: start + duration };
          }
        }
        if (!timing) continue;
        const existing = map.get(name);
        if (existing) {
          // Repeated job with the same name in one run (reusable workflows):
          // keep the overall span.
          const start = Math.min(existing.start, timing.start);
          const finish = Math.max(existing.finish, timing.finish);
          map.set(name, { start, duration: finish - start, finish });
        } else {
          map.set(name, timing);
        }
      }
      if (map.size) schedules.push(map);
    }
    return schedules;
  }

  /**
   * Infer predecessor edges between the live jobs from past schedules:
   * A precedes B when B consistently started only after A finished, and
   * they consistently overlapped when they run side by side. Returns
   * {preds, informed} where `informed` says the schedules actually say
   * something about these jobs (so an all-parallel workflow is not mistaken
   * for "no information" and chained sequentially).
   */
  function inferEdges(jobs, schedules) {
    const preds = jobs.map(() => new Set());
    let informed = false;
    if (!schedules.length || jobs.length < 2) return { preds, informed };

    const names = jobs.map((job) => normalizeName(job.name));
    for (let a = 0; a < jobs.length; a += 1) {
      for (let b = 0; b < jobs.length; b += 1) {
        if (a === b) continue;
        let total = 0;
        let sequential = 0;
        const gaps = [];
        const startDiffs = [];
        for (const schedule of schedules) {
          const ea = schedule.get(names[a]);
          const eb = schedule.get(names[b]);
          if (!ea || !eb) continue;
          total += 1;
          const shorter = Math.min(ea.duration, eb.duration);
          const tolerance = Math.max(10, 0.05 * shorter);
          const gap = eb.start - ea.finish;
          const overlap = Math.min(ea.finish, eb.finish) - Math.max(ea.start, eb.start);
          if (overlap > tolerance) continue;
          if (gap >= -tolerance && eb.start > ea.start) {
            sequential += 1;
            gaps.push(gap);
            startDiffs.push(eb.start - ea.start);
          }
        }
        if (!total) continue;
        informed = true;
        const medianGap = medianAny(gaps);
        const medianStartDiff = medianAny(startDiffs);
        if (
          sequential >= 1 &&
          sequential / total >= 0.7 &&
          medianGap != null && medianGap >= -15 &&
          medianStartDiff != null && medianStartDiff > 0
        ) {
          preds[b].add(a);
        }
      }
    }
    return { preds, informed };
  }

  /** Explicit `needs`/`dependsOn` on live jobs, resolved by key, then name. */
  function explicitEdges(rawJobs, jobs) {
    const preds = jobs.map(() => new Set());
    let informed = false;

    function resolve(token) {
      const text = token && typeof token === 'object'
        ? String(token.key != null ? token.key : token.id != null ? token.id : token.name || '')
        : String(token || '');
      if (!text) return -1;
      let idx = jobs.findIndex((job) => job.key === text);
      if (idx === -1) idx = jobs.findIndex((job) => normalizeName(job.name) === normalizeName(text));
      return idx;
    }

    rawJobs.forEach((raw, i) => {
      const needs = (raw && (raw.needs || raw.dependsOn || raw.dependencies)) || [];
      const list = Array.isArray(needs) ? needs : [needs];
      for (const token of list) {
        const pred = resolve(token);
        if (pred >= 0 && pred !== i) {
          preds[i].add(pred);
          informed = true;
        }
      }
    });
    return { preds, informed };
  }

  /**
   * Drop edges the live run already contradicts: a job cannot depend on a
   * job that had not finished when it started (most visibly, two jobs
   * running at the same time). Uses real start/completion times only, not
   * first-seen fallbacks. Returns the number of edges kept.
   */
  function pruneLiveContradictions(preds, jobs, starts, ends, now) {
    let kept = 0;
    jobs.forEach((job, b) => {
      for (const a of Array.from(preds[b])) {
        const endA = ends[a] != null
          ? ends[a]
          : jobs[a].status === 'in_progress' ? now : null;
        // 5 s of slack for clock/rounding differences between endpoints.
        const contradicted = starts[b] != null && endA != null && starts[b] < endA - 5000;
        if (contradicted) preds[b].delete(a);
        else kept += 1;
      }
    });
    return kept;
  }

  function sequentialPreds(count) {
    const preds = Array.from({ length: count }, () => new Set());
    for (let i = 1; i < count; i += 1) preds[i].add(i - 1);
    return preds;
  }

  /**
   * Longest-path lengths through the graph for full durations and for
   * remaining durations. Returns null on a cycle (callers fall back to a
   * sequential chain, which is acyclic by construction).
   */
  function criticalPaths(preds, full, remainingDurations) {
    const n = preds.length;
    const indegree = preds.map((set) => set.size);
    const successors = Array.from({ length: n }, () => []);
    preds.forEach((set, b) => {
      for (const a of set) successors[a].push(b);
    });

    const queue = [];
    for (let i = 0; i < n; i += 1) if (indegree[i] === 0) queue.push(i);
    const pathFull = new Array(n).fill(0);
    const pathRemaining = new Array(n).fill(0);
    let visited = 0;

    while (queue.length) {
      const node = queue.shift();
      visited += 1;
      let beforeFull = 0;
      let beforeRemaining = 0;
      for (const pred of preds[node]) {
        if (pathFull[pred] > beforeFull) beforeFull = pathFull[pred];
        if (pathRemaining[pred] > beforeRemaining) beforeRemaining = pathRemaining[pred];
      }
      pathFull[node] = beforeFull + full[node];
      pathRemaining[node] = beforeRemaining + remainingDurations[node];
      for (const next of successors[node]) {
        indegree[next] -= 1;
        if (indegree[next] === 0) queue.push(next);
      }
    }

    if (visited !== n) return null;
    return {
      full: pathFull.length ? Math.max.apply(null, pathFull) : 0,
      remaining: pathRemaining.length ? Math.max.apply(null, pathRemaining) : 0
    };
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
        hasHistory: !!(history && (Object.keys(history.jobs || {}).length || (history.schedules || []).length))
      };
    }

    const weights = jobs.map((job) => (job.skipped ? 2 : job.expectedSeconds));
    const weightTotal = weights.reduce((a, b) => a + b, 0) || 1;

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

      return Object.assign({}, job, {
        weight: weights[i],
        progress,
        expectedPercent: weights[i] / weightTotal
      });
    });

    // --- Remaining time as a critical path through the job graph ---------
    // Remaining durations: completed jobs contribute nothing, queued jobs
    // their full expected duration, running jobs whatever is left of theirs.
    const fullDurations = detailed.map((job) => (job.skipped ? 0 : job.expectedSeconds));
    const remainingDurations = detailed.map((job) => {
      if (job.status === 'completed' || job.skipped) return 0;
      if (job.status === 'in_progress') return job.expectedSeconds * (1 - job.progress);
      return job.expectedSeconds;
    });

    const schedules = normalizeSchedules(history);
    const inferred = inferEdges(detailed, schedules);
    const explicit = explicitEdges(rawJobs, detailed);
    const informed = explicit.informed || inferred.informed;

    let preds = detailed.map((_, i) => new Set([
      ...explicit.preds[i],
      ...inferred.preds[i]
    ]));
    if (!informed) preds = sequentialPreds(detailed.length);

    const liveStarts = rawJobs.map((job) => toMillis(job && job.startedAt));
    const liveEnds = rawJobs.map((job) => toMillis(job && (job.completedAt || job.completed_at)));
    pruneLiveContradictions(preds, detailed, liveStarts, liveEnds, now);

    let paths = criticalPaths(preds, fullDurations, remainingDurations);
    if (!paths) {
      // Cyclic dependency claims: fall back to the sequential chain.
      paths = criticalPaths(
        sequentialPreds(detailed.length),
        fullDurations,
        remainingDurations
      ) || { full: 0, remaining: 0 };
    }

    // The wall clock of past runs already accounts for queueing, which a
    // plain critical path of median durations cannot; calibrate the path
    // towards it. The clamp only guards against totals sampled from a
    // different-shaped workflow.
    let expectedTotal = median((history && history.totals) || []);
    let scale;
    if (paths.full > 0 && expectedTotal != null) {
      scale = clamp(expectedTotal / paths.full, 0.5, 2);
    } else if (paths.full > 0) {
      expectedTotal = paths.full * 1.25;
      scale = 1.25;
    } else {
      expectedTotal = expectedTotal != null ? expectedTotal : weightTotal * 1.25;
      scale = 1;
    }

    // Floor for the ETA. With dependency information the raw critical path
    // is a genuine lower bound (the run cannot finish before its longest
    // chain of unfinished jobs). Without it the fallback path is just the
    // old sequential sum, which would defeat the calibration when jobs are
    // in fact parallel, so there the floor is only the longest running job.
    let criticalSeconds = 0;
    for (const job of detailed) {
      if (job.status !== 'in_progress') continue;
      const left = job.elapsedSeconds == null
        ? job.expectedSeconds * (1 - job.progress)
        : Math.max(0, job.expectedSeconds - job.elapsedSeconds);
      if (left > criticalSeconds) criticalSeconds = left;
    }
    const floorSeconds = informed ? paths.remaining : criticalSeconds;
    let remaining = Math.max(paths.remaining * scale, floorSeconds);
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
      hasHistory: !!(history && (Object.keys(history.jobs || {}).length || (history.schedules || []).length))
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
    normalizeSchedules,
    inferEdges,
    estimateProgress,
    formatDuration
  };
});
