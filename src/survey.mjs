/**
 * `sitesweep` - one command, every page, one dashboard.
 *
 * What it does, in order:
 *   1. regenerates the page list, when `pages.source` is 'sitemap' - a stale one measures a site that no
 *      longer exists (the generator needs the backend up, and warns rather than fails if it cannot);
 *   2. pins the run that is currently on disk into the `output.baseline/` folder if no baseline is
 *      pinned yet, since step 3 is what would otherwise destroy the "before" half of the comparison;
 *   3. clears `output.results/` so nothing from a previous run can be mistaken for this one;
 *   4. runs the survey (runner/run.ts, puppeteer-core on the installed Chrome) for the requested devices, one page at a time, against whatever
 *      `site.origin` names - or a freshly built production preview when it is null;
 *   5. renders `dashboard.html` and `survey-results.json` from whatever was collected, compares them to
 *      the pinned baseline, and prints the same summary to the terminal. The JSON is
 *      the same data, for a program to read.
 *
 * Device flags (the names come from `devices` in survey.config.mjs):
 *
 *     sitesweep                        # mobile, the default
 *     sitesweep --tablet            # one device
 *     sitesweep --desktop --all     # all three, plus any --flag=value
 *
 * The `--` is not decoration. npm 12 rejects an unknown flag placed before it -
 * `sitesweep --tablet` fails with "Unknown cli flags" long before this script runs - so the
 * arguments have to be forwarded. The `npm_config_*` environment is still read as a fallback, because
 * older npm versions turned flags before `--` into environment variables instead, and a wrapper that
 * only worked on one npm version would be a wrapper people type around.
 *
 * `--limit=N` exists so the plumbing can be checked on three pages before someone waits the forty-plus
 * minutes a full census takes; `--dry-run` prints the plan; `--open` hands the dashboard to the default
 * browser when it finishes; `--show-browser` opens the page visits in visible windows so a run can be
 * watched (their timings are not reliable, so it is for debugging only; Lighthouse stays hidden).
 *
 * Nothing here talks to a server that is not on this machine, and nothing is uploaded: Lighthouse
 * runs locally, the reports are written to a git-ignored folder, and the dashboard is a static file.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import survey, { configSource, projectRoot } from './config.mjs'
import { buildDashboard, summaryLines } from './dashboard.mjs'

const PROJECT = projectRoot
/** Every switch the suite reads carries the site's prefix; helpers/settings.ts is the TS twin. */
const envKey = (name) => `${survey.envPrefix}_${name}`
// Not `test-results/survey`: Playwright clears its own output directory before every run, so a
// journey test started after this one would erase forty minutes of measurement. The census keeps a
// directory of its own, git-ignored like the test output it replaced.
const ROOT = path.resolve(PROJECT, String(survey.output.results))
const BASELINE = path.resolve(PROJECT, String(survey.output.baseline))
const SITEMAP_IS_URL = /^https?:\/\//i.test(String(survey.pages.sitemap))
const SITEMAP_FILE = path.resolve(PROJECT, String(survey.pages.sitemap))
// A named origin means "somebody else serves this" - staging, a local WordPress - so nothing is
// built, nothing is cleared to make room, and nothing is refused because a port is busy.
const EXTERNAL = Boolean(survey.site.origin)
const ORIGIN = String(survey.site.origin || survey.site.previewOrigin)
const DEVICES = survey.devices.map((device) => String(device.name))
/** Only true when the census gets its page list from a file this repo can generate. */
// A sitemap given as a URL is read where it lives, and a config with no generator has nothing to run.
const GENERATES_SITEMAP = !EXTERNAL && survey.pages.source === 'sitemap' && !SITEMAP_IS_URL && Boolean(survey.site.serve?.sitemap)

const argv = process.argv.slice(2)
/** Rows a results folder holds. A run that measured nothing leaves the folder behind with none. */
const rowCount = (dir) => (existsSync(path.join(dir, 'data', 'vitals')) ? readdirSync(path.join(dir, 'data', 'vitals')).filter((name) => name.endsWith('.json')).length : 0)
// `+ 3` is the two leading dashes and the `=`: `--limit=3` starts its value at index name + 3.
const flagValue = (name) =>
  argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ??
  ((value) => (value && value !== 'true' ? value : undefined))(process.env[`npm_config_${name}`])
const hasFlag = (name) =>
  argv.includes(`--${name}`) || process.env[`npm_config_${name}`] === 'true' || Boolean(flagValue(name))

