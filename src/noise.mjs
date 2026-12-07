/**
 * `sitesweep noise` - how much this site's numbers move between runs of unchanged code.
 *
 * Measures the same pages several times (10 pages spread across page types, 3 runs, by default),
 * and for every metric takes the difference between each pair of runs on the same page and device.
 * The p75 of those differences is the typical wobble, the p95 the large one. They are written to
 * `output.noise` (sitesweep-noise.json), which the dashboard then uses instead of the defaults to
 * decide whether a change against the baseline is real or just noise.
 *
 * It never touches `output.results` or the baseline: each run goes to its own temporary folder.
 *
 *     sitesweep noise                 # 10 pages x 3 runs, first device
 *     sitesweep noise --pages=5       # fewer pages, faster
 *     sitesweep noise --runs=5        # more runs, steadier numbers
 *     sitesweep noise --all-pages     # every page (slow)
 *     sitesweep noise --desktop       # another device, or --all for every device
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import survey, { configSource, fromRoot, projectRoot } from './config.mjs'
import { readRows } from './dashboard.mjs'

const envKey = (name) => `${survey.envPrefix}_${name}`
const argv = process.argv.slice(2)
const flagValue = (name) => argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
const hasFlag = (name) => argv.includes(`--${name}`) || Boolean(flagValue(name))

function fail(message) {
  console.error(`\nsitesweep noise: ${message}\n`)
  process.exit(1)
}

function positive(name, fallback, min = 1) {
  const raw = flagValue(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min) fail(`--${name} wants a whole number of at least ${min} (got "${raw}").`)
  return value
}

const DEVICES = survey.devices.map((device) => String(device.name))
const requested = DEVICES.filter((device) => hasFlag(device))
const devices = hasFlag('all') ? DEVICES : requested.length > 0 ? requested : [DEVICES[0]]
const runs = positive('runs', 3, 2)
const allPages = hasFlag('all-pages')
const sample = allPages ? 0 : positive('pages', 10)
const FILE = fromRoot(String(survey.output.noise ?? 'sitesweep-noise.json'))
const EXTERNAL = Boolean(survey.site.origin)
const ORIGIN = String(survey.site.origin || survey.site.previewOrigin)

/** The metrics a comparison judges: the keys of `noise` in the config. */
const KEYS = Object.keys(survey.noise).filter((key) => key !== 'provenance')
const SCORE_KEYS = new Set(['perf', 'a11y', 'bp', 'seo'])
const CLS_KEYS = new Set(['cls', 'clsLab'])
/** Fewer differences than this and a p95 is one page's bad luck, not a floor. */
const MIN_PAIRS = 5

console.log(
  `sitesweep noise: ${runs} runs of ${allPages ? 'every page' : `${sample} pages spread across page types`} on ${devices.join(' + ')}, against ${ORIGIN}\n` +
    `  the numbers go to ${path.relative(projectRoot, FILE) || FILE}; results and baseline are left alone`,
)
if (hasFlag('dry-run')) {
  console.log('sitesweep noise: --dry-run, nothing started')
  process.exit(0)
}

// The runner starts its own server for a local build, and it must own the port, as in `sitesweep`.
if (!EXTERNAL) {
  const busy = await fetch(`${ORIGIN}/`, { signal: AbortSignal.timeout(4000) })
    .then(() => true)
    .catch(() => false)
  if (busy) fail(`${ORIGIN} is already answering, and this run must start it itself. Stop whatever is serving that port and run this again.`)
}

const runner = ['run.js', 'run.ts'].map((name) => path.join(import.meta.dirname, 'runner', name)).find((file) => existsSync(file))
const work = mkdtempSync(path.join(os.tmpdir(), 'sitesweep-noise-'))
const measured = []

