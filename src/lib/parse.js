/*
 * Parsers for the data the extension reads from GitHub.
 *
 * Two kinds of input:
 *  - JSON from GitHub's own Actions endpoints (job_groups_batch), which the
 *    web UI itself calls. Same-origin, cookie authenticated, no rate limit.
 *  - HTML fragments/pages, from which the embedded React JSON or a few
 *    well-known attributes are extracted (graph cards, runs list).
 *
 * Everything here is pure (string/object in, object out) so it can be tested
 * with node --test without a browser.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.GHPBParse = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function htmlDecode(value) {
    return String(value || '')
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&');
  }

  /**
   * Parse a human duration as rendered by GitHub: "11s", "1m 4s",
   * "2 hours 3 minutes", "1h 2m 3s", "in 3m". Returns seconds or null.
   */
  function parseDurationText(text) {
    if (text == null) return null;
    const value = String(text).trim();
    if (!value) return null;

    // ISO-8601, e.g. PT1M4S
    const iso = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(value);
    if (iso && /^P/i.test(value)) {
      const [, d, h, m, s] = iso;
      const total = (+d || 0) * 86400 + (+h || 0) * 3600 + (+m || 0) * 60 + (+s || 0);
      return total > 0 ? total : null;
    }

    const re = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\b/gi;
    let match;
    let total = 0;
    let matched = false;
    while ((match = re.exec(value))) {
      const n = parseFloat(match[1]);
      const unit = match[2].toLowerCase();
      matched = true;
      if (unit.startsWith('d')) total += n * 86400;
      else if (unit.startsWith('h')) total += n * 3600;
      else if (unit.startsWith('m')) total += n * 60;
      else total += n;
    }
    return matched ? total : null;
  }

  function normalizeStatus(status) {
    const s = String(status || '').toLowerCase();
    if (s.indexOf('in_progress') !== -1 || s.indexOf('running') !== -1) return 'in_progress';
    if (s.indexOf('completed') !== -1 || s.indexOf('complete') !== -1) return 'completed';
    if (
      s.indexOf('queued') !== -1 ||
      s.indexOf('waiting') !== -1 ||
      s.indexOf('requested') !== -1 ||
      s.indexOf('pending') !== -1 ||
      s.indexOf('assigned') !== -1
    ) {
      return 'queued';
    }
    return s || 'queued';
  }

  function normalizeConclusion(conclusion) {
    const c = String(conclusion || '').toLowerCase();
    if (!c) return null;
    if (c.indexOf('success') !== -1) return 'success';
    if (c.indexOf('fail') !== -1 || c === 'timed_out') return 'failure';
    if (c.indexOf('cancel') !== -1) return 'cancelled';
    if (c.indexOf('skip') !== -1 || c === 'stale') return 'skipped';
    if (c.indexOf('action_required') !== -1) return 'action_required';
    return c;
  }

  /**
   * Job statuses from /actions/runs/:id/job_groups_batch.
   * Handles both flat jobs and nested reusable-workflow groups, whose exact
   * shape has changed before, by walking any object that looks like a job.
   */
  function parseJobGroups(json) {
    const jobs = [];
    const seen = new Set();

    function pushJob(job, groupName) {
      if (!job || typeof job !== 'object') return;
      if (!job.id || !job.status) return;
      const id = String(job.id);
      if (seen.has(id)) return;
      seen.add(id);
      const name = htmlDecode(job.displayName || job.name || groupName || 'job');
      jobs.push({
        id,
        key: id,
        name,
        group: groupName || null,
        slug: job.jobId || null,
        status: normalizeStatus(job.status),
        conclusion: normalizeConclusion(job.conclusion),
        href: job.href || null,
        started_at: job.startedAt || job.started_at || null,
        completed_at: job.completedAt || job.completed_at || null
      });
    }

    function walk(node, groupName, depth) {
      if (!node || typeof node !== 'object' || depth > 8) return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, groupName, depth + 1);
        return;
      }
      if (node.jobs || node.nonNested || node.nested) {
        if (Array.isArray(node.jobs)) {
          for (const job of node.jobs) pushJob(job, groupName || node.name || null);
        }
        walk(node.nonNested, groupName || node.name || null, depth + 1);
        walk(node.nested, groupName || node.name || null, depth + 1);
        if (Array.isArray(node.groups)) walk(node.groups, groupName || node.name || null, depth + 1);
        return;
      }
      if (node.displayName && node.status) {
        pushJob(node, groupName);
        return;
      }
      for (const value of Object.values(node)) {
        if (value && typeof value === 'object') walk(value, groupName, depth + 1);
      }
    }

    walk(json && json.jobGroups, null, 0);
    return jobs;
  }

  /**
   * The `<streaming-graph-job>` cards rendered on the run page and returned by
   * /actions/runs/:id/graph_partial. They carry the job name, status and - for
   * running jobs - the exact start time, which job_groups_batch does not give.
   */
  function parseGraphJobCards(html) {
    const source = String(html || '');
    const cards = [];
    const parts = source.split(/<streaming-graph-job\b/).slice(1);
    for (const part of parts) {
      const block = part.split('</streaming-graph-job>')[0];

      const idMatch = /data-job-id="([^"]*)"/.exec(block);
      if (!idMatch) continue;

      const nameMatch = /data-target="streaming-graph-job\.name"[^>]*>([\s\S]*?)<\/span>/.exec(block);
      const name = htmlDecode(nameMatch ? nameMatch[1].replace(/<[^>]*>/g, '').trim() : '');
      if (!name) continue;

      const concluded = /data-concluded="true"/.test(block);
      const aria = /aria-label="([^"]*)"/.exec(block);
      const ariaLabel = aria ? htmlDecode(aria[1]).toLowerCase() : '';

      let status = 'queued';
      if (concluded) status = 'completed';
      else if (ariaLabel.indexOf('running') !== -1) status = 'in_progress';
      else if (ariaLabel.indexOf('waiting') !== -1 || ariaLabel.indexOf('queued') !== -1) status = 'queued';

      let conclusion = null;
      if (ariaLabel.indexOf('completed successfully') !== -1) conclusion = 'success';
      else if (ariaLabel.indexOf('failed') !== -1) conclusion = 'failure';
      else if (ariaLabel.indexOf('cancelled') !== -1 || ariaLabel.indexOf('canceled') !== -1) conclusion = 'cancelled';
      else if (ariaLabel.indexOf('skipped') !== -1) conclusion = 'skipped';

      const startMatch = /<relative-time[^>]*format="elapsed"[^>]*datetime="([^"]+)"/.exec(block);
      const startedAt = startMatch ? startMatch[1] : null;

      let durationSeconds = null;
      if (concluded) {
        const durationMatch = /class="flex-self-baseline text-small color-fg-muted[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(block);
        if (durationMatch) durationSeconds = parseDurationText(htmlDecode(durationMatch[1]).trim());
      }

      cards.push({
        slug: idMatch[1],
        name,
        status,
        conclusion,
        started_at: startedAt,
        completed_at: startedAt && durationSeconds != null
          ? new Date(Date.parse(startedAt) + durationSeconds * 1000).toISOString()
          : null,
        duration_seconds: durationSeconds
      });
    }
    return cards;
  }

  function extractEmbeddedJson(html) {
    const blocks = [];
    const re = /<script[^>]*type="application\/json"[^>]*data-target="[^"]*embeddedData"[^>]*>([\s\S]*?)<\/script>/g;
    let match;
    while ((match = re.exec(String(html || '')))) {
      try {
        blocks.push(JSON.parse(match[1]));
      } catch (err) {
        /* ignore malformed blocks */
      }
    }
    return blocks;
  }

  function deepFind(node, predicate, depth) {
    const level = depth || 0;
    if (!node || typeof node !== 'object' || level > 10) return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = deepFind(item, predicate, level + 1);
        if (found) return found;
      }
      return null;
    }
    for (const [key, value] of Object.entries(node)) {
      if (predicate(key, value)) return value;
      const found = deepFind(value, predicate, level + 1);
      if (found) return found;
    }
    return null;
  }

  /**
   * Metadata from a run page: when it was triggered, the attempt number, the
   * batch endpoint the UI uses and the workflow file link.
   */
  function parseRunPage(html) {
    const source = String(html || '');
    const result = {
      created_at: null,
      attempt: null,
      job_groups_url: null,
      workflow_href: null
    };

    const created = /Triggered via[\s\S]{0,800}?<relative-time[^>]*\sdatetime="([^"]+)"/i.exec(source);
    if (created) result.created_at = created[1];

    const batch = /"jobGroupsFetchUrl"\s*:\s*"([^"]*job_groups_batch[^"]*)"/.exec(source);
    if (batch) {
      result.job_groups_url = batch[1].replace(/\\u0026/g, '&');
      const attempt = /[?&]attempt=(\d+)/.exec(result.job_groups_url);
      if (attempt) result.attempt = parseInt(attempt[1], 10);
    }

    const workflow = /href="(\/[^"\s]+\/actions\/workflows\/[^"\s?#]+)"/.exec(source);
    if (workflow) result.workflow_href = htmlDecode(workflow[1]);

    return result;
  }

  /**
   * Runs from the workflow page (/owner/repo/actions/workflows/file.yml).
   * The React payload contains every run with its total wall-clock duration.
   */
  function parseWorkflowRuns(html) {
    const blocks = extractEmbeddedJson(html);
    let runs = null;
    for (const block of blocks) {
      const found = deepFind(
        block,
        (key, value) => key === 'workflowRuns' && Array.isArray(value)
      );
      if (found) {
        runs = found;
        break;
      }
    }
    if (!runs) return [];

    return runs
      .map((run) => ({
        id: run.id != null ? String(run.id) : null,
        name: run.workflowName || run.name || null,
        status: normalizeStatus(run.state && run.state.status),
        conclusion: run.state ? normalizeConclusion(run.state.conclusion) : null,
        created_at: (run.createdAt && run.createdAt.timestamp) || null,
        total_seconds: run.timing ? parseDurationText(run.timing.text) : null,
        branch: (run.branch && run.branch.title) || null,
        workflow_file: run.workflowFilePath || null
      }))
      .filter((run) => run.id);
  }

  return {
    htmlDecode,
    parseDurationText,
    normalizeStatus,
    normalizeConclusion,
    parseJobGroups,
    parseGraphJobCards,
    parseRunPage,
    parseWorkflowRuns,
    extractEmbeddedJson
  };
});
