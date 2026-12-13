/*
 * Background service worker / event page.
 *
 * The content script owns the page and the live job list. This side does the
 * one job that needs cross-origin access: talking to api.github.com to learn
 * how long the jobs of past runs took. Results are cached in storage.local so
 * a workflow is refreshed a handful of times per day at most.
 *
 * A token is optional (public repositories work anonymously within GitHub's
 * 60 requests/hour limit). Private repositories need a token with repo access.
 */
'use strict';

const ext = globalThis.chrome || globalThis.browser;
const API_ROOT = 'https://api.github.com';

const DEFAULT_SETTINGS = {
  enabled: true,
  token: '',
  depth: 5,
  cacheHours: 8,
  pollSeconds: 15
};

const MAX_CACHE_ENTRIES = 40;
const CACHE_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const RATE_GUARD_MIN = 8;

function Failure(reason, message) {
  this.reason = reason;
  this.message = message || reason;
  this.name = 'Failure';
}
Failure.prototype = Object.create(Error.prototype);

function storageGet(keys) {
  return new Promise((resolve) => {
    try {
      ext.storage.local.get(keys, (value) => resolve(value || {}));
    } catch (err) {
      resolve({});
    }
  });
}

function storageSet(items) {
  return new Promise((resolve) => {
    try {
      ext.storage.local.set(items, () => resolve());
    } catch (err) {
      resolve();
    }
  });
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

async function getSettings() {
  const stored = await storageGet('settings');
  const merged = Object.assign({}, DEFAULT_SETTINGS, stored.settings || {});
  return {
    enabled: merged.enabled !== false,
    token: String(merged.token || '').trim(),
    depth: clamp(Math.round(Number(merged.depth) || DEFAULT_SETTINGS.depth), 1, 10),
    cacheHours: clamp(Number(merged.cacheHours) || DEFAULT_SETTINGS.cacheHours, 1, 48),
    pollSeconds: clamp(Math.round(Number(merged.pollSeconds) || DEFAULT_SETTINGS.pollSeconds), 5, 120)
  };
}

/* ------------------------------------------------------------------ rate ---- */

let rateState = null;

async function getRate() {
  if (!rateState) {
    const stored = await storageGet('rate');
    rateState = stored.rate || null;
  }
  return rateState;
}

function captureRate(response) {
  const limit = Number(response.headers.get('x-ratelimit-limit'));
  const remaining = Number(response.headers.get('x-ratelimit-remaining'));
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  if (!Number.isFinite(limit) || !Number.isFinite(remaining)) return;
  rateState = {
    limit,
    remaining,
    resetAt: Number.isFinite(reset) ? reset * 1000 : null,
    checkedAt: Date.now()
  };
  storageSet({ rate: rateState });
}

async function guardRate() {
  const rate = await getRate();
  if (!rate || rate.remaining == null) return;
  const resetIn = rate.resetAt ? rate.resetAt - Date.now() : 0;
  if (rate.remaining < RATE_GUARD_MIN && resetIn > 0) {
    throw new Failure(
      'rate-limited',
      'GitHub API budget is nearly exhausted (' +
        rate.remaining +
        ' left). Add a token in the options page for 5000 requests/hour.'
    );
  }
}

/* ------------------------------------------------------------------- api ---- */

async function apiFetch(path) {
  const settings = await getSettings();
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (settings.token) headers.Authorization = 'Bearer ' + settings.token;

  let response;
  try {
    response = await fetch(API_ROOT + path, { headers, cache: 'no-store' });
  } catch (err) {
    throw new Failure('network', 'Could not reach api.github.com.');
  }

  captureRate(response);

  if (response.status === 401) {
    throw new Failure('bad-token', 'GitHub rejected the token. Check it in the options page.');
  }
  if (response.status === 404) {
    throw new Failure(
      'not-found',
      settings.token
        ? 'Repository or run not found. The token may lack access to this repository.'
        : 'Repository or run not found. Private repositories need a token.'
    );
  }
  if (response.status === 403 || response.status === 429) {
    if (response.headers.get('x-ratelimit-remaining') === '0') {
      throw new Failure(
        'rate-limited',
        'GitHub API rate limit reached. Add a token in the options page for 5000 requests/hour.'
      );
    }
    throw new Failure('forbidden', 'GitHub refused the request (403). For private repositories the token needs repo scope.');
  }
  if (!response.ok) {
    throw new Failure('http-' + response.status, 'GitHub API returned ' + response.status + '.');
  }

  return response.json();
}

/* ----------------------------------------------------------------- cache ---- */

async function loadCache() {
  const stored = await storageGet('historyCache');
  const cache = stored.historyCache;
  if (!cache || typeof cache !== 'object') return {};
  const cutoff = Date.now() - CACHE_MAX_AGE_MS;
  const pruned = {};
  let count = 0;
  const entries = Object.entries(cache).sort((a, b) => (b[1].fetchedAt || 0) - (a[1].fetchedAt || 0));
  for (const [key, value] of entries) {
    if (!value || (value.fetchedAt || 0) < cutoff) continue;
    if (count >= MAX_CACHE_ENTRIES) break;
    pruned[key] = value;
    count += 1;
  }
  return pruned;
}

function slimRun(run) {
  if (!run) return null;
  return {
    id: String(run.id),
    name: run.name || null,
    status: run.status || null,
    conclusion: run.conclusion || null,
    created_at: run.created_at || null,
    run_started_at: run.run_started_at || null,
    updated_at: run.updated_at || null,
    run_attempt: run.run_attempt || 1,
    event: run.event || null,
    head_branch: run.head_branch || null,
    head_sha: run.head_sha || null,
    path: run.path || null,
    workflow_id: run.workflow_id || null,
    html_url: run.html_url || null
  };
}

const runInfoCache = new Map();
const RUN_INFO_TTL_MS = 60 * 60 * 1000;

async function getRunInfo(owner, repo, runId, attempt) {
  const attemptNumber = Number(attempt) > 0 ? Math.floor(Number(attempt)) : null;
  // A rerun keeps the run id but gets a new attempt and a new started_at, so
  // the attempt is part of the cache key instead of trusting stale metadata.
  const key = owner + '/' + repo + '#' + runId + (attemptNumber ? '#' + attemptNumber : '');
  const hit = runInfoCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.run;

  // Persist metadata across service-worker restarts so reopening a run page
  // does not burn an API request just to learn the workflow id again.
  const stored = await storageGet('runInfo');
  const store = stored.runInfo && typeof stored.runInfo === 'object' ? stored.runInfo : {};
  const persisted = store[key];
  if (persisted && Date.now() - (persisted.at || 0) < RUN_INFO_TTL_MS) {
    if (persisted.error) {
      // Remember "no access" for a while so private repos without a token do
      // not cost one request per page view.
      throw new Failure(persisted.error, persisted.message);
    }
    if (persisted.run) {
      runInfoCache.set(key, { at: persisted.at, run: persisted.run });
      return persisted.run;
    }
  }

  let run;
  try {
    const path = attemptNumber
      ? '/repos/' + owner + '/' + repo + '/actions/runs/' + runId + '/attempts/' + attemptNumber
      : '/repos/' + owner + '/' + repo + '/actions/runs/' + runId;
    run = await apiFetch(path);
  } catch (err) {
    if (err instanceof Failure && /not-found|forbidden|bad-token/.test(err.reason)) {
      store[key] = { at: Date.now(), error: err.reason, message: err.message };
      await storageSet({ runInfo: store });
    }
    throw err;
  }
  const slim = slimRun(run);

  runInfoCache.set(key, { at: Date.now(), run: slim });
  const cutoff = Date.now() - 24 * 3600 * 1000;
  const pruned = {};
  let count = 0;
  for (const [entryKey, entry] of Object.entries(store)) {
    if (!entry || (entry.at || 0) < cutoff) continue;
    if (count >= 50) break;
    pruned[entryKey] = entry;
    count += 1;
  }
  pruned[key] = { at: Date.now(), run: slim };
  await storageSet({ runInfo: pruned });

  return slim;
}

async function fetchCandidateRuns(owner, repo, run) {
  const base = '/repos/' + owner + '/' + repo + '/actions/workflows/' + run.workflow_id + '/runs';
  const query = (branch) =>
    base +
    '?per_page=30&status=success' +
    (branch ? '&branch=' + encodeURIComponent(branch) : '');

  let runs = [];
  if (run.head_branch) {
    const payload = await apiFetch(query(run.head_branch));
    runs = payload.workflow_runs || [];
  }
  if (runs.length < 2) {
    // Branch names can differ between runs (e.g. PR branches are not reused),
    // so fall back to the whole workflow instead of having no history at all.
    const payload = await apiFetch(query(null));
    runs = payload.workflow_runs || [];
  }
  return runs;
}

function pickRuns(runs, currentRunId, depth) {
  const candidates = (runs || []).filter(
    (run) => String(run.id) !== String(currentRunId) && run.conclusion === 'success'
  );
  return candidates.slice(0, depth);
}

function addSample(bucket, name, seconds) {
  if (!name) return;
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0 || value > 24 * 3600) return;
  if (!bucket[name]) bucket[name] = [];
  if (bucket[name].length < 10) bucket[name].push(Math.round(value));
}

