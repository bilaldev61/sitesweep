# Command-line interface

The `sitesweep` command runs an audit, manages a baseline, measures run-to-run noise, or rebuilds the dashboard.

Run from the directory containing `sitesweep.config.mjs`, or pass `--config=<file>`.

## Commands

### `init`

Create a starter `sitesweep.config.mjs` by answering four prompts.

```sh
sitesweep init
sitesweep init --force
```

`--force` replaces an existing configuration file.

### `run`

Measure the configured site. This is the default command, so `sitesweep` and `sitesweep run` are equivalent.

```sh
sitesweep
sitesweep run
sitesweep --all
sitesweep --tablet --limit=3
sitesweep --dry-run
sitesweep --open
```

Device flags are derived from `devices[].name` in the configuration. Built-in devices are `--mobile`, `--tablet`, and `--desktop`. `--all` measures every configured device.

`--limit=N` limits the run to the first `N` discovered pages. `--dry-run` prints the measurement plan without starting a run. `--open` opens the dashboard after a successful run.

`--show-browser` opens a visible, maximised Chrome window for each page visit so you can watch what a run does. The emulated screen is drawn smaller to fit the window when it is larger than your screen. Use it for debugging only: drawing to the screen slows Chrome down, so the visit timings (journey LCP, CLS, INP and TTFB) are not reliable and the run should not be used as a baseline. Lighthouse still runs hidden, so its scores are unaffected. The run records `showBrowser: true` in its results.

```sh
sitesweep --desktop --limit=2 --show-browser
```

Each run replaces the results in `output.results`. If a run measures no pages, the previous results are kept.

### `baseline`

Copy the current run as the fixed reference used for later comparisons.

```sh
sitesweep baseline
sitesweep baseline --force
sitesweep baseline --status
sitesweep baseline --backfill-live
```

- `--force` replaces an existing baseline.
- `--status` reports baseline metadata without writing it.
- `--backfill-live` recovers failed Lighthouse check data into the current run from reports already on disk.

The baseline is stored in `output.baseline` and is not replaced by a normal run.

### `dashboard`

Rebuild `dashboard.html` from existing result and baseline data without measuring pages.

```sh
sitesweep dashboard
```

### `noise`

Measure how much selected metrics vary between repeated runs of unchanged code.

```sh
sitesweep noise
sitesweep noise --all
sitesweep noise --desktop --pages=5 --runs=5
sitesweep noise --all-pages
```

- `--pages=N` samples `N` pages spread across configured page types. The default is 10.
- `--all-pages` samples every discovered page.
- `--runs=N` performs `N` checks per page and device. The default is 3; the minimum is 2.
- `--mobile`, `--tablet`, `--desktop`, or a configured device name limits the devices measured.
- `--all` measures every configured device.
- `--dry-run` prints the plan without measuring.

Noise floors are written to `output.noise`, or `sitesweep-noise.json` when it is not configured. Measured floors for previously selected devices are retained when a later invocation measures additional devices.

## Global options

```text
--config=<file>   Load an explicit configuration file.
-h, --help        Print command help.
```

If `--config` is omitted, sitesweep searches for `sitesweep.config.mjs` and then `survey.config.mjs` in the current working directory.

The `SITESWEEP_CONFIG` environment variable sets the same configuration-file selection. An explicit `--config=<file>` takes precedence for the process and is passed to child processes.

## Exit codes

- `0`: every selected page was measured.
- `1`: a page could not be measured, such as a timeout or unavailable Lighthouse audit.

Findings in the dashboard, including low scores and browser errors, do not change the run exit code.