try {
  for (let index = 1; index <= runs; index += 1) {
    const out = path.join(work, `run-${index}`)
    console.log(`\nsitesweep noise: run ${index} of ${runs}`)
    const run = spawnSync(process.execPath, [runner], {
      cwd: projectRoot,
      stdio: 'inherit',
      env: {
        ...process.env,
        [envKey('SURVEY_OUT')]: out,
        [envKey('SURVEY_DEVICES')]: devices.join(','),
        [envKey('WORKERS')]: String(survey.budgets.workers),
        // Traces cost seconds and megabytes, and a noise run reads only the numbers.
        [envKey('SURVEY_TRACE')]: '0',
        ...(sample ? { [envKey('SURVEY_SAMPLE')]: String(sample) } : {}),
      },
    })
    const rows = existsSync(out) ? readRows(out) : []
    if (rows.length === 0) {
      console.log(`sitesweep noise: run ${index} measured nothing (exit ${run.status}) - left out`)
      continue
    }
    measured.push(new Map(rows.map((row) => [`${row.device}__${row.pathname}`, row])))
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (measured.length < 2) fail(`only ${measured.length} of ${runs} runs measured anything - see the errors above. Nothing was written.`)

// Every pair of runs, on every page and device both measured: |a - b|.
const diffs = Object.fromEntries(KEYS.map((key) => [key, []]))
const ids = [...new Set(measured.flatMap((run) => [...run.keys()]))]
for (const id of ids) {
  for (const key of KEYS) {
    const values = measured.map((run) => run.get(id)?.[key]).filter((value) => typeof value === 'number')
    for (let a = 0; a < values.length; a += 1) {
      for (let b = a + 1; b < values.length; b += 1) diffs[key].push(Math.abs(values[a] - values[b]))
    }
  }
}

const round = (key, value) => (CLS_KEYS.has(key) ? Number(value.toFixed(3)) : Math.round(value))
/** Nearest-rank percentile: a value that was actually observed, never an interpolated one. */
function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}

const noise = {}
const pairs = {}
for (const key of KEYS) {
  const sorted = diffs[key].sort((a, b) => a - b)
  pairs[key] = sorted.length
  noise[key] = sorted.length >= MIN_PAIRS ? [round(key, percentile(sorted, 75)), round(key, percentile(sorted, 95))] : null
}

const pages = [...new Set(ids.map((id) => id.split('__').slice(1).join('__')))]
const result = {
  tool: 'sitesweep noise',
  measuredAt: new Date().toISOString(),
  origin: ORIGIN,
  config: configSource,
  runs: measured.length,
  devices,
  pages,
  method: 'For each metric: |a - b| between every pair of runs on the same page and device; [p75, p95] of those differences (nearest rank). null where fewer than 5 differences could be taken.',
  pairs,
  noise,
}
writeFileSync(FILE, `${JSON.stringify(result, null, 2)}\n`, 'utf8')

const unit = (key) => (SCORE_KEYS.has(key) ? ' pts' : CLS_KEYS.has(key) ? '' : ' ms')
const show = (key, floor) => (Array.isArray(floor) ? `${floor[0]}${unit(key)} / ${floor[1]}${unit(key)}` : 'not measured')
console.log(`\nsitesweep noise: ${measured.length} runs of ${pages.length} pages on ${devices.join(' + ')}`)
console.log(`  ${'metric'.padEnd(8)} ${'this site (p75 / p95)'.padEnd(26)} ${'default'.padEnd(22)} pairs`)
for (const key of KEYS) {
  console.log(`  ${key.padEnd(8)} ${show(key, noise[key]).padEnd(26)} ${show(key, survey.noise[key]).padEnd(22)} ${pairs[key]}`)
}
const missing = KEYS.filter((key) => !noise[key])
if (missing.includes('inp') && !survey.journey.click) console.log('  inp needs a click to measure: set journey.click in the config')
if (missing.length) console.log(`  not measured here, so the config's value stays in use: ${missing.join(', ')}`)
console.log(`\nwritten: ${path.relative(projectRoot, FILE) || FILE} - every comparison from now on uses it (re-render now with \`sitesweep dashboard\`)`)
