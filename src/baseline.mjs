/**
 * `sitesweep baseline` - pin one survey run so the next one can be measured against it.
 *
 * Why this exists at all: `survey.mjs` deletes the run directory at the start of every run, so
 * without a snapshot the "before" half of a before/after comparison is destroyed by
 * the run that is supposed to produce the "after" half. The baseline therefore lives OUTSIDE
 * `output.results`, in `output.baseline`, and nothing but this script writes it.
 *
 * It also does one thing a plain copy cannot. The failing accessibility / SEO / best-practice checks
 * were not collected when the run being snapshotted happened - `helpers/audit.ts` only harvested the
 * performance category, and this script exists partly because of that gap. The data is still there
 * though: every Lighthouse report HTML embeds the whole LHR as `window.__LIGHTHOUSE_JSON__`, so the
 * checks are extracted from `reports/*.html` into the snapshot's own `data/audit/*.json` under the
 * `checks` field the collector now writes. The copy is edited, never the live run.
 *
 * A snapshot is pinned on purpose. `survey:all` compares against it and never replaces it, because a
 * baseline that moves every run cannot show a regression - it just follows the numbers. Re-pin with
 * `--force` once the site has actually changed and you want the new state as the reference.
 *
 * Flags:
 *     sitesweep baseline                 # snapshot the run -> the baseline folder
 *     sitesweep baseline --force         # replace an existing baseline
 *     sitesweep baseline --status        # what is in the baseline, nothing written
 *     sitesweep baseline --backfill-live # add the checks field to the run in place
 */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import survey, { projectRoot } from './config.mjs'

const PROJECT = projectRoot
const SOURCE = path.resolve(PROJECT, String(survey.output.results))
const TARGET = path.resolve(PROJECT, String(survey.output.baseline))
const argv = process.argv.slice(2)
const force = argv.includes('--force')
const status = argv.includes('--status')
const backfillLive = argv.includes('--backfill-live')

const fail = (message) => {
  console.error(`sitesweep baseline: ${message}\n`)
  process.exit(1)
}

/** Same rule `helpers/audit.ts` uses for performance findings, applied to the other three categories. */
const SKIPPED_MODES = survey.lab.unjudgedModes
const CATEGORIES = survey.lab.checkCategories
const FAIL_BELOW = Number(survey.lab.failBelow)

function describeElements(audit) {
  const items = audit?.details?.items ?? []
  const nodes = items
    .map((item) => item?.node?.selector ?? item?.selector ?? item?.source?.url ?? item.url)
    .filter((value, index, all) => typeof value === 'string' && value.length > 0 && all.indexOf(value) === index)
    .slice(0, 3)
    .map((value) => (value.length > 90 ? `${value.slice(0, 87)}...` : value))
  return nodes
}

/** Pulls the embedded LHR out of a Lighthouse HTML report. Returns null when the file has none. */
function readEmbeddedReport(file) {
  if (!existsSync(file)) return null
  const html = readFileSync(file, 'utf8')
  const marker = 'window.__LIGHTHOUSE_JSON__ ='
  const from = html.indexOf(marker)
  if (from === -1) return null
  // The assignment sits in its own script tag, so the tag's end is the value's end. Taking the last
  // brace inside it rather than the last one in the file matters: the report template has several
  // scripts after this one, and a brace from those makes JSON.parse throw.
  const body = html.slice(from + marker.length, html.indexOf('</script>', from))
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(body.slice(start, end + 1))
  } catch {
    return null
  }
}

function checksOf(lhr) {
  const checks = []
  for (const category of CATEGORIES) {
    for (const ref of lhr?.categories?.[category]?.auditRefs ?? []) {
      const audit = lhr.audits?.[ref.id]
      if (!audit || audit.score === null || audit.score >= FAIL_BELOW) continue
      if (SKIPPED_MODES.includes(audit.scoreDisplayMode)) continue
      checks.push({
        category,
        id: String(audit.id ?? ref.id),
        title: String(audit.title),
        score: Number(audit.score),
        displayValue: audit.displayValue ? String(audit.displayValue) : '',
        elements: describeElements(audit),
      })
    }
  }
  return checks
}

/**
 * Writes `checks` into every audit row in `dir` that has none, reading the report HTML beside
 * `reportRoot`. Returns what it could and could not do; a row with no report on disk is counted, never
 * guessed at.
 */
