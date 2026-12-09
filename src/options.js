'use strict';

const ext = globalThis.chrome || globalThis.browser;

const DEFAULTS = {
  enabled: true,
  token: '',
  depth: 5,
  cacheHours: 8,
  pollSeconds: 15,
  onboarded: false
};

const FINE_GRAINED_URL = (() => {
  const url = new URL('https://github.com/settings/personal-access-tokens/new');
  url.searchParams.set('name', 'GitHub Actions Build Progress');
  url.searchParams.set('description', 'Read Actions run history for the GitHub Actions Build Progress extension');
  url.searchParams.set('expires_in', '90');
  url.searchParams.set('actions', 'read');
  return url.toString();
})();

const CLASSIC_URL = (() => {
  const url = new URL('https://github.com/settings/tokens/new');
  url.searchParams.set('scopes', 'repo');
  url.searchParams.set('description', 'GitHub Actions Build Progress');
  return url.toString();
})();

const state = {
  settings: Object.assign({}, DEFAULTS),
  rate: null,
  tokenInfo: null
};

const form = document.getElementById('settings');
const fields = {
  enabled: document.getElementById('enabled'),
  token: document.getElementById('token'),
  depth: document.getElementById('depth'),
  pollSeconds: document.getElementById('pollSeconds')
};
const ui = {
  tokenCard: document.getElementById('token-card'),
  tokenStatus: document.getElementById('token-status'),
  saveStatus: document.getElementById('save-status'),
  statusDot: document.getElementById('status-dot'),
  statusTitle: document.getElementById('status-title'),
  statusHint: document.getElementById('status-hint'),
  modePill: document.getElementById('mode-pill'),
  skip: document.getElementById('skip-token'),
  saveToken: document.getElementById('save-token'),
  removeToken: document.getElementById('remove-token')
};

document.getElementById('create-fine').href = FINE_GRAINED_URL;
document.getElementById('create-classic').href = CLASSIC_URL;

/* ------------------------------------------------------------- helpers ---- */