const showBrowser = hasFlag('show-browser')
const requested = DEVICES.filter((device) => hasFlag(device))
const devices = hasFlag('all') ? DEVICES : requested.length > 0 ? requested : [DEVICES[0]]
const limit = Number(flagValue('limit') ?? '0')
if (flagValue('limit') && (!Number.isInteger(limit) || limit < 1)) {
  fail(`--limit wants a positive integer (got "${flagValue('limit')}").`)
}

function fail(message) {
  console.error(`\nsurvey: ${message}\n`)
  process.exit(1)
}

// --- preflight -----------------------------------------------------------------

if (GENERATES_SITEMAP) {
  // Always regenerated, never only-when-missing. The page list is the census, and one that reads a
  // stale file measures the site as it was when someone last thought to build it - which is exactly how
  // a new route goes unnoticed for a month. `scripts/build-sitemap.mjs` takes a couple of seconds.
  const hadSitemap = existsSync(SITEMAP_FILE)
  console.log(
    hadSitemap
      ? `survey: regenerating ${survey.pages.sitemap} so the census includes new pages`
      : `survey: ${survey.pages.sitemap} is missing (it is generated, not committed) - building it now`,
  )
  // The command is run through a shell, exactly as it is written in the config, so it can be a
  // compound command (`npm run build && npm run preview`) and works on Windows and POSIX alike.
  const made = spawnSync(String(survey.site.serve.sitemap), { cwd: PROJECT, stdio: 'inherit', shell: true })
  if (!hadSitemap && !existsSync(SITEMAP_FILE)) {
    fail(
      `could not generate ${SITEMAP_FILE} (exit ${made.status}).\n` +
        'The generator reads the live catalog, so the backend has to be running:\n\n' +
        `    ${survey.site.startHint}\n    ${survey.site.serve.sitemap}\n`,
    )
  }
  if (made.status !== 0) {
    // There is a sitemap to read, just possibly not a current one. Measuring it beats refusing to run,
    // and the comparison section will name any page that turned up later.
    console.log(`survey: the generator exited ${made.status} - measuring the page list already on disk, which may not list the newest pages`)
  }
} else {
  console.log(
    EXTERNAL
      ? `survey: site.origin is set, so nothing is built - the page list is ${survey.pages.source === 'urls' ? `written in ${configSource}` : `read from ${survey.pages.sitemap}`}`
      : `survey: pages.source is '${survey.pages.source}', so no sitemap is generated`,
  )
}

// Nothing is started when the origin is somebody else's, so a busy port is not this run's problem.
const previewAlive = EXTERNAL
  ? 0
  : await fetch(`${ORIGIN}/`, { signal: AbortSignal.timeout(4000) })
      .then((response) => response.status)
      .catch(() => 0)

const plan = {
  profile: configSource,
  devices,
  limit: limit || 'all pages in the page list',
  origin: ORIGIN,
  pages:
    survey.pages.source === 'urls'
      ? `${configSource} (pages.urls)`
      : `${survey.pages.sitemap} (${GENERATES_SITEMAP ? 'regenerated now, not only when missing' : 'used as it stands'})`,
  baseline: existsSync(path.join(BASELINE, 'BASELINE.json'))
    ? `${survey.output.baseline}/ - this run will be compared against it`
    : rowCount(ROOT) > 0
      ? 'none pinned yet - the run on disk is snapshotted into the baseline folder first'
      : 'none, and nothing on disk to pin - the dashboard skips the comparison section',
  webServer: EXTERNAL ? 'none - site.origin is served by something else' : `${survey.site.serve.preview} (always a fresh build, never a reused server)`,
  runner: 'puppeteer-core + the installed Chrome, no browser download',
  ...(showBrowser ? { browser: 'page visits in visible windows (--show-browser) - for watching a run only: their timings are slower than real and not reliable; Lighthouse still runs hidden' } : {}),
  out: path.relative(PROJECT, ROOT),
  // One trace per journey is recorded, and only a breached journey keeps its file: about 5.5 MB of JSON
  // each. `${prefix}_SURVEY_TRACE=0` turns the recording off (that is how its cost gets measured) and
  // `=all` keeps every file, which is how the save path gets checked without waiting for a bad page.
  traces: `Chrome performance trace per journey, kept where journey INP > ${survey.trace.inpMs}ms or CLS > ${survey.trace.cls} (mode: ${process.env[envKey('SURVEY_TRACE')] ?? 'breach'})`,
}

console.log(`survey: ${JSON.stringify(plan, null, 2)}`)

if (hasFlag('dry-run')) {
  console.log('survey: --dry-run, nothing started')
  process.exit(0)
}

if (previewAlive) {
  fail(
    `${ORIGIN} is already answering, and this run must own it: the config refuses to reuse a\n` +
      'server it did not start, because measuring a preview that was built before the last change is\n' +
      'how a regression hides. Stop whatever is serving that port and run this again.',
  )
}