function backfillChecks(dir, reportRoot) {
  if (!existsSync(dir)) return { filled: 0, present: 0, missing: 0, versions: new Set() }
  let filled = 0
  let present = 0
  let missing = 0
  const versions = new Set()
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    const full = path.join(dir, file)
    const row = JSON.parse(readFileSync(full, 'utf8'))
    if (Array.isArray(row.checks)) {
      present += 1
      continue
    }
    // `reportPath` is the absolute path the run wrote, so it is the exact file to read while it still
    // exists. The stem is the fallback for a row whose path was moved or renamed by hand.
    const stem = String(file).replace(/\.json$/, '').replace(/__/, '-').replace(/[^a-z0-9-]+/gi, '-')
    const html = row.reportPath && existsSync(row.reportPath) ? row.reportPath : path.join(reportRoot, 'reports', `${stem}.html`)
    const lhr = readEmbeddedReport(html)
    if (!lhr) {
      missing += 1
      continue
    }
    versions.add(String(lhr.lighthouseVersion ?? 'unknown'))
    row.checks = checksOf(lhr)
    row.checksBackfilled = 'reports/'
    filled += 1
    writeFileSync(full, JSON.stringify(row, null, 2), 'utf8')
  }
  return { filled, present, missing, versions }
}

// --- --backfill-live: the same extraction, applied to the run on disk ----------------------------
// A run measured before the field existed still has every Lighthouse report, so the failed checks can
// be recovered without spending another forty minutes. This edits the run directory in place, which
// the snapshot deliberately never does.
if (backfillLive) {
  const dir = path.join(SOURCE, 'data', 'audit')
  if (!existsSync(dir)) fail(`no audit rows at ${path.relative(PROJECT, dir)} - run \`sitesweep\` first.`)
  const done = backfillChecks(dir, SOURCE)
  console.log(`backfill-live: ${path.relative(PROJECT, dir)}`)
  console.log(`  ${done.filled} rows gained a checks field, ${done.present} already had one${done.missing ? `, ${done.missing} had no report on disk` : ''}`)
  if (done.filled) {
    console.log(`  same rule the collector now applies (score < ${FAIL_BELOW} over [${CATEGORIES.join(', ')}]), so the two are comparable`)
    console.log('  next: sitesweep dashboard   # re-render, no measurement')
  }
  process.exit(0)
}

// --- --status: read only, so it is safe to run before deciding anything -------------------------

if (status) {
  const metaFile = path.join(TARGET, 'BASELINE.json')
  if (!existsSync(metaFile)) fail(`no baseline yet at ${path.relative(PROJECT, TARGET)} - run \`sitesweep baseline\` to create one.`)
  const meta = JSON.parse(readFileSync(metaFile, 'utf8'))
  console.log(`baseline: ${path.relative(PROJECT, TARGET)}`)
  console.log(`  captured  ${meta.capturedAt} from a run that started ${meta.source?.startedAt} (${meta.source?.durationMinutes} min)`)
  console.log(`  scope     ${meta.rows} rows over ${meta.pages} pages on ${(meta.devices ?? []).join(' + ')}`)
  console.log(`  checks    ${meta.checks?.rowsWithChecks ?? 0} rows carry failed a11y/bp/seo checks (${meta.checks?.source ?? 'unknown source'})`)
  console.log(`  size      ${meta.sizeMb} MB`)
  process.exit(0)
}

const sourceRows = existsSync(path.join(SOURCE, 'data', 'vitals')) ? readdirSync(path.join(SOURCE, 'data', 'vitals')).filter((name) => name.endsWith('.json')).length : 0
if (sourceRows === 0) {
  fail(`${path.relative(PROJECT, SOURCE)} has no measured pages - run \`sitesweep\` first. An empty run is never pinned as the baseline.`)
}
if (existsSync(TARGET) && !force) {
  const meta = existsSync(path.join(TARGET, 'BASELINE.json')) ? JSON.parse(readFileSync(path.join(TARGET, 'BASELINE.json'), 'utf8')) : {}
  fail(
    `a baseline already exists (captured ${meta.capturedAt ?? 'unknown'}, ${meta.rows ?? '?'} rows).\n` +
      '  It is pinned on purpose so a comparison has something fixed to measure against.\n' +
      `  Re-pin with \`sitesweep baseline -- --force\`, which replaces it with the run now in ${survey.output.results}/`,
  )
}

