# Privacy policy — GitHub Actions Build Progress

_Last updated: 9 December 2026_

GitHub Actions Build Progress does not collect, transmit, sell or share any
personal data. There is no analytics, telemetry, crash reporting, advertising or
remote configuration, and the extension contains no remote code.

## What stays on your device

The extension uses browser extension storage (`storage.local` and, for
per-tab state, `sessionStorage`) for three things:

- **An optional GitHub token**, only if you paste one into the setup page. It is
  stored locally and is never sent anywhere except to `api.github.com`, in the
  `Authorization` header of the extension's own requests. The **Remove** button
  on the setup page deletes it.
- **Cached job runtimes** (how long jobs of a given workflow took in recent
  runs), so the same data is not fetched again for every page. The cache holds
  public workflow metadata only and is refreshed every 8 hours.
- **A flag for runs you dismissed**, so the progress bar stays hidden on that
  run.

Uninstalling the extension removes this data.

## What it sends, and to whom

The extension makes requests only to:

- **github.com** — to read the job list of the run page you are looking at,
  using your existing GitHub session (the same requests the GitHub UI makes).
- **api.github.com** — to read how long the jobs of previous runs took, and,
  only if you supplied one, to check that your token is valid.

No request is made to any other host, and no data is sent to the developer.
Those requests are ordinary GitHub traffic and are governed by
[GitHub's privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-privacy-statement).

## Add-on data collection

In Mozilla's add-on data collection terms this extension collects **none**:
no personal data, no browsing history, no usage statistics.

## Contact

Questions or requests: open an issue at
<https://github.com/WentTheFox/github-build-progress-bar/issues>.
