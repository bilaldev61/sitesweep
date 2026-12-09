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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import survey, { configSource, fromRoot, projectRoot } from './config.mjs'
import { readRows } from './dashboard.mjs'
import { CLS_KEYS, SCORE_KEYS, computeNoise } from './noise-math.mjs'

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
const KEYS = Object.keys(survey.noise).filter((key) => !['provenance', 'byDevice', 'minChange'].includes(key))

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

// One floor per device: a simulated slow phone wobbles far more than a desktop, so a pooled number
// would be too tight for one and too loose for the other.
const ids = [...new Set(measured.flatMap((run) => [...run.keys()]))]
const pages = [...new Set(ids.map((id) => id.split('__').slice(1).join('__')))]
const byDevice = {}
for (const device of devices) {
  const only = measured.map((run) => new Map([...run].filter(([id]) => id.startsWith(`${device}__`))))
  if (only.every((run) => run.size === 0)) continue
  byDevice[device] = { measuredAt: new Date().toISOString(), runs: measured.length, pages: pages.length, ...computeNoise(only, KEYS) }
}
if (Object.keys(byDevice).length === 0) fail('no device produced rows in two runs - nothing was written.')

// A device measured earlier keeps its floors: `noise --mobile` then `noise --desktop` adds up.
const previous = (() => {
  if (!existsSync(FILE)) return {}
  try {
    return JSON.parse(readFileSync(FILE, 'utf8')).byDevice ?? {}
  } catch {
    return {}
  }
})()
const result = {
  tool: 'sitesweep noise',
  schema: 2,
  origin: ORIGIN,
  config: configSource,
  method:
    'Per device and metric: |a - b| between every pair of runs on the same page; [p75, p95] of those differences (nearest rank). null where fewer than 5 differences could be taken. ' +
    'With 3+ runs, a value far from the other runs of the same page (which agree closely) is set aside as an outlier and listed in `outliers`, unless a metric has them on more than a fifth of its pages.',
  pageList: pages,
  // A device that produced no floor at all is not saved: it would replace an earlier, usable one.
  byDevice: { ...previous, ...Object.fromEntries(Object.entries(byDevice).filter(([, found]) => Object.values(found.noise).some(Array.isArray))) },
}
const unusable = Object.keys(byDevice).filter((device) => !Object.values(byDevice[device].noise).some(Array.isArray))
const wrote = unusable.length < Object.keys(byDevice).length
if (wrote) writeFileSync(FILE, `${JSON.stringify(result, null, 2)}\n`, 'utf8')

const unit = (key) => (SCORE_KEYS.has(key) ? ' pts' : CLS_KEYS.has(key) ? '' : ' ms')
// "No data" when the metric never had a value (INP without a click); "too few" when it did, but fewer
// than 5 run-to-run differences could be taken - more pages or runs fix that.
const show = (key, floor, pairs) =>
  Array.isArray(floor) ? `${floor[0]}${unit(key)} / ${floor[1]}${unit(key)}` : pairs > 0 ? `too few results (${pairs})` : 'no data'
console.log(`\nsitesweep noise: ${measured.length} runs of ${pages.length} pages`)
for (const [device, found] of Object.entries(byDevice)) {
  console.log(`\n  ${device}`)
  console.log(`    ${'metric'.padEnd(8)} ${'this site (p75 / p95)'.padEnd(26)} pairs`)
  for (const key of KEYS) console.log(`    ${key.padEnd(8)} ${show(key, found.noise[key], found.pairs[key]).padEnd(26)} ${found.pairs[key]}`)
  if (found.outliers.length) {
    console.log(`    ${found.outliers.length} unusual result(s) left out - the other runs of the same page agreed, this one did not:`)
    for (const o of found.outliers.slice(0, 10)) {
      console.log(`      ${o.metric.padEnd(7)} ${o.page} run ${o.run}: ${o.value}${unit(o.metric)} - other runs ${o.others.join(', ')}`)
    }
    if (found.outliers.length > 10) console.log(`      ... and ${found.outliers.length - 10} more, listed in ${path.basename(FILE)}`)
  }
  for (const u of found.unstable) console.log(`    ${u.key}: unusual results on ${u.pages} of ${u.of} pages - too many to be bad luck, so all were kept`)
  const tooFew = KEYS.filter((key) => !found.noise[key] && found.pairs[key] > 0)
  const noData = KEYS.filter((key) => !found.noise[key] && !found.pairs[key])
  if (tooFew.length) console.log(`    too few results to set a floor (try more --pages or --runs), so the default stays in use: ${tooFew.join(', ')}`)
  if (noData.length) console.log(`    no data on this device, so the default stays in use: ${noData.join(', ')}`)
}
if (!survey.journey.click) console.log('\n  inp needs a click to measure: set journey.click in the config')
const kept = Object.keys(previous).filter((device) => !(device in byDevice))
if (kept.length) console.log(`\n  kept from an earlier noise run: ${kept.join(', ')}`)
const unmeasured = DEVICES.filter((device) => !(device in result.byDevice))
if (unmeasured.length) console.log(`  no floors of its own yet (uses the defaults): ${unmeasured.join(', ')} - add them with \`sitesweep noise --${unmeasured[0]}\``)
if (unusable.length && wrote) console.log(`  not saved - too few results for any floor: ${unusable.join(', ')}`)
if (!wrote) {
  console.error(`\nsitesweep noise: too few results for any floor on ${unusable.join(', ')} - nothing was written. Use more pages (--pages=3 or more) or runs (--runs=5).`)
  process.exit(1)
}
console.log(`\nwritten: ${path.relative(projectRoot, FILE) || FILE} - every comparison from now on uses it (re-render now with \`sitesweep dashboard\`)`)