// --- copy the parts a comparison needs, and only those ------------------------------------------

const run = existsSync(path.join(SOURCE, 'run.json')) ? JSON.parse(readFileSync(path.join(SOURCE, 'run.json'), 'utf8')) : {}
rmSync(TARGET, { recursive: true, force: true })
mkdirSync(TARGET, { recursive: true })
cpSync(path.join(SOURCE, 'data'), path.join(TARGET, 'data'), { recursive: true })
for (const file of ['survey-results.json', 'run.json']) {
  if (existsSync(path.join(SOURCE, file))) cpSync(path.join(SOURCE, file), path.join(TARGET, file))
}

// --- backfill the checks the collector of that run did not save ---------------------------------

const done = backfillChecks(path.join(TARGET, 'data', 'audit'), SOURCE)
const backfilled = done.filled
const alreadyHad = done.present
const missingReport = done.missing
const lighthouseVersions = done.versions

const rows = readdirSync(path.join(TARGET, 'data', 'vitals')).filter((name) => name.endsWith('.json'))
const pages = new Set(rows.map((name) => name.replace(/\.json$/, '').split('__').slice(1).join('__')))
const sizeMb = Number(
  (
    readdirSync(TARGET, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .reduce((total, entry) => total + statSync(path.join(entry.parentPath ?? entry.path, entry.name)).size, 0) / 1048576
  ).toFixed(2),
)

writeFileSync(
  path.join(TARGET, 'BASELINE.json'),
  JSON.stringify(
    {
      schema: survey.output.baselineSchema,
      capturedAt: new Date().toISOString(),
      source: { startedAt: run.startedAt ?? null, finishedAt: run.finishedAt ?? null, durationMs: run.durationMs ?? null, durationMinutes: run.durationMs ? Number((run.durationMs / 60000).toFixed(1)) : null, exitCode: run.exitCode ?? null },
      devices: run.devices ?? [],
      rows: rows.length,
      pages: pages.size,
      sizeMb,
      lighthouseVersion: [...lighthouseVersions].join(', ') || 'unknown',
      checks: {
        rowsWithChecks: backfilled + alreadyHad,
        backfilledFromReports: backfilled,
        alreadyPresent: alreadyHad,
        rowsWithoutAReport: missingReport,
        source: backfilled ? 'extracted from reports/*.html (the embedded window.__LIGHTHOUSE_JSON__)' : 'stored by helpers/audit.ts at collection time',
        rule: `score < ${FAIL_BELOW} and scoreDisplayMode not in [${SKIPPED_MODES.join(', ')}], over categories [${CATEGORIES.join(', ')}]`,
      },
      note: 'Pinned by `sitesweep baseline`. `sitesweep` reads it and never writes it; --force re-pins.',
    },
    null,
    2,
  ),
  'utf8',
)

console.log(`baseline: ${path.relative(PROJECT, TARGET)} (${sizeMb} MB, ${rows.length} rows over ${pages.size} pages)`)
console.log(`  checks: ${backfilled} rows backfilled from reports/, ${alreadyHad} already carried them${missingReport ? `, ${missingReport} had no report on disk` : ''}`)
if (backfilled) console.log('  note:   the backfilled field is the same rule the collector now applies, so the two are comparable')
// The run to compare is the same kind of run that was pinned - same devices, same --limit - or most of
// it would be "new page" / "left out" instead of a comparison. Its time is what the pinned run took.
const configured = (survey.devices ?? []).map((device) => device.name)
const pinnedDevices = Array.isArray(run.devices) && run.devices.length ? run.devices : configured.slice(0, 1)
const deviceFlags =
  pinnedDevices.length === configured.length && configured.length > 1
    ? ['--all']
    : pinnedDevices.length === 1 && pinnedDevices[0] === configured[0]
      ? []
      : pinnedDevices.map((device) => `--${device}`)
const again = ['npx sitesweep', ...deviceFlags, ...(run.limit ? [`--limit=${run.limit}`] : [])].join(' ')
const minutes = run.durationMs ? Math.max(1, Math.round(run.durationMs / 60000)) : null
console.log(`  next:   change your code, then run ${again}${minutes ? `   (about ${minutes} min, like the pinned run)` : ''}`)
console.log('          the dashboard\'s Compare tab will then show what really changed against this baseline')