// --- run ------------------------------------------------------------------------

// The baseline is pinned before this folder is deleted, because `rmSync` below is exactly what would
// otherwise destroy the "before" half of the next comparison. It only ever fills an empty
// baseline folder - a baseline you already pinned is never replaced by a run, or it would follow the
// numbers instead of holding them still.
// Only a run that measured something: an empty one would become a "before" every later run is compared to.
if (!existsSync(path.join(BASELINE, 'BASELINE.json')) && rowCount(ROOT) > 0) {
  console.log('survey: keeping the previous run as the "before" for comparisons (no baseline was pinned yet)')
  const pinned = spawnSync(process.execPath, [path.join(import.meta.dirname, 'baseline.mjs')], { cwd: PROJECT, stdio: 'inherit' })
  if (pinned.status !== 0) console.log('survey: the snapshot failed - continuing, and this run will have nothing to compare against')
}

// Fresh every run, and only this folder: the survey writes nothing outside its own run directory.
// The previous run is set aside inside it rather than deleted, and comes back if this run measures
// nothing - a typo in the sitemap address must not cost the last dashboard. Inside the folder, so a
// run stopped halfway leaves nothing beside it for git to notice; the next run clears it.
const KEPT = path.join(ROOT, '.previous-run')
const setAside = () => {
  rmSync(KEPT, { recursive: true, force: true })
  if (rowCount(ROOT) === 0) return false
  const moving = `${ROOT}.moving`
  try {
    rmSync(moving, { recursive: true, force: true })
    renameSync(ROOT, moving)
    mkdirSync(ROOT, { recursive: true })
    renameSync(moving, KEPT)
    return true
  } catch {
    // A file held open (Windows) can stop the move: fall back to clearing, as before.
    if (existsSync(moving)) renameSync(moving, ROOT)
    rmSync(ROOT, { recursive: true, force: true })
    return false
  }
}
const previousKept = setAside()
for (const dir of ['data/vitals', 'data/audit', 'shots', 'reports', 'traces']) mkdirSync(path.join(ROOT, dir), { recursive: true })

const started = Date.now()

const run = spawnSync(
  process.execPath,
  // The built package has run.js beside this file; the repo itself runs run.ts through Node's type
  // stripping (22.18+), so development needs no build step.
  [['run.js', 'run.ts'].map((name) => path.join(import.meta.dirname, 'runner', name)).find((file) => existsSync(file))],
  {
    cwd: PROJECT,
    stdio: 'inherit',
    // `budgets.workers` is already the default (helpers/settings.ts: 1 for this site, because
    // `php artisan serve` handles one request at a time); setting it here makes the run unambiguous
    // even in a shell that exports the worker switch.
    env: { ...process.env, [envKey('SURVEY_DEVICES')]: devices.join(','), [envKey('WORKERS')]: String(survey.budgets.workers), ...(limit ? { [envKey('SURVEY_LIMIT')]: String(limit) } : {}), ...(showBrowser ? { [envKey('SHOW_BROWSER')]: '1' } : {}) },
  },
)
const durationMs = Date.now() - started

const finished = new Date().toISOString()

if (rowCount(ROOT) === 0) {
  // A summary of zero rows reads like a result ("identical on all 0 rows"); the error above is the result.
  if (previousKept) {
    const restoring = `${ROOT}.moving`
    rmSync(restoring, { recursive: true, force: true })
    renameSync(KEPT, restoring)
    rmSync(ROOT, { recursive: true, force: true })
    renameSync(restoring, ROOT)
    console.error(`\nsurvey: nothing was measured - see the error above. The previous results in ${survey.output.results}/ were kept.`)
  } else {
    console.error(`\nsurvey: nothing was measured - see the error above. No dashboard written.`)
  }
  process.exit(run.status || 1)
}
rmSync(KEPT, { recursive: true, force: true })
writeFileSync(
  path.join(ROOT, 'run.json'),
  JSON.stringify({ startedAt: new Date(started).toISOString(), finishedAt: finished, durationMs, devices, exitCode: run.status, limit: limit || null, ...(showBrowser ? { showBrowser: true } : {}) }, null, 2),
  'utf8',
)

// --- report ---------------------------------------------------------------------

const built = buildDashboard({
  root: ROOT,
  devices,
  meta: { startedAt: new Date(started).toISOString(), finishedAt: finished, durationMs, baseURL: ORIGIN, limit: limit || null, ...(showBrowser ? { showBrowser: true } : {}) },
  baselineDir: existsSync(path.join(BASELINE, 'BASELINE.json')) ? BASELINE : null,
})
const minutes = (durationMs / 60000).toFixed(1)
const { summary } = built.payload