async function refreshHistory(message) {
  const { owner, repo, runId, force } = message || {};
  if (!owner || !repo || !runId) throw new Failure('bad-request', 'Missing repository or run id.');

  const settings = await getSettings();
  if (!settings.enabled) return { ok: false, reason: 'disabled', error: 'The extension is disabled.' };

  const run = await getRunInfo(owner, repo, runId, message && message.attempt);
  // The trailing version makes cached histories without per-run schedules
  // expire immediately, so parallelism is learnt from the next refresh on.
  const cacheKey = [owner, repo, run.workflow_id, run.head_branch || '', run.event || '', settings.depth, 'schedules-v1'].join('|');
  const cache = await loadCache();
  const cached = cache[cacheKey];

  if (!force && cached) {
    const freshUntil = cached.expiresAt || (cached.fetchedAt || 0) + settings.cacheHours * 3600 * 1000;
    if (Date.now() < freshUntil) return { ok: true, cached: true, run, history: cached };
  }

  await guardRate();

  const runs = await fetchCandidateRuns(owner, repo, run);
  const selected = pickRuns(runs, runId, settings.depth);

  const jobs = {};
  const totals = [];
  const schedules = [];
  let warning = null;

  for (const past of selected) {
    try {
      const payload = await apiFetch(
        '/repos/' + owner + '/' + repo + '/actions/runs/' + past.id + '/jobs?per_page=100&filter=all'
      );
      // run_started_at follows the current attempt, while created_at stays at
      // the original run: a rerun would otherwise look hours old. Schedule
      // offsets are relative to the same instant as the run total.
      const startedAt = past.run_started_at || past.created_at;
      const runStartMs = startedAt ? Date.parse(startedAt) : NaN;

      const perRun = {};
      const scheduleJobs = {};
      for (const job of payload.jobs || []) {
        if (job.status !== 'completed' || job.conclusion !== 'success') continue;
        if (!job.started_at || !job.completed_at) continue;
        const seconds = (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
        if (!Number.isFinite(seconds) || seconds <= 0) continue;
        perRun[job.name] = (perRun[job.name] || 0) + seconds;

        // Keep when each job ran, not just how long: the estimator infers
        // which jobs ran in parallel from these overlaps. Repeated names
        // (reusable workflows) keep their overall span.
        if (Number.isFinite(runStartMs)) {
          const start = Math.round((Date.parse(job.started_at) - runStartMs) / 1000);
          const finish = Math.round((Date.parse(job.completed_at) - runStartMs) / 1000);
          if (Number.isFinite(start) && Number.isFinite(finish) && finish > start) {
            const existing = scheduleJobs[job.name];
            const spanStart = existing ? Math.min(existing.start, start) : start;
            const spanFinish = existing ? Math.max(existing.finish, finish) : finish;
            scheduleJobs[job.name] = {
              start: spanStart,
              finish: spanFinish,
              duration: spanFinish - spanStart
            };
          }
        }
      }
      for (const [name, seconds] of Object.entries(perRun)) addSample(jobs, name, seconds);
      if (Object.keys(scheduleJobs).length) schedules.push({ jobs: scheduleJobs });

      if (startedAt && past.updated_at) {
        const total = (Date.parse(past.updated_at) - Date.parse(startedAt)) / 1000;
        if (Number.isFinite(total) && total > 0) totals.push(Math.round(total));
      }
    } catch (err) {
      // Keep whatever was collected so far, but surface the problem.
      warning = err && err.message ? err.message : String(err);
      break;
    }
  }

  const history = {
    fetchedAt: Date.now(),
    source: settings.token ? 'api-token' : 'api-anonymous',
    runCount: selected.length,
    jobCount: Object.keys(jobs).length,
    jobs,
    totals,
    schedules,
    warning
  };

  // Cache partial/empty results too (briefly when something went wrong), so a
  // workflow without successful runs or a rate-limited hour does not trigger a
  // fresh burst of requests on every page view.
  if (warning) history.expiresAt = Date.now() + 15 * 60 * 1000;
  cache[cacheKey] = history;
  await storageSet({ historyCache: cache });

  return { ok: true, cached: false, run, history };
}

async function probeToken(candidate) {
  const stored = await getSettings();
  const token = (candidate != null ? String(candidate) : stored.token).trim();

  if (!token) {
    const rate = await apiFetch('/rate_limit');
    return {
      ok: true,
      token: false,
      login: null,
      scopes: null,
      rate: rate.rate || (rate.resources && rate.resources.core) || null
    };
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + token,
    'X-GitHub-Api-Version': '2022-11-28'
  };

  let response;
  try {
    response = await fetch(API_ROOT + '/rate_limit', { headers, cache: 'no-store' });
  } catch (err) {
    throw new Failure('network', 'Could not reach api.github.com.');
  }

  captureRate(response);

  if (response.status === 401) {
    throw new Failure(
      'bad-token',
      'GitHub rejected this token (401). Make sure it was copied completely and has not expired.'
    );
  }
  if (!response.ok) {
    throw new Failure('http-' + response.status, 'GitHub API returned ' + response.status + '.');
  }

  const body = await response.json();
  const result = {
    ok: true,
    token: true,
    login: null,
    scopes: response.headers.get('x-oauth-scopes') || null,
    rate: body.rate || (body.resources && body.resources.core) || null
  };

  try {
    const user = await fetch(API_ROOT + '/user', { headers, cache: 'no-store' });
    if (user.ok) result.login = (await user.json()).login || null;
  } catch (err) {
    /* /rate_limit already proved the token works */
  }

  return result;
}

async function testToken(message) {
  return probeToken(message && message.token);
}

async function clearCache() {
  await storageSet({ historyCache: {}, rate: null });
  runInfoCache.clear();
  rateState = null;
  return { ok: true };
}

async function handle(message) {
  switch (message && message.type) {
    case 'get-history':
      return refreshHistory(message);
    case 'get-run-info': {
      const run = await getRunInfo(message.owner, message.repo, message.runId);
      return { ok: true, run };
    }
    case 'test-token':
      return testToken(message);
    case 'clear-cache':
      return clearCache();
    default:
      return { ok: false, reason: 'unknown-message', error: 'Unknown request: ' + (message && message.type) };
  }
}

ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handle(message)
    .then((result) => sendResponse(result))
    .catch((err) =>
      sendResponse({
        ok: false,
        reason: (err && err.reason) || 'error',
        error: (err && err.message) || String(err)
      })
    );
  return true;
});

// A different token (or adding one) can change what is visible: drop the
// negative caches so the next page view retries instead of failing silently.
if (ext.storage && ext.storage.onChanged) {
  ext.storage.onChanged.addListener((changes, area) => {
    if ((area && area !== 'local') || !changes || !changes.settings) return;
    const before = (changes.settings.oldValue || {}).token || '';
    const after = (changes.settings.newValue || {}).token || '';
    if (before === after) return;
    runInfoCache.clear();
    rateState = null;
    storageSet({ runInfo: {}, historyCache: {} });
  });
}

// Onboarding: land on the setup page the first time the extension is
// installed, and make the toolbar button open it later.
if (ext.runtime.onInstalled) {
  ext.runtime.onInstalled.addListener((details) => {
    if (details && details.reason === 'install' && ext.runtime.openOptionsPage) {
      ext.runtime.openOptionsPage();
    }
  });
}

if (ext.action && ext.action.onClicked) {
  ext.action.onClicked.addListener(() => {
    if (ext.runtime.openOptionsPage) ext.runtime.openOptionsPage();
  });
}