function setStatus(el, text, kind) {
  el.textContent = text || '';
  el.className = 'status' + (kind ? ' ' + kind : '');
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function storageGet(keys) {
  return new Promise((resolve) => {
    ext.storage.local.get(keys, (value) => resolve(value || {}));
  });
}

function storageSet(items) {
  return new Promise((resolve) => {
    ext.storage.local.set(items, () => resolve());
  });
}

function storageRemove(keys) {
  return new Promise((resolve) => {
    if (!ext.storage.local.remove) return resolve();
    ext.storage.local.remove(keys, () => resolve());
  });
}

function send(message) {
  return new Promise((resolve) => {
    try {
      ext.runtime.sendMessage(message, (response) => {
        const err = ext.runtime.lastError;
        resolve(err ? { ok: false, reason: 'messaging', error: err.message } : response || { ok: false });
      });
    } catch (err) {
      resolve({ ok: false, reason: 'messaging', error: String(err) });
    }
  });
}

function relativeTime(ms) {
  const diff = Date.now() - ms;
  if (diff < 60 * 1000) return 'just now';
  const minutes = Math.round(diff / 60000);
  if (minutes < 60) return minutes + ' min ago';
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours + ' h ago';
  return Math.round(hours / 24) + ' days ago';
}

function formatCount(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/* -------------------------------------------------------------- render ---- */

function renderStatus() {
  const hasToken = Boolean(state.settings.token);
  const info = state.tokenInfo || {};

  ui.statusDot.className = 'dot ' + (hasToken ? 'ok' : 'warn');
  ui.statusTitle.textContent = hasToken ? 'Token connected' : 'Ready to use';

  if (hasToken) {
    const parts = [];
    if (info.login) parts.push('Signed in as ' + info.login);
    if (info.kind) parts.push(info.kind + ' token');
    if (info.checkedAt) parts.push('checked ' + relativeTime(info.checkedAt));
    ui.modePill.textContent = state.rate && state.rate.limit
      ? 'Token · ' + formatCount(state.rate.limit) + '/hour'
      : 'Token · 5,000/hour';
    ui.modePill.className = 'pill ok';
    ui.statusHint.textContent = parts.length
      ? parts.join(' · ') + '. Private repositories and per-job runtimes are available.'
      : 'Private repositories and per-job runtimes are available.';
  } else {
    ui.modePill.textContent = state.rate && state.rate.limit
      ? 'Public API · ' + state.rate.limit + '/hour'
      : 'Public API · 60/hour';
    ui.modePill.className = 'pill';
    ui.statusHint.textContent = state.rate && state.rate.remaining != null
      ? state.rate.remaining + ' requests left this hour. Add a token for private repositories and better estimates.'
      : 'Works out of the box on public repositories. A token makes estimates better and adds private repositories.';
  }

  ui.skip.hidden = hasToken || state.settings.onboarded;
  ui.removeToken.hidden = !hasToken;
  fields.token.value = '';
  fields.token.placeholder = hasToken
    ? 'A token is saved — paste a new one to replace it'
    : 'github_pat_… or ghp_…';
}

/* --------------------------------------------------------------- token ---- */

async function saveToken(raw) {
  const token = String(raw || '').trim();
  if (!token) {
    setStatus(ui.tokenStatus, 'Paste a token first.', 'error');
    fields.token.focus();
    return;
  }

  setStatus(ui.tokenStatus, 'Checking with GitHub…');
  ui.saveToken.disabled = true;

  const result = await send({ type: 'test-token', token });
  ui.saveToken.disabled = false;

  if (!result || !result.ok) {
    setStatus(ui.tokenStatus, (result && result.error) || 'Token check failed.', 'error');
    return;
  }

  const tokenInfo = {
    login: result.login || null,
    scopes: result.scopes || null,
    checkedAt: Date.now(),
    kind: token.indexOf('github_pat_') === 0 ? 'fine-grained' : token.indexOf('ghp_') === 0 ? 'classic' : 'personal'
  };

  const settings = Object.assign({}, state.settings, { token, onboarded: true });
  await storageSet({ settings, tokenInfo });

  state.settings = settings;
  state.tokenInfo = tokenInfo;
  if (result.rate && result.rate.limit) {
    state.rate = {
      limit: result.rate.limit,
      remaining: result.rate.remaining,
      resetAt: result.rate.reset ? result.rate.reset * 1000 : null
    };
  }

  renderStatus();
  ui.tokenCard.open = false;
  setStatus(
    ui.tokenStatus,
    'Connected' + (result.login ? ' as ' + result.login : '') + '. Token saved.',
    'ok'
  );
}

/* --------------------------------------------------------------- setup ---- */

async function load() {
  const stored = await storageGet(['settings', 'rate', 'tokenInfo']);
  state.settings = Object.assign({}, DEFAULTS, stored.settings || {});
  state.rate = stored.rate || null;
  state.tokenInfo = stored.tokenInfo || null;

  fields.enabled.checked = state.settings.enabled !== false;
  fields.depth.value = state.settings.depth || DEFAULTS.depth;
  fields.pollSeconds.value = state.settings.pollSeconds || DEFAULTS.pollSeconds;

  renderStatus();
  ui.tokenCard.open = !state.settings.token && !state.settings.onboarded;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const settings = Object.assign({}, state.settings, {
    enabled: fields.enabled.checked,
    depth: clamp(Math.round(Number(fields.depth.value) || DEFAULTS.depth), 1, 10),
    pollSeconds: clamp(Math.round(Number(fields.pollSeconds.value) || DEFAULTS.pollSeconds), 5, 120)
  });
  fields.depth.value = settings.depth;
  fields.pollSeconds.value = settings.pollSeconds;
  await storageSet({ settings });
  state.settings = settings;
  setStatus(ui.saveStatus, 'Saved.', 'ok');
  setTimeout(() => setStatus(ui.saveStatus, ''), 2500);
});

ui.saveToken.addEventListener('click', () => saveToken(fields.token.value));

fields.token.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    saveToken(fields.token.value);
  }
});

// Pasting a fresh token from the GitHub tab is the common path: validate and
// save it without making the user find the button.
fields.token.addEventListener('paste', () => {
  setTimeout(() => {
    if (fields.token.value.trim()) saveToken(fields.token.value);
  }, 60);
});

ui.removeToken.addEventListener('click', async () => {
  if (!window.confirm('Remove the saved token? The extension will fall back to public API access.')) return;
  const settings = Object.assign({}, state.settings, { token: '' });
  await storageSet({ settings });
  await storageRemove('tokenInfo');
  state.settings = settings;
  state.tokenInfo = null;
  renderStatus();
  ui.tokenCard.open = true;
  setStatus(ui.tokenStatus, 'Token removed.', 'ok');
});

ui.skip.addEventListener('click', async () => {
  const settings = Object.assign({}, state.settings, { onboarded: true });
  await storageSet({ settings });
  state.settings = settings;
  renderStatus();
  ui.tokenCard.open = false;
});

document.getElementById('clear-cache').addEventListener('click', async () => {
  setStatus(ui.saveStatus, 'Clearing…');
  const result = await send({ type: 'clear-cache' });
  setStatus(
    ui.saveStatus,
    result && result.ok ? 'Cached history cleared.' : (result && result.error) || 'Could not clear cache.',
    result && result.ok ? 'ok' : 'error'
  );
});

load().catch((err) => setStatus(ui.saveStatus, String(err), 'error'));