console.log(`\nsurvey: ${summary.rows} rows over ${summary.pages} pages on ${devices.join(' + ')} in ${minutes} min (runner exit ${run.status})`)
console.log(`  averages by device:`)
for (const entry of summary.byDevice) {
  console.log(
    `    ${entry.device.padEnd(8)} ${String(entry.rows).padStart(3)} rows  perf ${pad(entry.perf)} a11y ${pad(entry.a11y)} bp ${pad(entry.bp)} seo ${pad(entry.seo)}` +
      `  LCP ${pad(entry.lcp, 5)}ms TBT ${pad(entry.tbt, 4)}ms CLS ${fmt(entry.cls, 3)} INP ${pad(entry.inp, 4)}ms TTFB ${pad(entry.ttfb, 4)}ms`,
  )
}
console.log('  5 worst rows:')
summary.worst.forEach((row, index) => {
  console.log(
    `    ${index + 1}. ${row.pathname} [${row.device}] risk ${row.risk}  perf ${pad(row.perf)} LCP ${pad(row.lcp, 5)}ms` +
      `  CLS lab ${fmt(row.clsLab, 3)} journey ${fmt(row.cls, 3)} INP ${fmtMs(row.inp)}${row.moved ? `  moved: ${row.moved}` : ''}`,
  )
})
console.log('  most common fixes:')
for (const fix of summary.fixes) {
  // Pages, not rows: a fix on all three devices of all 49 pages is one job of 49, and the
  // row count beside it says how many Lighthouse reports actually named it.
  const rows = fix.rows > fix.pages ? ` (${fix.rows} page+device rows)` : ''
  console.log(`    - ${fix.title} [${fix.id}] ${fix.pages} of ${fix.pageTotal} pages${rows}, ~${fix.ms} ms / ${fix.kb} KB each`)
}
if (summary.fixesTotal > summary.fixes.length) console.log(`    ...and ${summary.fixesTotal - summary.fixes.length} more - every one is in the dashboard's Issues tab`)
// The pass/fail checks, the rows with no journey INP, and the change against the pinned baseline -
// printed by the same function the re-render entry point uses, so the terminal and the page agree.
for (const line of summaryLines(built.payload)) console.log(line)
// Why the layout moved and what the browser was busy with, from the journey rather than the lab.
if (summary.causes.length) {
  console.log(`  why the layout moved (journey attribution, rows over CLS ${survey.thresholds.cls[0]}):`)
  for (const cause of summary.causes) {
    console.log(`    - ${cause.phase}: ${cause.means} - ${cause.pages} of ${summary.pages} pages, worst CLS ${fmt(cause.worst, 3)}`)
    console.log(`      e.g. ${cause.example}`)
  }
}
if (summary.frameCauses.length) {
  console.log(`  slow interactions blamed on a script (Long Animation Frames, rows over INP ${survey.thresholds.inp[0]}ms):`)
  for (const entry of summary.frameCauses) {
    console.log(`    - ${entry.cause} - ${entry.pages} of ${summary.pages} pages, worst INP ${entry.worstInp}ms`)
    console.log(`      e.g. ${entry.example}`)
  }
}
{
  const t = summary.traces
  // Rows written before the CDP byte counter existed carry no wire total, so it can legitimately be
  // zero for a run that did transfer traces - say nothing rather than report zero bytes moved.
  const wire = t.wireBytes ? `, ${mb(t.wireBytes)} read back over CDP` : ''
  console.log(
    `  traces: ${t.kept} kept (${mb(t.bytes)}) across ${t.pages} of ${summary.pages} pages, from ${t.recorded} journeys recorded;` +
      ` ${mb(t.capturedBytes)} of trace JSON produced${wire}`,
  )
  if (t.kept) console.log(`    open one in Chrome DevTools > Performance (${path.join(path.relative(PROJECT, ROOT), t.dir)})`)
}
console.log(`\ndashboard: ${path.relative(PROJECT, built.file)}`)
console.log(`results:   ${path.relative(PROJECT, built.resultsFile)} (same numbers, shaped for a program)`)

if (hasFlag('open') && process.platform === 'win32') {
  spawnSync('cmd.exe', ['/c', 'start', '', built.file], { stdio: 'ignore' })
}

process.exit(run.status ?? 0)

function pad(value, width = 3) {
  return value === null || value === undefined ? 'n/a'.padStart(width) : String(value).padStart(width)
}
function fmt(value, digits) {
  return value === null || value === undefined ? 'n/a' : Number(value).toFixed(digits)
}
function fmtMs(value) {
  return value === null || value === undefined ? 'n/a' : `${value}ms`
}
function mb(bytes) {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`
}
