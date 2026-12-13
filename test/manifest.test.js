'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function readManifest(browser) {
  const file = path.join(__dirname, '..', 'src', `manifest.${browser}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

for (const browser of ['chrome', 'firefox']) {
  test(`${browser} manifest injects on all of github.com so SPA navigations are seen`, () => {
    const manifest = readManifest(browser);
    assert.equal(manifest.manifest_version, 3);
    const scripts = manifest.content_scripts || [];
    assert.equal(scripts.length, 1);
    // GitHub navigates client-side (Turbo): landing on a non-run page and
    // clicking through to a run page does not reload the document, so a
    // run-page-only match pattern would never inject the content script.
    // content.js gates itself to run pages via parseRunUrl().
    assert.deepEqual(scripts[0].matches, ['https://github.com/*']);
    assert.deepEqual(scripts[0].js, ['lib/parse.js', 'lib/estimate.js', 'content.js']);
  });
}
