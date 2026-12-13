# GitHub Actions Build Progress

A Chrome + Firefox extension that puts a Bamboo-style progress bar on GitHub Actions run pages. It learns how long each job of a workflow usually takes from previous runs, combines that with the live job list, and shows an estimated percentage and time remaining.

```
Build progress  62%                ~4m 12s left   8/14 jobs
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━──────────────
```

## What it does

- Puts the progress bar in the run page's sticky sidebar, under "Run details", so it stays visible while the logs scroll (and above the job graph when there is no sidebar, e.g. on narrow screens).
- Shows the estimated percentage, ETA, and how many jobs are done.
- "Details" expands a per-job breakdown: expected duration, current progress and history match.
- Handles queued runs ("Waiting for a runner"), matrix jobs, reusable workflows and reruns.
- Stays hidden for a run if you dismiss it, and follows client-side navigation between runs.
- Works on private repositories without a token, because the live job data is read through the same endpoints the GitHub UI uses (your browser session, no API quota).

## Screenshots

![Estimated progress bar on a live run](store/screenshots/01-progress.png)

The details panel breaks the estimate down per job:

![Per-job breakdown](store/screenshots/02-details.png)

First-run setup, with prefilled token links:

![Setup page](store/screenshots/03-options.png)

## Install

- **Chrome / Edge:** [Chrome Web Store](https://chromewebstore.google.com/detail/keohkhmokbkcpdckcmpemlbgpcejcmfj) (item ID `keohkhmokbkcpdckcmpemlbgpcejcmfj`)
- **Firefox:** [addons.mozilla.org](https://addons.mozilla.org/en-GB/firefox/addon/github-actions-build-progress/)

### Unpacked / development builds

Chrome / Edge:

1. `npm run build` (or download `github-build-progress-bar-<version>-chrome.zip` from a release and unzip it).
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and pick `dist/chrome`.
3. The setup page opens on install. No token is needed; you can close it and start browsing.

Firefox:

1. `npm run build`, then go to `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select `dist/firefox/manifest.json`.
3. For a permanent install, use the addons.mozilla.org listing above, or sign the zip on [addons.mozilla.org/developers](https://addons.mozilla.org/developers/) yourself.


## How the estimate works

Two data sources feed the model:

| Data | Where it comes from | Cost |
| --- | --- | --- |
| Live job list and statuses | `github.com/.../job_groups_batch` (the endpoint the Actions UI itself calls), plus `graph_partial` for exact job start times | Free, uses your session |
| Per-job runtimes | `api.github.com` jobs for the last few successful runs of the same workflow/branch | 1 request per sampled run, cached for 8 h |

The estimator (`src/lib/estimate.js`) then:

1. Gives every job an expected duration: median of its own history, then the median of its base name (`test (ubuntu)` → `test`), then the median of all jobs, then a 45 s default.
2. Weights jobs by that duration, so a 20-minute job moves the bar more than a 30-second one.
3. Counts finished jobs as 100 %, running jobs as `elapsed / expected` (capped at 97 %), queued jobs as 0 %.
4. Works out the remaining time as the critical path through the job graph, not the sum of all remaining work: jobs that ran in parallel in previous runs (learnt from their start-time overlaps, which the history sampler now records) overlap instead of adding up, and a dependent job waits for the longest parallel branch before it. Jobs already running at the same time in the live run are never treated as depending on each other. With no schedule information the model falls back to treating jobs as sequential.
5. Calibrates that critical path towards the median wall-clock duration of past runs (which also absorbs queueing), but never reports less than the raw critical path itself, so one slow job at the end of a wide matrix cannot be hidden by the many short jobs that already finished.
6. Derives the percentage from that same remaining time, so the bar, the ETA and the expected total always agree, and stretches the expected total if a run overruns instead of pinning the ETA to 0 s.

Between polls (every 15 s by default) the ETA counts down locally, once a second and with no network traffic; each poll reconciles it against GitHub's live statuses.

Skipped and cancelled jobs are given a negligible weight so they do not make a run jump to 100 %.

If `api.github.com` is unavailable (rate limit, private repo without a token), the extension falls back to the total durations on the workflow page, which it can read with your session.

## Options

The setup page opens automatically the first time the extension is installed, and the toolbar button opens it later (Chrome: *Details → Extension options*, Firefox: *Manage → Options*).

- **Status** — shows the two data paths: live job data through your GitHub session, and runtime history either through the public API (60 requests/hour) or your token (5,000/hour).
- **Connect a GitHub token** (optional) — two prefilled links:
  - *Create fine-grained token* opens `github.com/settings/personal-access-tokens/new` with the name, a 90-day expiry and `Actions: read` already selected. Pick repositories if you need private ones, generate, copy.
  - *Create classic token* opens the classic page with the `repo` scope selected.
  Paste the token into the field: it is validated against GitHub immediately, saved on success, and the status card switches to "Token connected — signed in as …".
- **Continue without a token** — dismisses the onboarding; everything keeps working for public repositories.
- **Runs to learn from** — how many previous runs to sample (default 5).
- **Refresh interval** — how often the bar updates while a run is open (default 15 s).
- **Clear cached history** — forces a fresh learning pass.

## Build and release

Requires Node 18+. There are no runtime or build dependencies.

```bash
npm test        # unit tests (node --test)
npm run build   # dist/chrome, dist/firefox + one zip per store
node scripts/build.mjs --version 1.2.3   # override the version
```

`npm run build` produces:

- `dist/github-build-progress-bar-<version>-chrome.zip` — upload to the Chrome Web Store developer dashboard.
- `dist/github-build-progress-bar-<version>-firefox.zip` — upload to addons.mozilla.org.

Both archives have `manifest.json` at the root, which is what both stores expect. The Chrome build uses `background.service_worker`; the Firefox build uses an event page (`background.scripts`) and carries the Gecko id and `data_collection_permissions`.

### Building for review

addons.mozilla.org asks for the add-on source together with every version ([source code submission](https://extensionworkshop.com/documentation/publish/source-code-submission/)). Every GitHub release includes the automatic *Source code (zip)* archive of its tag, which is exactly what to upload, for example for `v0.2.1`:

```
https://github.com/WentTheFox/github-build-progress-bar/archive/refs/tags/v0.2.1.zip
```

The package is unminified source; the only file the build generates is `manifest.json`, rendered from `src/manifest.firefox.json` with the version from `package.json`. To reproduce the submitted build:

```bash
unzip github-build-progress-bar-0.2.1.zip     # archive root is github-build-progress-bar-0.2.1/
cd github-build-progress-bar-0.2.1
node scripts/build.mjs                        # same as npm run build
```

Requirements: any operating system, Node 18 or newer. There are no dependencies and no lockfile, so `npm install` is not needed. Releases are built with Node 22 on `ubuntu-latest`; a rebuild with Node 24.21.0 on Windows produced a byte-identical zip.

`dist/firefox/` then holds the 12 files that make up the submitted package, and `dist/github-build-progress-bar-0.2.1-firefox.zip` should match the release asset byte for byte. Compare it against `SHA256SUMS.txt` from the same release:

```bash
sha256sum dist/github-build-progress-bar-0.2.1-firefox.zip
```

The zip writer uses fixed timestamps and sorted entries, so the checksum is stable across machines and operating systems. `npm run icons` regenerates `src/icons/*.png` from `scripts/make-icons.mjs` if you want to verify them; the build copies the committed PNGs.

### CI and releases

- `.github/workflows/ci.yml` runs the tests, builds both zips on every push/PR, uploads them as the `store-packages` artifact, and lints the Firefox package with `web-ext`.
- `.github/workflows/release.yml` runs [release-please](https://github.com/googleapis/release-please) on every push to `main`. It keeps a release PR up to date with the version bump and `CHANGELOG.md`. Merging that PR creates the tag and a draft GitHub release; the same workflow then builds both store zips from the tagged commit, writes `SHA256SUMS.txt`, attaches them to the draft, and publishes it. Releases are [immutable](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases), so nothing can be added or replaced after publication — a released zip always matches its tag.
- `.github/dependabot.yml` keeps the SHA-pinned actions current.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/): `fix:` bumps the patch, `feat:` the minor (pre-1.0), and `feat!:` / `BREAKING CHANGE:` the major. Other types (`chore:`, `ci:`, `docs:`, `test:`) don't trigger a release.

Typical flow:

```bash
git commit -am "feat: show estimates on the workflow runs list"
git push
# release-please opens "chore(main): release 0.2.0" — review and merge it
```

All actions are pinned to full commit SHAs with the release version in a comment; Dependabot updates the pins. Publishing to the stores stays a manual upload (Chrome Web Store and AMO both accept the zips as-is); add their upload APIs to the workflow if you want that automated too.

## Project layout

```
src/
  manifest.chrome.json     Chrome MV3 manifest (version injected at build time)
  manifest.firefox.json    Firefox MV3 manifest (Gecko settings, event page)
  background.js            API history fetch + cache + rate limiting
  content.js               live job data, estimation, injected UI
  lib/parse.js             parsers for GitHub endpoints/pages (pure, tested)
  lib/estimate.js          the estimation model (pure, tested)
  options.html/js/css      settings page
  icons/                   generated PNGs
scripts/
  build.mjs                builds dist/chrome, dist/firefox and both zips
  make-icons.mjs           draws the icons without any dependency
test/                      node:test suites for the parsers and estimator
store/screenshots/         store listing images (1280x800 PNG)
release-please-config.json versioning + changelog configuration
.release-please-manifest.json  current released version
```

## Privacy

The extension talks only to `github.com` (same-origin reads, with your cookies) and `api.github.com` (runtimes). Nothing else, no analytics, no remote config. The optional token never leaves your browser except in the `Authorization` header of `api.github.com` requests. The full policy is in [PRIVACY.md](PRIVACY.md).

## Limitations

- The estimate is statistical: brand-new workflows and jobs run for the first time fall back to a default, so the first bar is rough until history exists.
- GitHub's Actions UI is not a stable API. The parsers target the current markup and the extension falls back to the public API when it cannot read a page; if GitHub changes the UI, `src/lib/parse.js` is the only file that needs attention.
- Progress is capped just below 100 % while the run is in progress (the percentage is floored, so it reads 99 % at most), and the ETA never drops below what the longest running job still needs, so a bar sitting at 99 % while a long job finishes is expected rather than a stalled calculation.
