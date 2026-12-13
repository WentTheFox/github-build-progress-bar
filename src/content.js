/*
 * Content script: lives on GitHub Actions run pages.
 *
 * It asks GitHub's own UI endpoints (same origin, so the browser session is
 * used and private repositories just work) for the live job list, asks the
 * background worker for how long those jobs took in previous runs, and paints
 * an estimated progress bar above the job graph.
 */
(function () {
  'use strict';

  const parse = globalThis.GHPBParse;
  const estimator = globalThis.GHPBEstimate;
  if (!parse || !estimator) return;

  const ext = globalThis.chrome || globalThis.browser;
  const HOST_ID = 'ghpb-root';
  const RUN_RE = /^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)(?:\/|$)/;
  const HISTORY_TTL_MS = 30 * 60 * 1000;
  const PAGE_FALLBACK_TTL_MS = 30 * 60 * 1000;

  const state = {
    owner: '',
    repo: '',
    runId: '',
    attempt: 1,
    runCreatedAt: null,
    runUpdatedAt: null,
    workflowHref: null,
    jobGroupsUrl: null,
    pageParsed: false,
    jobs: [],
    graphCards: [],
    history: null,
    historyAt: 0,
    historyRetryAt: 0,
    historyNote: '',
    historyWarning: '',
    seen: new Map(),
    estimate: null,
    estimateAt: null,
    settings: { enabled: true, pollSeconds: 15 },
    timer: null,
    localTimer: null,
    busy: false,
    url: '',
    ui: null,
    hiddenForRun: null,
    lastError: ''
  };

  const CSS = `
:host { all: initial; }
*, *::before, *::after { box-sizing: border-box; }
.wrap {
  max-width: 1280px;
  margin: 0 auto;
  padding: 16px 32px 16px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
  font-size: 12px;
  line-height: 1.5;
}
@media (max-width: 767px) { .wrap { padding: 12px 16px 16px; } }
/* Inserted next to the workflow graph inside the run page's own column:
   match that column instead of re-centering with page padding. */
:host([data-inline]) .wrap {
  max-width: none;
  padding: 0 0 16px;
}
@media (max-width: 767px) {
  :host([data-inline]) .wrap { padding: 0 0 12px; }
}
/* Placed in the run page's sticky sidebar, under "Run details". */
:host([data-sidebar]) {
  display: block;
  /* Line up with the sidebar links rather than the partial's outer box. */
  margin: 0 8px 16px;
  background: var(--bgColor-default, #ffffff);
}
:host([data-sidebar]) .wrap {
  max-width: none;
  padding: 0;
}
/* The sidebar is ~300px wide: title and percentage share the first line and
   the ETA, job count and Details button share the second, so the collapsed
   panel stays two lines tall with room for all three meta items. The sidebar
   pane is sticky and scrolls by itself, so the panel must not add a second
   scrollbar. */
:host([data-sidebar]) .panel { position: relative; padding: 8px 10px 10px; }
:host([data-sidebar]) .head {
  flex-wrap: wrap;
  row-gap: 3px;
  column-gap: 8px;
  padding-right: 20px;
}
:host([data-sidebar]) .title { flex: 0 1 auto; }
:host([data-sidebar]) .spacer { display: none; }
:host([data-sidebar]) .meta {
  flex-basis: 100%;
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 8px;
  white-space: normal;
}
:host([data-sidebar]) .pct:empty,
:host([data-sidebar]) .eta:empty,
:host([data-sidebar]) .chip:empty { display: none; }
:host([data-sidebar]) .track { margin-top: 7px; }
:host([data-sidebar]) .close {
  position: absolute;
  top: 6px;
  right: 6px;
}
.panel {
  --ghpb-color: var(--bgColor-neutral-emphasis, #818b98);
  border: 1px solid var(--borderColor-default, #d1d9e0);
  border-radius: 8px;
  background: var(--bgColor-default, #ffffff);
  color: var(--fgColor-default, #1f2328);
  padding: 10px 12px 12px;
  box-shadow: 0 1px 0 rgba(31, 35, 40, 0.04);
}
.panel[data-state="running"] { --ghpb-color: var(--bgColor-accent-emphasis, #0969da); }
.panel[data-state="queued"] { --ghpb-color: var(--bgColor-neutral-emphasis, #818b98); }
.panel[data-state="success"] { --ghpb-color: var(--bgColor-success-emphasis, #1a7f37); }
.panel[data-state="failure"] { --ghpb-color: var(--bgColor-danger-emphasis, #cf222e); }
.panel[data-state="cancelled"] { --ghpb-color: var(--bgColor-neutral-emphasis, #818b98); }
.head { display: flex; align-items: center; gap: 8px; }
.title { font-weight: 600; }
.pct { font-weight: 600; font-variant-numeric: tabular-nums; min-width: 3.2em; }
.spacer { flex: 1 1 auto; }
.meta {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--fgColor-muted, #59636e);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.chip {
  border: 1px solid var(--borderColor-muted, #d1d9e0);
  border-radius: 999px;
  padding: 0 7px;
  font-size: 11px;
  line-height: 16px;
}
button {
  font: inherit;
  color: var(--fgColor-muted, #59636e);
  background: none;
  border: 0;
  padding: 2px 6px;
  border-radius: 6px;
  cursor: pointer;
  line-height: 16px;
}
button:hover { background: var(--bgColor-neutral-muted, rgba(129, 139, 152, 0.12)); color: var(--fgColor-default, #1f2328); }
button:focus-visible { outline: 2px solid var(--fgColor-accent, #0969da); outline-offset: 1px; }
.track {
  position: relative;
  height: 8px;
  margin-top: 9px;
  border-radius: 999px;
  background: var(--bgColor-neutral-muted, rgba(129, 139, 152, 0.15));
  overflow: hidden;
}
.fill {
  position: relative;
  height: 100%;
  width: 0;
  border-radius: 999px;
  background: var(--ghpb-color);
  transition: width 0.6s ease, background-color 0.3s ease;
}
.panel[data-state="running"] .fill::after {
  content: "";
  position: absolute;
  inset: 0;
  background-image: linear-gradient(115deg, rgba(255,255,255,0) 25%, rgba(255,255,255,0.45) 50%, rgba(255,255,255,0) 75%);
  background-size: 220% 100%;
  animation: ghpb-shimmer 1.9s linear infinite;
}
.fill.indeterminate {
  width: 34% !important;
  animation: ghpb-slide 1.5s ease-in-out infinite;
}
@keyframes ghpb-shimmer { from { background-position: 160% 0; } to { background-position: -60% 0; } }
@keyframes ghpb-slide { 0% { margin-left: -34%; } 100% { margin-left: 100%; } }
@media (prefers-reduced-motion: reduce) {
  .panel[data-state="running"] .fill::after,
  .fill.indeterminate { animation: none; }
  .fill { transition: none; }
}
.details {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--borderColor-muted, #d1d9e0);
}
.details[hidden] { display: none; }
.facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 6px 16px; }
.fact span { display: block; color: var(--fgColor-muted, #59636e); font-size: 11px; }
.fact strong { font-weight: 600; font-variant-numeric: tabular-nums; }
.joblist { list-style: none; margin: 10px 0 0; padding: 0; max-height: 240px; overflow: auto; }
.joblist li { display: flex; align-items: center; gap: 8px; padding: 2px 0; }
.joblist .bar { flex: 0 0 64px; height: 4px; border-radius: 999px; background: var(--bgColor-neutral-muted, rgba(129,139,152,0.15)); overflow: hidden; }
.joblist .bar i { display: block; height: 100%; background: var(--ghpb-color); border-radius: 999px; }
.joblist .name { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.joblist .status { color: var(--fgColor-muted, #59636e); font-size: 11px; }
.note { margin-top: 8px; color: var(--fgColor-muted, #59636e); font-size: 11px; }
.warn { margin-top: 6px; color: var(--fgColor-attention, #9a6700); font-size: 11px; }
`;

  /* ------------------------------------------------------------- helpers ---- */

  function send(message) {
    return new Promise((resolve) => {
      const runtime = ext && ext.runtime;
      if (!runtime || !runtime.sendMessage) {
        resolve({ ok: false, reason: 'no-runtime', error: 'Extension runtime unavailable.' });
        return;
      }
      try {
        runtime.sendMessage(message, (response) => {
          const err = runtime.lastError;
          if (err) resolve({ ok: false, reason: 'messaging', error: err.message });
          else resolve(response || { ok: false, reason: 'empty-response' });
        });
      } catch (err) {
        resolve({ ok: false, reason: 'messaging', error: String(err) });
      }
    });
  }

  function loadSettings() {
    return new Promise((resolve) => {
      try {
        ext.storage.local.get('settings', (value) => {
          const stored = (value && value.settings) || {};
          resolve({
            enabled: stored.enabled !== false,
            pollSeconds: Math.min(120, Math.max(5, Number(stored.pollSeconds) || 15))
          });
        });
      } catch (err) {
        resolve({ enabled: true, pollSeconds: 15 });
      }
    });
  }

  function sessionKey(suffix) {
    return 'ghpb:' + state.owner + '/' + state.repo + '#' + state.runId + ':' + suffix;
  }

  function readSession(key) {
    try {
      return sessionStorage.getItem(key);
    } catch (err) {
      return null;
    }
  }

  function writeSession(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch (err) {
      /* storage might be unavailable */
    }
  }

  function parseRunUrl() {
    const match = RUN_RE.exec(location.pathname);
    if (!match) return null;
    const rest = location.pathname.slice(match[0].length);
    if (rest && !/^job\/\d+\/?$/.test(rest)) return null;
    return { owner: decodeURIComponent(match[1]), repo: decodeURIComponent(match[2]), runId: match[3] };
  }

  function setStatusText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  /* ------------------------------------------------------------------ ui ---- */

  function anchorForUi() {
    return (
      document.querySelector('div[role="region"][aria-label="Workflow run graph"]') ||
      document.querySelector('main') ||
      document.body
    );
  }

  /**
   * The run page's right-hand sidebar: a sticky PageLayout pane whose last
   * section is "Run details". There is usually free space below it, and the
   * pane is already sticky, so the bar goes there without extra positioning.
   */
  function sidebarAnchor() {
    const partial = document.querySelector('react-partial[partial-name="actions-run-jobs-list"]');
    if (!partial || !partial.parentNode) return null;
    return partial;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function buildUi() {
    const host = document.createElement('div');
    host.id = HOST_ID;
    const root = host.attachShadow({ mode: 'open' });

    const wrap = el('div', 'wrap');
    const panel = el('section', 'panel');
    panel.setAttribute('data-state', 'queued');
    panel.setAttribute('aria-label', 'Estimated build progress');

    const head = el('div', 'head');
    const title = el('span', 'title', 'Build progress');
    const pct = el('span', 'pct', '–');
    pct.title = 'Estimated from previous runs of this workflow';
    const spacer = el('span', 'spacer');

    const meta = el('span', 'meta');
    const eta = el('span', 'eta');
    const jobsChip = el('span', 'chip jobs');
    const toggle = el('button', 'toggle', 'Details');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    const close = el('button', 'close', '×');
    close.type = 'button';
    close.title = 'Hide for this run';
    close.setAttribute('aria-label', 'Hide progress bar for this run');

    meta.append(eta, jobsChip, toggle, close);
    head.append(title, pct, spacer, meta);

    const track = el('div', 'track');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', '0');
    const fill = el('div', 'fill');
    track.appendChild(fill);

    const details = el('div', 'details');
    details.hidden = true;
    const facts = el('div', 'facts');
    const joblist = el('ul', 'joblist');
    const note = el('div', 'note');
    const warn = el('div', 'warn');
    details.append(facts, joblist, note, warn);

    panel.append(head, track, details);
    wrap.appendChild(panel);

    const style = document.createElement('style');
    style.textContent = CSS;

    root.append(style, wrap);

    const refs = {
      host,
      panel,
      pct,
      eta,
      jobs: jobsChip,
      track,
      fill,
      details,
      facts,
      elapsedFact: null,
      leftFact: null,
      joblist,
      note,
      warn,
      toggle,
      close
    };

    refs.toggle.addEventListener('click', () => {
      const open = refs.details.hasAttribute('hidden');
      if (open) refs.details.removeAttribute('hidden');
      else refs.details.setAttribute('hidden', '');
      refs.toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      refs.toggle.textContent = open ? 'Hide details' : 'Details';
      if (open) renderDetails();
    });

    refs.close.addEventListener('click', () => {
      state.hiddenForRun = state.runId;
      writeSession(sessionKey('hidden'), '1');
      teardownUi();
    });

    state.ui = refs;
    return refs;
  }

  function ensureUi() {
    // The script is injected on every github.com page so that Turbo
    // (client-side) navigations into a run page are seen; only paint on an
    // actual run page. This gate is what keeps the mutation-driven
    // re-checks in watchNavigation from inserting the bar elsewhere.
    if (!parseRunUrl() || !state.settings.enabled) {
      teardownUi();
      return null;
    }
    if (state.hiddenForRun === state.runId) return null;
    if (state.ui && document.contains(state.ui.host)) return state.ui;
    state.ui = null;
    const refs = buildUi();

    const sidebar = sidebarAnchor();
    if (sidebar) {
      refs.host.setAttribute('data-sidebar', '');
      sidebar.parentNode.insertBefore(refs.host, sidebar.nextSibling);
      return refs;
    }

    const anchor = anchorForUi();
    if (anchor === document.body) {
      anchor.appendChild(refs.host);
    } else if (anchor.getAttribute('aria-label') === 'Workflow run graph' && anchor.parentNode) {
      refs.host.setAttribute('data-inline', '');
      anchor.parentNode.insertBefore(refs.host, anchor);
    } else {
      anchor.insertBefore(refs.host, anchor.firstChild);
    }
    return refs;
  }

  function teardownUi() {
    if (state.ui && state.ui.host && state.ui.host.parentNode) {
      state.ui.host.parentNode.removeChild(state.ui.host);
    }
    state.ui = null;
  }

  function overallConclusion() {
    const jobs = state.jobs;
    if (!jobs.length) return null;
    if (jobs.some((job) => job.conclusion === 'failure')) return 'failure';
    if (jobs.some((job) => job.conclusion === 'cancelled')) return 'cancelled';
    if (jobs.every((job) => job.status === 'completed')) return 'success';
    return null;
  }

  function render() {
    const refs = ensureUi();
    if (!refs) return;

    const result = state.estimate;
    if (!result) {
      setStatusText(refs.pct, '–');
      setStatusText(refs.eta, '');
      setStatusText(refs.jobs, '');
      refs.panel.setAttribute('data-state', 'queued');
      refs.fill.style.width = '0%';
      return;
    }

    const completed = result.state === 'completed';
    const conclusion = overallConclusion();
    let uiState = 'queued';
    if (completed) {
      uiState = conclusion === 'failure' ? 'failure' : conclusion === 'cancelled' ? 'cancelled' : 'success';
    } else if (result.state === 'running') {
      uiState = 'running';
    }
    refs.panel.setAttribute('data-state', uiState);

    // Floor, so a running run capped just below 100 shows 99 rather than 100.
    const pct = Math.floor(result.percent * 100);
    const waiting = !completed && result.state === 'queued';
    const indeterminate = result.indeterminate || waiting;

    if (indeterminate) {
      setStatusText(refs.pct, '');
      setStatusText(refs.eta, waiting ? 'Waiting for a runner' : 'Waiting for jobs');
      refs.fill.classList.add('indeterminate');
      refs.fill.style.width = '';
      refs.track.setAttribute('aria-valuenow', '0');
      refs.track.setAttribute('aria-valuetext', 'Estimating');
    } else {
      refs.fill.classList.remove('indeterminate');
      refs.fill.style.width = pct + '%';
      refs.track.setAttribute('aria-valuenow', String(pct));
      setStatusText(refs.pct, pct + '%');
      if (completed) {
        const how = conclusion || 'success';
        const duration = result.elapsedSeconds != null ? ' in ' + estimator.formatDuration(result.elapsedSeconds) : '';
        setStatusText(refs.pct, how === 'success' ? 'Completed' : how === 'failure' ? 'Failed' : 'Cancelled');
        setStatusText(refs.eta, duration.trim());
        refs.track.setAttribute('aria-valuetext', 'Run ' + how);
      } else {
        setStatusText(refs.eta, result.remainingSeconds != null ? '~' + estimator.formatDuration(result.remainingSeconds) + ' left' : '');
        refs.track.setAttribute('aria-valuetext', pct + '% estimated');
      }
    }

    if (!completed && result.counts.total) {
      setStatusText(refs.jobs, result.counts.completed + '/' + result.counts.total + ' jobs');
    } else if (completed && result.counts.total) {
      setStatusText(refs.jobs, result.counts.total + ' jobs');
    } else {
      setStatusText(refs.jobs, '');
    }

    if (!refs.details.hasAttribute('hidden')) renderDetails();
  }

  function fact(label, value) {
    const div = document.createElement('div');
    div.className = 'fact';
    const span = document.createElement('span');
    span.textContent = label;
    const strong = document.createElement('strong');
    strong.textContent = value;
    div.appendChild(span);
    div.appendChild(strong);
    return div;
  }

  function renderDetails() {
    const refs = state.ui;
    const result = state.estimate;
    if (!refs || !result) return;

    refs.facts.textContent = '';
    refs.elapsedFact = null;
    refs.leftFact = null;
    if (result.expectedTotalSeconds != null) {
      refs.facts.appendChild(fact('Expected total', '~' + estimator.formatDuration(result.expectedTotalSeconds)));
    }
    if (result.elapsedSeconds != null) {
      const elapsedFact = fact('Elapsed', estimator.formatDuration(result.elapsedSeconds));
      refs.elapsedFact = elapsedFact.querySelector('strong');
      refs.facts.appendChild(elapsedFact);
    }
    if (result.state !== 'completed' && result.remainingSeconds != null) {
      const leftFact = fact('Estimated left', '~' + estimator.formatDuration(result.remainingSeconds));
      refs.leftFact = leftFact.querySelector('strong');
      refs.facts.appendChild(leftFact);
    }
    refs.facts.appendChild(fact('Jobs', result.counts.completed + ' done · ' + result.counts.running + ' running · ' + result.counts.queued + ' queued'));
    if (result.hasHistory) {
      refs.facts.appendChild(fact('History match', Math.round(result.confidence * 100) + '%'));
    }

    refs.joblist.textContent = '';
    const jobs = result.jobs.slice().sort((a, b) => {
      const order = { in_progress: 0, queued: 1, completed: 2 };
      return (order[a.status] - order[b.status]) || (b.weight - a.weight);
    });
    for (const job of jobs.slice(0, 30)) {
      const li = document.createElement('li');

      const bar = document.createElement('span');
      bar.className = 'bar';
      const inner = document.createElement('i');
      inner.style.width = Math.round(job.progress * 100) + '%';
      bar.appendChild(inner);

      const name = document.createElement('span');
      name.className = 'name';
      name.textContent = job.name;
      name.title = job.name;

      const status = document.createElement('span');
      status.className = 'status';
      status.textContent =
        job.status === 'completed'
          ? job.conclusion === 'skipped'
            ? 'skipped'
            : 'done'
          : job.status === 'in_progress'
            ? Math.round(job.progress * 100) + '%'
            : estimator.formatDuration(job.expectedSeconds);

      li.appendChild(bar);
      li.appendChild(name);
      li.appendChild(status);
      refs.joblist.appendChild(li);
    }

    setStatusText(refs.note, state.historyNote);
    setStatusText(refs.warn, state.historyWarning);
  }

  /**
   * Local 1s countdown between polls. The estimate is reconciled against
   * GitHub every `pollSeconds`; in between, the ETA simply ticks down from
   * the last reconciled value (and the bar advances with it, derived the
   * same way the estimator derives the percentage). Only the header texts
   * and fill are touched, plus the elapsed/left facts if details are open;
   * the per-job list is refreshed on the next poll. Hitting zero just
   * waits at 0s for the next reconciliation.
   */
  function tickLocalCountdown() {
    if (document.hidden) return;
    const refs = state.ui;
    const result = state.estimate;
    if (!refs || !result || !document.contains(refs.host)) return;

    const elapsedSec = state.estimateAt ? Math.max(0, (Date.now() - state.estimateAt) / 1000) : 0;

    if (result.state !== 'completed' && result.elapsedSeconds != null && refs.elapsedFact) {
      setStatusText(refs.elapsedFact, estimator.formatDuration(result.elapsedSeconds + elapsedSec));
    }

    if (result.state !== 'running' || result.indeterminate || result.remainingSeconds == null) return;

    const localRemaining = Math.max(0, result.remainingSeconds - elapsedSec);
    const cap = (estimator.DEFAULTS && estimator.DEFAULTS.overallCap) || 0.995;
    const localPercent = result.expectedTotalSeconds > 0
      ? Math.min(cap, Math.max(0, 1 - localRemaining / result.expectedTotalSeconds))
      : result.percent;
    const pct = Math.floor(localPercent * 100);

    setStatusText(refs.eta, '~' + estimator.formatDuration(localRemaining) + ' left');
    setStatusText(refs.pct, pct + '%');
    refs.fill.style.width = pct + '%';
    refs.track.setAttribute('aria-valuenow', String(pct));
    refs.track.setAttribute('aria-valuetext', pct + '% estimated');
    if (refs.leftFact) {
      setStatusText(refs.leftFact, '~' + estimator.formatDuration(localRemaining));
    }
  }

  /* --------------------------------------------------------------- data ---- */

  async function ensurePageData() {
    if (state.pageParsed) return;
    const html = document.documentElement.outerHTML;
    const info = parse.parseRunPage(html);
    state.pageParsed = true;
    if (info.created_at) state.runCreatedAt = Date.parse(info.created_at) || state.runCreatedAt;
    if (info.attempt) state.attempt = info.attempt;
    if (info.job_groups_url) state.jobGroupsUrl = info.job_groups_url;
    if (info.workflow_href) state.workflowHref = info.workflow_href;
  }

  async function fetchJobGroups() {
    let url = state.jobGroupsUrl ||
      '/' + state.owner + '/' + state.repo + '/actions/runs/' + state.runId + '/job_groups_batch?attempt=' + state.attempt;
    url += (url.indexOf('?') === -1 ? '?' : '&') + 'size=100';

    const response = await fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' }
    });
    if (!response.ok) throw new Error('job list: HTTP ' + response.status);
    const jobs = parse.parseJobGroups(await response.json());
    if (!jobs.length) throw new Error('job list: empty');
    return jobs;
  }

  async function fetchGraph() {
    const response = await fetch(
      '/' + state.owner + '/' + state.repo + '/actions/runs/' + state.runId + '/graph_partial',
      { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Requested-With': 'XMLHttpRequest' } }
    );
    if (!response.ok) return [];
    return parse.parseGraphJobCards(await response.text());
  }

  function historyNoteFor(response) {
    const history = response.history || {};
    const samples = history.jobCount || 0;
    const runs = history.runCount || 0;
    if (response.cached) return 'Cached estimate (refreshes every few hours).';
    if (history.source === 'api-token') return 'Runtime samples from ' + runs + ' previous runs (' + samples + ' jobs, token).';
    if (history.source === 'api-anonymous') {
      return 'Runtime samples from ' + runs + ' previous runs (' + samples + ' jobs, public API).';
    }
    if (history.source === 'page') return 'GitHub API unavailable; using run totals from the workflow page.';
    return '';
  }

  async function ensureHistory() {
    if (state.history && Date.now() - state.historyAt < HISTORY_TTL_MS) return;
    if (state.historyRetryAt && Date.now() < state.historyRetryAt) return;

    const response = await send({
      type: 'get-history',
      owner: state.owner,
      repo: state.repo,
      runId: state.runId,
      attempt: state.attempt,
      force: false
    });
    if (response && response.ok) {
      state.history = response.history;
      state.historyAt = Date.now();
      state.historyNote = historyNoteFor(response);
      state.historyWarning = (response.history && response.history.warning) || '';
      if (response.run) {
        // run_started_at tracks the current attempt; created_at does not move
        // on a rerun.
        const startedAt = response.run.run_started_at || response.run.created_at;
        if (startedAt) state.runCreatedAt = Date.parse(startedAt) || state.runCreatedAt;
        if (response.run.updated_at) state.runUpdatedAt = Date.parse(response.run.updated_at) || state.runUpdatedAt;
        if (response.run.run_attempt) state.attempt = response.run.run_attempt;
      }
      return;
    }

    state.historyNote = '';
    state.historyWarning = (response && response.error) || '';
    await fallbackHistory();
    if (!state.history) state.historyRetryAt = Date.now() + 5 * 60 * 1000;
  }

  async function fallbackHistory() {
    const cachedRaw = readSession(sessionKey('fallback'));
    if (cachedRaw) {
      try {
        const cached = JSON.parse(cachedRaw);
        if (Date.now() - cached.at < PAGE_FALLBACK_TTL_MS) {
          state.history = cached.history;
          state.historyAt = cached.at;
          state.historyNote = 'Using run totals from the workflow page.';
          return;
        }
      } catch (err) {
        /* ignore */
      }
    }

    if (!state.workflowHref) return;

    try {
      const response = await fetch(state.workflowHref, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) return;
      const runs = parse.parseWorkflowRuns(await response.text());
      const totals = runs
        .filter((run) => run.conclusion === 'success' && run.total_seconds)
        .map((run) => run.total_seconds)
        .slice(0, 8);

      state.history = {
        fetchedAt: Date.now(),
        source: 'page',
        jobs: (state.history && state.history.jobs) || {},
        schedules: (state.history && state.history.schedules) || [],
        totals
      };
      state.historyAt = Date.now();
      state.historyNote = 'Using run totals from the workflow page.';
      writeSession(sessionKey('fallback'), JSON.stringify({ at: state.historyAt, history: state.history }));
    } catch (err) {
      state.historyNote = 'Could not load runtime history yet.';
    }
  }

  function buildJobInputs() {
    const byName = new Map();
    for (const card of state.graphCards) byName.set(card.name, card);

    const now = Date.now();
    const runElapsed = state.runCreatedAt ? Math.max(0, (now - state.runCreatedAt) / 1000) : null;
    const priorCredit = runElapsed != null ? Math.min(120, runElapsed * 0.4) : 20;

    return state.jobs.map((job) => {
      const card = byName.get(job.name);
      let startedAt = (card && card.started_at) || job.started_at || null;
      let firstSeenAt = state.seen.get(job.key) || null;

      if (!startedAt && job.status === 'in_progress') {
        if (!firstSeenAt) {
          firstSeenAt = now - priorCredit * 1000;
          state.seen.set(job.key, firstSeenAt);
        }
        startedAt = null;
      }
      if (job.status === 'completed' && !state.seen.has(job.key)) state.seen.set(job.key, now);

      const completedAt = (card && card.completed_at) || job.completed_at || null;

      return {
        key: job.key,
        name: job.name,
        status: job.status,
        conclusion: job.conclusion,
        startedAt,
        completedAt,
        firstSeenAt
      };
    });
  }

  async function tick() {
    if (state.busy) return;
    if (!parseRunUrl() || !state.settings.enabled) return;
    if (state.hiddenForRun === state.runId) return;
    state.busy = true;
    try {
      await ensurePageData();

      const [groups, graph] = await Promise.allSettled([fetchJobGroups(), fetchGraph()]);

      if (groups.status === 'fulfilled') {
        state.jobs = groups.value;
        state.lastError = '';
      } else if (graph.status === 'fulfilled' && graph.value.length) {
        state.jobs = graph.value.map((card) => ({
          key: card.slug,
          name: card.name,
          status: card.status,
          conclusion: card.conclusion,
          group: null
        }));
        state.lastError = '';
      } else {
        state.lastError = (groups.reason && groups.reason.message) || 'Could not read the job list.';
      }

      if (graph.status === 'fulfilled') state.graphCards = graph.value;

      if (state.lastError) state.historyWarning = state.historyWarning || state.lastError;

      // Paint with whatever history we have (instant on first load), then
      // repaint once the background has fetched/returned runtime samples.
      recompute();
      await ensureHistory();
      recompute();
    } catch (err) {
      state.lastError = String(err);
    } finally {
      state.busy = false;
    }
  }

  function recompute() {
    const now = Date.now();
    state.estimate = estimator.estimateProgress({
      jobs: buildJobInputs(),
      history: state.history,
      runCreatedAt: state.runCreatedAt,
      runUpdatedAt: state.runUpdatedAt,
      now
    });
    // Anchor for the local 1s countdown: the ETA ticks down from this
    // reconciled estimate until the next poll replaces it.
    state.estimateAt = now;

    render();
  }

  /* -------------------------------------------------------------- lifecycle ---- */

  function startTimer() {
    stopTimer();
    const seconds = Math.max(5, Number(state.settings.pollSeconds) || 15);
    state.timer = setInterval(() => {
      if (document.hidden) return;
      tick();
    }, seconds * 1000);
    // Local countdown: no network, just repaints the reconciled ETA.
    state.localTimer = setInterval(tickLocalCountdown, 1000);
  }

  function stopTimer() {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
    if (state.localTimer) {
      clearInterval(state.localTimer);
      state.localTimer = null;
    }
  }

  function resetForRun(match) {
    state.owner = match.owner;
    state.repo = match.repo;
    state.runId = match.runId;
    state.attempt = 1;
    state.runCreatedAt = null;
    state.runUpdatedAt = null;
    state.workflowHref = null;
    state.jobGroupsUrl = null;
    state.pageParsed = false;
    state.jobs = [];
    state.graphCards = [];
    state.history = null;
    state.historyAt = 0;
    state.historyRetryAt = 0;
    state.historyNote = '';
    state.historyWarning = '';
    state.seen = new Map();
    state.estimate = null;
    state.estimateAt = null;
    state.hiddenForRun = readSession(sessionKey('hidden')) === '1' ? state.runId : null;
    teardownUi();
  }

  async function syncPage() {
    const match = parseRunUrl();
    if (!match || !state.settings.enabled) {
      stopTimer();
      teardownUi();
      state.url = location.href;
      return;
    }

    const changed = state.runId !== match.runId || state.owner !== match.owner || state.repo !== match.repo;
    if (changed) resetForRun(match);
    state.url = location.href;

    ensureUi();
    startTimer();
    await tick();
  }

  function watchNavigation() {
    let pending = null;
    const schedule = () => {
      if (pending) clearTimeout(pending);
      pending = setTimeout(() => {
        pending = null;
        if (location.href !== state.url) syncPage();
        else ensureUi();
      }, 250);
    };

    window.addEventListener('popstate', schedule);
    document.addEventListener('turbo:load', schedule);
    document.addEventListener('pjax:end', schedule);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) tick();
    });

    if (document.documentElement) {
      new MutationObserver(schedule).observe(document.documentElement, {
        childList: true,
        subtree: true
      });
    }

    // GitHub's client-side router does not always leave an event behind.
    setInterval(() => {
      if (location.href !== state.url) schedule();
    }, 1000);
  }

  async function boot() {
    state.settings = await loadSettings();
    watchNavigation();

    try {
      ext.storage.onChanged.addListener((changes) => {
        if (!changes.settings) return;
        state.settings = {
          enabled: changes.settings.newValue ? changes.settings.newValue.enabled !== false : true,
          pollSeconds: Math.min(120, Math.max(5, Number(changes.settings.newValue && changes.settings.newValue.pollSeconds) || 15))
        };
        syncPage();
      });
    } catch (err) {
      /* not fatal */
    }

    await syncPage();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
