/**
 * Renders the survey dashboard: one HTML file, one row per page per device.
 *
 * It reads what `runner/run.ts` left in `survey-results/` and joins the
 * two instruments on (device, pathname). Nothing is fetched, nothing is installed, nothing is
 * uploaded: the file opens straight off the disk, and the only network access it makes is to the
 * Lighthouse HTML report linked from each row - which is also on the disk.
 *
 * Colours are Google's published cut-offs, not opinions: `good` / `needs improvement` / `poor` for
 * the timings, and Lighthouse's own 90 / 50 bands for the category scores. Anything the run could
 * not measure is printed as `n/a` rather than as a green zero.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import survey, { fromRoot, userConfig } from './config.mjs'
import defaults from './defaults.mjs'

/**
 * Thresholds: [good ceiling, poor ceiling]. Above the second one is `poor`.
 *
 * Google's published cut-offs, and Lighthouse's own 90 / 50 bands for the category scores - but both
 * are kept in survey.config.mjs, because a second site is judged on the same scale only by agreement,
 * not by accident.
 */
const TIMINGS = survey.thresholds
/** Stricter lab targets for devices Lighthouse measured with its desktop preset. */
const DESKTOP_TIMINGS = survey.desktopThresholds ?? {}
const DESKTOP_DEVICES = new Set((survey.devices ?? []).filter((d) => d.formFactor === 'desktop').map((d) => d.name))
/** The good / poor targets a value on `device` is graded against. */
const targetsFor = (key, device) => (DESKTOP_DEVICES.has(device) && DESKTOP_TIMINGS[key]) || TIMINGS[key]

const CATEGORY_BANDS = survey.categoryBands

/**
 * How far the same page moves between two runs of the same code, as [p75, p95].
 *
 * It lives in `noise` in survey.config.mjs, next to the comment that says how it was measured, because
 * a noise floor nobody can justify is a noise floor nobody will trust. `null` means the noise is real
 * but unmeasured: a delta there is labelled rather than coloured. `provenance` says what the numbers
 * came from and is printed wherever the dashboard claims they are measured.
 */
const { provenance: CONFIG_PROVENANCE, byDevice: _configByDevice, minChange: _configMinChange, ...CONFIG_NOISE } = survey.noise
/** Floors a site's own config sets for one device by name: `noise: { byDevice: { mobile: {...} } }`. */
const USER_BY_DEVICE = userConfig.noise?.byDevice ?? {}
/** A site that wrote its own flat `noise` floors meant them for every device; the per-device defaults stand back. */
const USER_SET_FLAT = Object.keys(userConfig.noise ?? {}).some((key) => !['provenance', 'byDevice', 'minChange'].includes(key))
const DEFAULT_BY_DEVICE = defaults.noise.byDevice ?? {}

/**
 * Which of the default device profiles a device is closest to. A device named mobile, tablet or desktop
 * is that one; a custom one (`myphone`, `laptop`) is judged by its emulation.
 */
function deviceClass(name) {
  if (name in DEFAULT_BY_DEVICE) return name
  const device = survey.devices.find((entry) => entry.name === name)
  if (device?.isMobile) return 'mobile'
  if (device?.hasTouch) return 'tablet'
  return 'desktop'
}

/**
 * What `sitesweep noise` measured on this site, if it has been run. Its floors replace the config's
 * metric by metric; a metric it could not measure (no click, so no INP) keeps the config's value.
 */
const MEASURED_NOISE = (() => {
  const file = fromRoot(String(survey.output.noise ?? 'sitesweep-noise.json'))
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    console.log(`sitesweep: ${file} could not be read - using the noise floors in the config`)
    return null
  }
})()
/** This device's floors from the noise file: per device (0.2.1+), or one set for every device (0.2.0). */
function measuredFor(device) {
  const file = MEASURED_NOISE
  if (!file) return null
  if (file.byDevice) {
    const found = file.byDevice[device]
    return found ? { floors: found.noise ?? {}, text: `measured on this site by \`sitesweep noise\` on ${String(found.measuredAt).slice(0, 10)} (${found.runs} runs of ${found.pages} pages)` } : null
  }
  return file.noise
    ? { floors: file.noise, text: `measured on this site by \`sitesweep noise\` on ${String(file.measuredAt).slice(0, 10)} on ${(file.devices ?? []).join(', ')}, used for every device` }
    : null
}

const NOISE_CACHE = new Map()
/**
 * The floors one device is judged by, and where each came from. Layers, each replacing the one before
 * wherever it has a number: the config's flat `noise` (the defaults' unless the site wrote its own) ->
 * the sitesweep default for this kind of device (only when the site wrote no flat floors) -> the
 * config's `noise.byDevice[device]` -> what `sitesweep noise` measured for this device.
 */
function noiseFor(device) {
  if (NOISE_CACHE.has(device)) return NOISE_CACHE.get(device)
  const kind = deviceClass(device)
  const measured = measuredFor(device)
  const layers = [
    { floors: CONFIG_NOISE, text: USER_SET_FLAT ? `set in the config (${CONFIG_PROVENANCE})` : `sitesweep defaults (${CONFIG_PROVENANCE})` },
    ...(USER_SET_FLAT ? [] : [{ floors: DEFAULT_BY_DEVICE[kind] ?? {}, text: `sitesweep defaults for a ${kind} - measured on another site, so run \`sitesweep noise --${device}\` for this one's` }]),
    { floors: USER_BY_DEVICE[device] ?? {}, text: `set for ${device} in the config` },
    ...(measured ? [measured] : []),
  ]
  const floors = {}
  const from = {}
  for (const layer of layers) {
    for (const [key, floor] of Object.entries(layer.floors)) {
      if (key === 'provenance' || !(key in CONFIG_NOISE)) continue
      if (Array.isArray(floor) || !(key in floors)) {
        floors[key] = Array.isArray(floor) ? floor : null
        if (Array.isArray(floor)) from[key] = layer.text
      }
    }
  }
  // One sentence per source, naming its metrics only when more than one source is in play.
  const groups = new Map()
  for (const key of Object.keys(floors)) if (from[key]) groups.set(from[key], [...(groups.get(from[key]) ?? []), key])
  const text = groups.size <= 1 ? [...groups.keys()][0] ?? CONFIG_PROVENANCE : [...groups].map(([source, keys]) => `${keys.join(', ')}: ${source}`).join('; ')
  const result = { floors, text, measured: Boolean(measured) }
  NOISE_CACHE.set(device, result)
  return result
}

/** The Event Timing floor the collector is configured with - the smallest reportable interaction. */
const EVENT_FLOOR_MS = Number(survey.collector.eventFloorMs)

/** For these, a smaller number is the better number. Scores are the other way round. */
const LOWER_IS_BETTER = new Set(['lcp', 'fcp', 'tbt', 'si', 'inp', 'ttfb', 'cls', 'clsLab'])
const SCORE_KEYS = new Set(['perf', 'a11y', 'bp', 'seo'])

/**
 * The smallest change that can count, whatever the noise floors say: the defaults' `noise.minChange`,
 * with any the config sets replacing them one by one. A metric that did not move in a short
 * `sitesweep noise` gets a floor of 0, and against a 0 floor a CLS of 0.0004 or a 1 ms TTFB would read
 * as a real change. A11y, BP and SEO have none by default: those scores do not wobble between runs of
 * unchanged code, so a one-point move means a check really changed.
 */
const MIN_CHANGE = survey.noise.minChange ?? {}
/** True when the site's config changed any minimum, so the dashboard says whose numbers they are. */
const USER_SET_MIN = Object.keys(userConfig.noise?.minChange ?? {}).length > 0

/**
 * The minimums in words, metrics sharing a value grouped: "50 ms or less on LCP lab, INP journey ...;
 * 0.010 or less on CLS lab ...". Metrics with none are named too, so a stricter one is visible.
 */
function minChangeText() {
  const groups = new Map()
  for (const key of COMPARE_KEYS) {
    const least = MIN_CHANGE[key]
    if (least === undefined) continue
    const amount = SCORE_KEYS.has(key) ? `${least} point${least === 1 ? '' : 's'}` : key === 'cls' || key === 'clsLab' ? least.toFixed(3) : `${least} ms`
    groups.set(amount, [...(groups.get(amount) ?? []), METRIC_LABELS[key] ?? key])
  }
  const none = COMPARE_KEYS.filter((key) => MIN_CHANGE[key] === undefined).map((key) => METRIC_LABELS[key] ?? key)
  return [
    ...[...groups].map(([amount, labels]) => `a change of ${amount} or less on ${labels.join(', ')}`),
    none.length ? `no minimum on ${none.join(', ')} - those scores do not wobble, so a one-point move means a check changed` : '',
  ]
    .filter(Boolean)
    .join('; ')
}

/** A change that counts: past the p95 floor, or on a metric with no floor to judge it by. */
const isReal = (delta) => Boolean(delta) && delta.dir !== 'same' && (delta.level === 'signal' || delta.level === 'unknown')

const METRIC_LABELS = {
  lcp: 'LCP lab',
  fcp: 'FCP',
  tbt: 'TBT',
  si: 'Speed Index',
  clsLab: 'CLS lab',
  cls: 'CLS journey',
  inp: 'INP journey',
  ttfb: 'TTFB journey',
  perf: 'Perf',
  a11y: 'A11y',
  bp: 'BP',
  seo: 'SEO',
}

const grade = (key, value, device) => {
  if (value === null || value === undefined) return 'na'
  const [good, poor] = targetsFor(key, device)
  return value <= good ? 'good' : value <= poor ? 'warn' : 'bad'
}

const scoreGrade = (value) => {
  if (value === null || value === undefined) return 'na'
  return value >= CATEGORY_BANDS[0] ? 'good' : value >= CATEGORY_BANDS[1] ? 'warn' : 'bad'
}

/** The colour targets in words, for the "How to read" legend - built from the config, so it cannot drift. */
function targetsText() {
  const secs = (ms) => `${Number((ms / 1000).toFixed(1))}`
  const pair = (key, [good, poor]) => (key === 'cls' ? `${good} / ${poor}` : ['inp', 'ttfb', 'tbt'].includes(key) ? `${good} / ${poor} ms` : `${secs(good)} / ${secs(poor)} s`)
  const names = { lcp: 'LCP', cls: 'CLS', inp: 'INP', ttfb: 'TTFB', fcp: 'FCP', tbt: 'TBT', si: 'Speed Index' }
  const order = ['lcp', 'cls', 'inp', 'ttfb', 'fcp', 'tbt', 'si'].filter((key) => TIMINGS[key])
  const main = order.map((key) => `${names[key]} ${pair(key, TIMINGS[key])}`).join(' · ')
  const desktop = Object.keys(DESKTOP_TIMINGS).filter((key) => names[key])
  const devices = [...DESKTOP_DEVICES]
  const extra = desktop.length && devices.length
    ? ` On ${devices.join(', ')} (Lighthouse's desktop mode, which grades lab numbers more strictly): ${desktop.map((key) => `${names[key]} ${pair(key, DESKTOP_TIMINGS[key])}`).join(' · ')}.`
    : ''
  return `Targets (good / poor): ${main} · scores ${CATEGORY_BANDS[0]} / ${CATEGORY_BANDS[1]}.${extra}`
}

/**
 * How badly this row failed, as one sortable number.
 *
 * A `poor` metric counts twice because that is the band Google calls out to real users in the
 * CrUX field data, and a category score counts once because a red SEO score is a checklist, not a
 * visitor leaving. The point of the number is only ever to order a table, and it is shown in the
 * table so the ordering is never a black box.
 */
function riskOf(row) {
  let risk = 0
  const add = (g) => {
    risk += g === 'bad' ? 2 : g === 'warn' ? 1 : 0
  }
  for (const key of ['lcp', 'fcp', 'tbt', 'si', 'inp', 'ttfb']) add(grade(key, row[key], row.device))
  // Both CLS figures are graded on the same scale: the lab one from Lighthouse, the journey one
  // from the scroll-and-click pass. A page can fail one and pass the other, and that split is the
  // most useful thing on this dashboard.
  add(grade('cls', row.cls))
  add(grade('cls', row.clsLab))
  for (const key of ['perf', 'a11y', 'bp', 'seo']) add(scoreGrade(row[key]))
  return risk
}

/**
 * Joins the two instruments into one flat row per page per device.
 *
 * `raw` adds the untouched journey and Lighthouse objects to each row. The dashboard does not need
 * them - it needs one field per cell - and embedding them would double the HTML file, so only
 * `survey-results.json` asks for them: a reader that is a program wants the whole attribution and
 * every priced audit finding, not the top three.
 */
/** Measurements that older audit files list among the findings; they name nothing to change. */
const NOT_FIXES = new Set(['interactive', 'max-potential-fid'])

function readRows(root, { raw = false } = {}) {
  const dir = (sub) => path.join(root, 'data', sub)
  const load = (sub) => {
    if (!existsSync(dir(sub))) return []
    return readdirSync(dir(sub))
      .filter((file) => file.endsWith('.json'))
      .map((file) => JSON.parse(readFileSync(path.join(dir(sub), file), 'utf8')))
  }

  const audits = new Map(load('audit').map((row) => [`${row.device}__${row.pathname}`, row]))
  const vitals = new Map(load('vitals').map((row) => [`${row.device}__${row.pathname}`, row]))
  const keys = [...new Set([...audits.keys(), ...vitals.keys()])]

  return keys.map((key) => {
    const audit = audits.get(key)
    const local = vitals.get(key)
    const v = local?.vitals ?? {}
    const score = (id) => {
      const found = audit?.otherScores?.find((entry) => entry.label === id)
      return found?.score == null ? null : Math.round(found.score * 100)
    }
    // The biggest mover is the one the row has to name: `clsShifts` is sorted by size in the page.
    const shift = (v.clsShifts ?? [])[0] ?? null
    const worst = v.worstEvent ?? null
    const frame = (v.longFrames ?? [])[0] ?? null

    const row = {
      device: (audit ?? local).device,
      pathname: (audit ?? local).pathname,
      type: (audit ?? local).type ?? 'static',
      title: local?.title ?? null,
      url: (audit ?? local).url ?? local?.url ?? '',
      perf: audit?.performanceScore == null ? null : Math.round(audit.performanceScore * 100),
      a11y: score('accessibility'),
      bp: score('best-practices'),
      seo: score('seo'),
      lcp: audit?.metrics?.lcp ?? null,
      fcp: audit?.metrics?.fcp ?? null,
      tbt: audit?.metrics?.tbt ?? null,
      si: audit?.metrics?.speedIndex ?? null,
      clsLab: audit?.metrics?.cls ?? null,
      inp: v.inp ?? null,
      cls: v.cls ?? null,
      ttfb: v.ttfb ?? null,
      interactions: v.interactions ?? 0,
      /** The Event Timing floor this row was collected with. Absent on rows written before the field
       * existed, which were collected at the legacy floor in the config, so the note has to say the
       * floor that was in force, not the one in the code today, or a baseline cell reads as if it had
       * been measured at today's threshold. */
      inpFloor: v.inpFloor ?? Number(survey.collector.legacyEventFloorMs),
      /** Whether the journey's one deliberate click actually happened. True on all 147 baseline rows. */
      clicked: local?.clicked ?? null,
      moved: local?.moved ?? null,
      emulation: audit?.emulation ?? null,
      // Relative to the dashboard file, which sits beside `reports/` and `shots/`.
      report: audit?.reportPath ? path.relative(root, audit.reportPath).split(path.sep).join('/') : null,
      thumb: local?.thumb && existsSync(path.join(root, local.thumb)) ? local.thumb : null,
      // --- attribution, measured during the journey and collected by helpers/vitals.ts ---
      clsAt: shift?.at ?? null,
      clsY: shift?.y ?? null,
      clsStage: shift?.stage ?? null,
      clsWhen: shift?.when ?? null,
      clsPhase: shift?.phase ?? null,
      clsCause: shift?.cause ?? null,
      clsWhy: shift?.why ?? null,
      clsGap: shift?.gap ?? null,
      clsNear: shift?.near ?? null,
      clsMovedBy: shift?.delta?.top ?? null,
      inpEvent: worst ? `${worst.kind} on ${worst.target}` : null,
      inpDelay: worst?.delay ?? null,
      inpProcessing: worst?.processing ?? null,
      inpPresentation: worst?.presentation ?? null,
      inpCause: worst?.causedBy ?? null,
      inpFrameMs: worst?.frameMs ?? null,
      worstFrameMs: frame?.duration ?? null,
      worstFrameScript: frame?.scripts?.[0] ? describeScript(frame.scripts[0]) : null,
      // --- the Chrome performance trace, kept only where the journey breached ---
      trace: local?.trace && existsSync(path.join(root, local.trace)) ? local.trace : null,
      traceBytes: local?.traceBytes ?? 0,
      traceCaptured: local?.traceCaptured ?? 0,
      traceWire: local?.traceWire ?? 0,
      notes: [...(local?.notes ?? []), ...(audit ? [] : ['no Lighthouse report for this page'])],
      // Browser errors seen during the journey. Absent on rows measured before the field existed.
      errors: Array.isArray(local?.errors) ? local.errors : [],
      // Every finding, not a top few: the Issues tab counts pages per fix from these, and a fix that is
      // fourth on every page would otherwise be counted on none. The page card shows the first three.
      fixes: (audit?.findings ?? [])
        .filter((f) => !NOT_FIXES.has(f.id))
        .map((f) => ({ id: f.id, title: plainTitle(f.title), text: f.saving, ms: f.ms ?? 0, kb: f.kb ?? 0 })),
      // The failing accessibility / best-practice / SEO audits. `checkIds` is the join key for the
      // comparison, because a title is prose and a category-qualified id is a thing that can be
      // counted as gone. A row whose audit JSON predates the field gets [] and `checksAged: true`, so
      // "no failures" is never claimed about data that never recorded any.
      checks: (audit?.checks ?? []).map((c) => ({ ...c, title: plainTitle(c.title), key: `${c.category}|${c.id}` })),
      checkIds: (audit?.checks ?? []).map((c) => `${c.category}|${c.id}`),
      checkCount: (audit?.checks ?? []).length,
      checksAged: audit ? !Array.isArray(audit.checks) : false,
      // Filled in by `compareRuns` when a pinned baseline is present.
      deltaMoves: null,
      deltaImproved: null,
    }
    if (raw) {
      row.journey = local ?? null
      row.lighthouse = audit ?? null
    }
    // A null INP has three causes that mean different things: the click never happened, the click
    // happened but answered faster than Event Timing can report, or an interaction was seen and then
    // dropped. Printing `n/a` for all of them is how a measurement gap gets read as a fast page, so the
    // row says which one it is. `clicked` is stored by the journey spec and is true on every baseline
    // row - the control was pressed, the entry simply never crossed the floor.
    row.inpNote =
      row.inp !== null
        ? null
        : row.clicked === false
          ? `no click registered - the ${survey.brand.click} was never pressed on this page`
          : row.interactions === 0
            ? `the click finished under the ${row.inpFloor} ms Event Timing floor, so no entry was delivered${
                row.inpFloor > EVENT_FLOOR_MS ? ` (${EVENT_FLOOR_MS} ms is what the spec lets Chromium report, and a re-run uses it)` : ''
              }`
            : `${row.interactions} interaction(s) reported, none with a duration at or above the ${row.inpFloor} ms floor`
    row.emulationLabel = emulationLabel(row)
    row.risk = riskOf(row)
    return row
  })
}

/**
 * The Lighthouse throttling preset, phrased the way the question is asked: which viewport was used,
 * which emulation was applied to it, what the network and CPU were held at.
 *
 * `helpers/audit.ts` stores it the other way round (`mobile · 820x1180 @2x · simulate ...`) because the
 * machine record is grouped by preset. That order reads as an error on the tablet rows - a tablet page
 * labelled `mobile` - so the label is rebuilt from the device here, and the stored string is left
 * untouched for anything that consumes the JSON. The tablet really was run through Lighthouse's mobile
 * preset, which is the whole reason the number is not comparable to the mobile column.
 */
function emulationLabel(row) {
  const parts = String(row.emulation ?? '').split(' · ')
  if (parts.length < 2) return row.emulation ?? null
  const [, dims, throttle] = parts
  const preset = row.device === 'tablet' ? ', mobile emulation' : ''
  return `${row.device} viewport${preset}: ${dims}${throttle ? ` · ${throttle}` : ''}`
}

/** `handleToggle() in index-4f2a.js`, from a LoAF script entry. */
function describeScript(script) {
  if (!script) return null
  const where = script.url && script.url !== 'unnamed' ? script.url : ''
  if (script.fn && script.fn !== 'anonymous') return `${script.fn}() in ${where || script.invoker}${script.ms ? ` (${script.ms} ms)` : ''}`
  return `${script.invoker}${where ? ` (${where})` : ''}${script.ms ? ` - ${script.ms} ms` : ''}`
}

function fmtBytes(bytes) {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const PHASE_LABELS = {
  image: 'an image finished loading and pushed the layout',
  font: 'a webfont applied and reflowed text',
  content: 'content was inserted with no space reserved',
  scroll: 'content arrived late while scrolling',
  interaction: 'the layout changed right after an interaction',
  loading: 'the page was still loading its own layout',
  unknown: 'nothing measurable happened before it',
}

/**
 * Groups the journey's own explanations, so "the footer moves on 45 of 49 tablet pages" is a line on
 * the page rather than something a reader has to discover by sorting a 147-row table.
 *
 * Counted over breaches only: a page at CLS 0.002 has a `clsShifts[0]` too, and folding it in would
 * make the busiest cause a lie about pages nobody needs to fix.
 */
function summariseCauses(rows) {
  const causes = new Map()
  for (const row of rows) {
    if (!(row.cls > 0.1) || !row.clsPhase) continue
    const entry = causes.get(row.clsPhase) ?? {
      phase: row.clsPhase,
      means: PHASE_LABELS[row.clsPhase] ?? row.clsPhase,
      rows: 0,
      pages: new Set(),
      worst: null,
      example: null,
    }
    entry.rows += 1
    entry.pages.add(row.pathname)
    if (entry.worst === null || row.cls > entry.worst) {
      entry.worst = row.cls
      entry.example = `${row.device} ${row.pathname} - ${row.moved ?? 'unnamed element'}: ${row.clsWhy ?? ''}`
    }
    causes.set(row.clsPhase, entry)
  }
  return [...causes.values()]
    .map((entry) => ({ phase: entry.phase, means: entry.means, rows: entry.rows, pages: entry.pages.size, worst: entry.worst, example: entry.example }))
    .sort((a, b) => b.pages - a.pages || b.rows - a.rows)
}

/** Same idea for INP: which script the Long Animation Frames keep blaming. */
function summariseFrames(rows) {
  const frames = new Map()
  for (const row of rows) {
    if (!(row.inp > 200) || !row.inpCause) continue
    const entry = frames.get(row.inpCause) ?? { cause: row.inpCause, rows: 0, pages: new Set(), worstInp: null, example: null }
    entry.rows += 1
    entry.pages.add(row.pathname)
    if (entry.worstInp === null || row.inp > entry.worstInp) {
      entry.worstInp = row.inp
      entry.example = `${row.device} ${row.pathname} - INP ${row.inp} ms (${row.inpEvent ?? 'unknown event'})`
    }
    frames.set(row.inpCause, entry)
  }
  return [...frames.values()]
    .map((entry) => ({ cause: entry.cause, rows: entry.rows, pages: entry.pages.size, worstInp: entry.worstInp, example: entry.example }))
    .sort((a, b) => b.pages - a.pages || b.rows - a.rows)
}

/** `render-blocking-resources` on 49 of 49 pages is a project task; on 3 pages it is trivia. */
function summariseFixes(rows, pageTotal) {
  const fixes = new Map()
  for (const row of rows) {
    const seen = new Set()
    for (const fix of row.fixes) {
      if (seen.has(fix.id)) continue
      seen.add(fix.id)
      const entry = fixes.get(fix.id) ?? { id: fix.id, title: fix.title, rows: 0, pages: new Set(), ms: 0, kb: 0 }
      entry.rows += 1
      // Count the page, not the page × device: a `--all` run has three rows for `/products/a7-iv`
      // and the sentence has to read "49 of 49 pages", which is the unit a fix gets scheduled in.
      // `rows` is kept beside it so the average below can be seen to be per report, not per page.
      entry.pages.add(row.pathname)
      entry.ms += fix.ms
      entry.kb += fix.kb
      fixes.set(fix.id, entry)
    }
  }
  return [...fixes.values()]
    .map((entry) => ({
      id: entry.id,
      title: entry.title,
      rows: entry.rows,
      // Distinct pages, so a `--all` run reports "49 of 49" and not "147 of 147".
      pages: entry.pages.size,
      pageTotal,
      ms: Math.round(entry.ms / Math.max(1, entry.rows)),
      kb: Math.round(entry.kb / Math.max(1, entry.rows)),
    }))
    .sort((a, b) => b.pages - a.pages || b.ms - a.ms)
}

/** Same idea for the checks that have no price tag: which audit, on how many pages. */
function summariseChecks(rows, pageTotal) {
  const checks = new Map()
  for (const row of rows) {
    // A row whose Lighthouse data predates the `checks` field carries [] because nothing was recorded,
    // not because nothing failed. Counting it as a pass would be a invented green.
    if (row.checksAged) continue
    const seen = new Set()
    for (const check of row.checks) {
      if (seen.has(check.key)) continue
      seen.add(check.key)
      const entry = checks.get(check.key) ?? {
        key: check.key,
        category: check.category,
        id: check.id,
        title: check.title,
        rows: 0,
        pages: new Set(),
        elements: [],
        worst: null,
        displayValue: check.displayValue || '',
      }
      entry.rows += 1
      entry.pages.add(row.pathname)
      if (!entry.elements.length && check.elements.length) entry.elements = check.elements.slice(0, 3)
      if (entry.worst === null || check.score < entry.worst) entry.worst = check.score
      checks.set(check.key, entry)
    }
  }
  return [...checks.values()]
    .map((entry) => ({ ...entry, pages: entry.pages.size, pageTotal }))
    .sort((a, b) => b.pages - a.pages || String(a.category).localeCompare(String(b.category)) || String(a.id).localeCompare(String(b.id)))
}

/**
 * One number against the same number from the pinned baseline, with the noise said out loud.
 *
 * A raw delta is not a finding: measured on this machine, the lab CLS of one unchanged page moved by
 * 0.196 between runs, and 50 of 441 same-code comparisons changed Google band. So every delta carries
 * how sure the tool is - `noise` (inside the p75 floor), `possible` (the dashboard's "maybe"), `signal`
 * (past the p95) - or `unknown` where there is no floor at all. Neither floor is ever below MIN_CHANGE.
 */
function deltaOf(key, now, before, device) {
  if (typeof now !== 'number' || typeof before !== 'number') return null
  const round = (value) => (Math.abs(value) < 1 ? Number(value.toFixed(4)) : Math.round(value))
  const diff = round(now - before)
  const measured = noiseFor(device).floors[key]
  const least = MIN_CHANGE[key]
  // The floor never drops below the smallest change that can count.
  const band = least === undefined ? measured : measured ? [Math.max(measured[0], least), Math.max(measured[1], least)] : [least, least]
  if (diff === 0) return { key, from: round(before), to: round(now), diff: 0, dir: 'same', level: 'same', band: null }
  const spread = Math.abs(diff)
  let level
  if (!band) level = 'unknown'
  else if (spread > band[1]) level = 'signal'
  else if (spread > band[0]) level = 'possible'
  else level = 'noise'
  const better = LOWER_IS_BETTER.has(key) ? diff < 0 : diff > 0
  // `clsLab` and `cls` share the CLS scale; the timing keys are their own.
  const scale = key === 'clsLab' ? 'cls' : key
  const bandOf = (value) => (SCORE_KEYS.has(key) ? scoreGrade(value) : grade(scale, value, device))
  const beforeBand = bandOf(before)
  const afterBand = bandOf(now)
  return {
    key,
    from: round(before),
    to: round(now),
    diff,
    dir: better ? 'improved' : 'regressed',
    level,
    band: beforeBand !== afterBand ? `${beforeBand}->${afterBand}` : null,
  }
}

/** One sentence on what a partial run left out of the comparison. */
function scopeText(scope) {
  const parts = [
    scope.limit ? `only the ${scope.limit} pages this --limit run measured` : null,
    scope.skippedDevices.length ? `${scope.skippedDevices.join(' and ')} left out (not measured this run)` : null,
  ].filter(Boolean)
  return `${parts.join('; ')} - ${scope.baselineRowsLeftOut} baseline rows not compared, and not counted as gone`
}

/** The metrics worth comparing, in the order the comparison table shows them. */
const COMPARE_KEYS = ['lcp', 'clsLab', 'cls', 'inp', 'ttfb', 'perf', 'a11y', 'bp', 'seo']

/**
 * Joins the current run to the pinned baseline and produces both halves of the answer: per-row
 * deltas for the table, and the per-metric / per-check roll-ups for the summary.
 *
 * Pages that only one side has are listed rather than dropped. That is not trivia - the sitemap step
 * was added precisely so a new route shows up here, so "3 pages appear in this run only" is the
 * report saying the census found them.
 *
 * But only within what this run set out to measure. A baseline row for a device this run skipped, or
 * - on a `--limit` run - for a page past the limit, was never looked for, so it is left out of every
 * count instead of being reported as gone, and the checks are compared over the same narrowed set.
 * `scope` says how many rows that left out, so the narrowing is visible rather than silent.
 */
function compareRuns(allBaselineRows, rows, meta) {
  const measuredDevices = new Set(meta?.devices?.length ? meta.devices : rows.map((row) => row.device))
  const measuredPaths = new Set(rows.map((row) => row.pathname))
  const limited = Boolean(meta?.limit)
  const baselineRows = allBaselineRows.filter(
    (row) => measuredDevices.has(row.device) && (!limited || measuredPaths.has(row.pathname)),
  )
  const skippedDevices = [...new Set(allBaselineRows.map((row) => row.device))].filter((device) => !measuredDevices.has(device))
  const byKey = new Map(baselineRows.map((row) => [`${row.device}|${row.pathname}`, row]))
  const currentKeys = new Set(rows.map((row) => `${row.device}|${row.pathname}`))
  const matched = []

  for (const row of rows) {
    const before = byKey.get(`${row.device}|${row.pathname}`)
    if (!before) {
      row.baseline = null
      continue
    }
    const d = {}
    for (const key of COMPARE_KEYS) d[key] = deltaOf(key, row[key], before[key], row.device)
    row.baseline = d
    // A sortable "did anything actually move" number: only real changes count here, the same rule as
    // the Better / Worse columns - noise and the "maybe" band between the floors are not progress.
    row.deltaMoves = Object.values(d).filter(isReal).length
    row.deltaImproved = Object.values(d).filter((x) => isReal(x) && x.dir === 'improved').length
    row.checksAdded = row.checkIds.filter((id) => !before.checkIds.includes(id))
    row.checksRemoved = before.checkIds.filter((id) => !row.checkIds.includes(id))
    matched.push(row)
  }

  const metrics = COMPARE_KEYS.map((key) => {
    const list = matched.map((row) => row.baseline?.[key]).filter(Boolean)
    const count = (test) => list.filter(test).length
    const moved = list.filter(isReal)
    // Only real changes are named: the biggest wobble inside the noise is not a regression or a fix.
    const worst = moved
      .filter((d) => d.dir === 'regressed')
      .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))[0]
    const best = moved
      .filter((d) => d.dir === 'improved')
      .sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff))[0]
    return {
      key,
      label: METRIC_LABELS[key],
      rows: list.length,
      // Real changes only. The two counts below them hold what moved without counting.
      better: count((d) => isReal(d) && d.dir === 'improved'),
      worse: count((d) => isReal(d) && d.dir === 'regressed'),
      maybe: count((d) => d.level === 'possible'),
      withinNoise: count((d) => d.level === 'noise' && d.dir !== 'same'),
      same: count((d) => d.dir === 'same'),
      unmeasured: count((d) => d.level === 'unknown'),
      bandFlips: count((d) => d.band),
      // The largest real move either way, so the headline can name a page instead of a count.
      best: best ? { device: matched.find((r) => r.baseline?.[key] === best)?.device, pathname: matched.find((r) => r.baseline?.[key] === best)?.pathname, from: best.from, to: best.to } : null,
      worst: worst ? { device: matched.find((r) => r.baseline?.[key] === worst)?.device, pathname: matched.find((r) => r.baseline?.[key] === worst)?.pathname, from: worst.from, to: worst.to } : null,
      floor: Object.fromEntries([...new Set(matched.map((row) => row.device))].map((device) => [device, noiseFor(device).floors[key] ?? null])),
      moved: moved.length,
    }
  })

  // Checks are compared by the page set, which is the unit a fix is scheduled in - and only over the
  // pages both runs measured. A run of 15 pages against a baseline of 3 would otherwise report every
  // failure on the 12 new pages as the problem spreading, when nobody had looked there before.
  const matchedBefore = matched.map((row) => byKey.get(`${row.device}|${row.pathname}`))
  const pagesOf = (rowList, key) => new Set(rowList.flatMap((row) => (row.checkIds?.includes(key) ? [row.pathname] : [])))
  const allKeys = [...new Set([...matched.flatMap((r) => r.checkIds), ...matchedBefore.flatMap((r) => r.checkIds)])]
  const titleOf = new Map([...matched, ...matchedBefore].flatMap((row) => row.checks.map((c) => [c.key, c])))
  const checks = allKeys
    .map((key) => {
      const before = pagesOf(matchedBefore, key).size
      const after = pagesOf(matched, key).size
      return {
        key,
        category: key.split('|')[0],
        id: key.split('|')[1],
        title: titleOf.get(key)?.title ?? key,
        before,
        after,
        status: before && !after ? 'gone' : !before && after ? 'new' : before === after ? 'same' : after < before ? 'fewer' : 'more',
      }
    })
    .sort((a, b) => b.before - a.before || b.after - a.after || a.id.localeCompare(b.id))

  const aged = matched.filter((row) => row.checksAged).length
  const baselineAged = matchedBefore.filter((row) => row.checksAged).length

  return {
    capturedAt: meta?.capturedAt ?? null,
    sourceRun: meta?.source ?? null,
    rowsMatched: matched.length,
    rowsTotal: rows.length,
    scope: {
      limit: limited ? meta.limit : null,
      skippedDevices,
      baselineRowsLeftOut: allBaselineRows.length - baselineRows.length,
    },
    // Only counted when both sides recorded checks, or a comparison of two runs that predate the field
    // would print "nothing failed" for the whole site.
    checksComparable: !aged && !baselineAged,
    checkPages: new Set(matched.map((row) => row.pathname)).size,
    rowsWithoutCheckData: aged,
    baselineRowsWithoutCheckData: baselineAged,
    pagesAdded: [...currentKeys].filter((key) => !byKey.has(key)).map((key) => ({ device: key.split('|')[0], pathname: key.split('|')[1] })),
    pagesRemoved: [...byKey.keys()].filter((key) => !currentKeys.has(key)).map((key) => ({ device: key.split('|')[0], pathname: key.split('|')[1] })),
    metrics,
    checks,
  }
}

/**
 * Terminal lines for the two sections nobody should have to open a browser to read: the failed
 * accessibility / best-practice / SEO checks, and what moved against the pinned baseline.
 *
 * Shared by `survey.mjs` and the re-render entry point at the bottom of this file, so adding a
 * column cannot leave one of the two describing the dashboard differently from the other.
 */
function summaryLines(payload) {
  const s = payload.summary
  const lines = []

  // Pass/fail rules carry no Lighthouse estimate, so they never appear among the priced fixes above.
  if (s.checks.length) {
    lines.push('  failed accessibility / best-practice / SEO checks:')
    for (const check of s.checks) {
      lines.push(`    - ${check.title} [${check.id}] ${check.pages} of ${check.pageTotal} pages (${check.rows} page+device rows, ${check.category})`)
    }
  }
  if (s.checksAgedRows) {
    lines.push(`    note: ${s.checksAgedRows} of ${s.rows} rows recorded no checks (their audit JSON predates the field).`)
    lines.push('          sitesweep baseline --backfill-live recovers them from reports/ without re-measuring.')
  }

  // An absent journey INP means one of two opposite things, so the row says which instead of printing n-a.
  for (const row of payload.rows.filter((entry) => entry.inp === null)) {
    lines.push(`    no journey INP: ${row.pathname} [${row.device}] - ${row.inpNote}`)
  }

  const c = s.comparison
  if (!c) {
    lines.push('  change vs before: nothing to compare yet - this is the first run.')
    lines.push('    the next time you run sitesweep, this run is kept as the "before" automatically and the')
    lines.push('    dashboard\'s Compare tab shows what really changed. To pick this run yourself: npx sitesweep baseline')
    return lines
  }
  lines.push(`  change vs the baseline captured ${c.capturedAt} (${c.rowsMatched} of ${c.rowsTotal} rows matched):`)
  if (c.scope?.baselineRowsLeftOut) lines.push(`    scope: ${scopeText(c.scope)}`)
  for (const m of c.metrics) {
    const label = m.label.padEnd(13)
    const rest = [m.maybe ? `${m.maybe} maybe` : '', m.withinNoise ? `${m.withinNoise} within noise` : '', m.same ? `${m.same} identical` : '']
      .filter(Boolean)
      .join(', ')
    if (!m.rows) {
      lines.push(`    ${label} no rows with a number on both sides`)
    } else if (m.same === m.rows) {
      lines.push(`    ${label} no change on all ${m.rows} comparable rows`)
    } else if (!m.better && !m.worse) {
      lines.push(`    ${label} no real change (${rest}, of ${m.rows} rows)`)
    } else {
      lines.push(`    ${label} ${m.better} better / ${m.worse} worse${rest ? `, ${rest}` : ''}, of ${m.rows} rows; ${m.bandFlips} band change(s)`)
    }
    if (m.worst) lines.push(`      biggest real regression: ${m.worst.pathname} [${m.worst.device}] ${m.worst.from} -> ${m.worst.to}`)
    if (m.best) lines.push(`      biggest real fix:        ${m.best.pathname} [${m.best.device}] ${m.best.from} -> ${m.best.to}`)
  }
  const moved = c.checks.filter((check) => check.status !== 'same')
  if (!c.checksComparable) {
    lines.push(`    checks: not comparable - ${c.rowsWithoutCheckData} rows this run and ${c.baselineRowsWithoutCheckData} in the baseline recorded none`)
  } else if (moved.length) {
    lines.push(`    checks that changed on the ${c.checkPages} ${c.checkPages === 1 ? 'page' : 'pages'} in both runs (these scores did not move at all between runs of unchanged code):`)
    for (const check of moved) lines.push(`      - ${check.title} [${check.id}] ${check.before} -> ${check.after} pages (${check.status})`)
  } else {
    lines.push(`    checks: no change on the ${c.checkPages} ${c.checkPages === 1 ? 'page' : 'pages'} in both runs`)
  }
  if (c.pagesAdded.length) lines.push(`      (the ${c.pagesAdded.length} new ${c.pagesAdded.length === 1 ? 'page is' : 'pages are'} not compared - the baseline never measured ${c.pagesAdded.length === 1 ? 'it' : 'them'})`)
  if (c.pagesAdded.length || c.pagesRemoved.length) {
    lines.push(`    page set: +${c.pagesAdded.length} new, -${c.pagesRemoved.length} gone (${[...c.pagesAdded, ...c.pagesRemoved].map((p) => `${p.pathname}[${p.device}]`).join(', ')})`)
  }
  return lines
}

const fmtMs = (value) => (value === null ? 'n/a' : `${value.toLocaleString('en-US')} ms`)
const fmtCls = (value) => (value === null ? 'n/a' : value.toFixed(3))

/**
 * Lighthouse audit titles are markdown, so placeholder element names arrive in backticks. `audit.ts`
 * strips them at capture now, but the strip is repeated on read so a run already on disk - and any
 * baseline pinned before the fix - renders the same way a fresh one does. Rows are cheap to re-render
 * and expensive to re-measure, which is the whole point of the direct-entry block at the bottom.
 */
const plainTitle = (value) => String(value ?? '').replace(/`/g, '')

function buildDashboard({ root, devices, meta = {}, baselineDir = null }) {
  // Read once with the raw blocks attached, then split: the HTML gets one field per cell, the JSON
  // gets the untouched journey and Lighthouse objects as well. A dashboard that embedded every audit
  // finding would be a several-megabyte page for a table that shows three lines per row.
  const all = readRows(root, { raw: true })

  // The pinned baseline, read through the same `readRows` as the live run so both sides carry
  // identical fields. Without it the comparison section is absent rather than empty: a dashboard
  // that says "0 regressions" when nothing was ever compared is the worst kind of green.
  //
  // It runs against `all`, before the HTML rows are split off, because `compareRuns` writes the per-row
  // deltas onto the rows it is given - and `survey-results.json` has to carry them too, or the file a
  // program reads is the one place the comparison is missing.
  const baselineRoot = baselineDir && existsSync(path.join(baselineDir, 'data', 'audit')) ? baselineDir : null
  let baselineMeta = null
  let comparison = null
  if (baselineRoot) {
    const before = readRows(baselineRoot)
    const metaFile = path.join(baselineRoot, 'BASELINE.json')
    baselineMeta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {}
    comparison = compareRuns(before, all, { capturedAt: baselineMeta.capturedAt ?? null, source: baselineMeta.source ?? null, devices, limit: meta.limit ?? null })
  }

  const rows = all.map((row) => ({ ...row, journey: undefined, lighthouse: undefined }))
  const pages = [...new Set(rows.map((row) => row.pathname))]
  const checks = summariseChecks(rows, pages.length)

  const byDevice = devices.map((device) => ({
    device,
    rows: rows.filter((row) => row.device === device),
  }))

  const average = (list, key) => {
    const values = list.map((row) => row[key]).filter((value) => typeof value === 'number')
    return values.length ? Math.round(values.reduce((total, value) => total + value, 0) / values.length) : null
  }
  const averageCls = (list) => {
    const values = list.map((row) => row.cls).filter((value) => typeof value === 'number')
    return values.length ? Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(3)) : null
  }

  const worst = [...rows].sort((a, b) => b.risk - a.risk || (a.perf ?? 0) - (b.perf ?? 0)).slice(0, 5)
  const fixes = summariseFixes(rows, pages.length)

  // Traces are counted three ways on purpose. `bytes` is what the run left on disk, `capturedBytes` is
  // what Chrome produced while it ran - including the traces that were thrown away, which is the real
  // price of the option - and `wireBytes` is what crossed the CDP stream after gzip, which is the part
  // that costs wall-clock time.
  const kept = rows.filter((row) => row.trace)
  const traces = {
    kept: kept.length,
    pages: new Set(kept.map((row) => row.pathname)).size,
    bytes: kept.reduce((total, row) => total + row.traceBytes, 0),
    recorded: rows.filter((row) => row.traceCaptured > 0).length,
    capturedBytes: rows.reduce((total, row) => total + row.traceCaptured, 0),
    wireBytes: rows.reduce((total, row) => total + row.traceWire, 0),
    rule: `recorded on every journey, kept only where journey INP > ${survey.trace.inpMs} ms or journey CLS > ${survey.trace.cls}`,
    dir: 'traces/',
    openWith: 'Chrome DevTools > Performance > Load performance profile',
  }

  const payload = {
    generatedAt: new Date().toISOString(),
    startedAt: meta.startedAt ?? null,
    finishedAt: meta.finishedAt ?? null,
    durationMs: meta.durationMs ?? null,
    baseURL: meta.baseURL ?? String(survey.site.origin || survey.site.previewOrigin),
    devices,
    thresholds: TIMINGS,
    desktopThresholds: DESKTOP_TIMINGS,
    desktopDevices: [...DESKTOP_DEVICES],
    noise: Object.fromEntries(devices.map((device) => [device, noiseFor(device)])),
    // The client renders the per-row delta cells, so it needs the same join order and the same words for
    // them as the summary table above. Repeating the list inside the inline script gives you two lists
    // that drift apart the first time a metric is added.
    compare: COMPARE_KEYS.map((key) => ({ key, label: METRIC_LABELS[key], lowerIsBetter: LOWER_IS_BETTER.has(key) })),
    baseline: baselineMeta
      ? {
          capturedAt: baselineMeta.capturedAt ?? null,
          rows: baselineMeta.rows ?? null,
          pages: baselineMeta.pages ?? null,
          devices: baselineMeta.devices ?? [],
          source: baselineMeta.source ?? null,
          checksBackfilled: baselineMeta.checks?.backfilledFromReports ?? 0,
        }
      : null,
    rows,
    summary: {
      rows: rows.length,
      pages: pages.length,
      byDevice: byDevice.map((entry) => ({
        device: entry.device,
        rows: entry.rows.length,
        perf: average(entry.rows, 'perf'),
        a11y: average(entry.rows, 'a11y'),
        bp: average(entry.rows, 'bp'),
        seo: average(entry.rows, 'seo'),
        lcp: average(entry.rows, 'lcp'),
        tbt: average(entry.rows, 'tbt'),
        cls: averageCls(entry.rows),
        inp: average(entry.rows, 'inp'),
        ttfb: average(entry.rows, 'ttfb'),
      })),
      worst: worst.map((row) => ({
        device: row.device,
        pathname: row.pathname,
        title: row.title,
        risk: row.risk,
        perf: row.perf,
        lcp: row.lcp,
        cls: row.cls,
        clsLab: row.clsLab,
        inp: row.inp,
        moved: row.moved,
        clsWhy: row.clsWhy,
        inpCause: row.inpCause,
        trace: row.trace,
      })),
      fixes: fixes.slice(0, 8),
      fixesTotal: fixes.length,
      checks,
      // Rows the check list could say nothing about, and rows that name at least one failure. Without
      // the first number an empty column reads as a clean bill of health.
      checksAgedRows: rows.filter((row) => row.checksAged).length,
      rowsWithChecks: rows.filter((row) => row.checks.length > 0).length,
      comparison,
      causes: summariseCauses(rows),
      frameCauses: summariseFrames(rows),
      traces,
    },
  }

  const file = path.join(root, 'dashboard.html')
  writeFileSync(file, render(payload), 'utf8')

  const resultsFile = path.join(root, 'survey-results.json')
  writeFileSync(resultsFile, JSON.stringify(buildResults({ payload, all, meta }), null, 2), 'utf8')

  // The payload comes back as well, so `survey.mjs` can print the same summary the file
  // shows instead of re-deriving it from the JSON a second time.
  return {
    file,
    resultsFile,
    payload,
    rows: payload.rows.length,
    pages: payload.summary.pages,
    fixes: payload.summary.fixes,
    checks: payload.summary.checks,
    comparison: payload.summary.comparison,
    causes: payload.summary.causes,
    frameCauses: payload.summary.frameCauses,
    traces: payload.summary.traces,
  }
}

/**
 * The machine-readable twin of the dashboard, written beside it as `survey-results.json`.
 *
 * It is the same join, the same summary and the same thresholds, plus the nested `journey` and
 * `lighthouse` objects per row - every LoAF, every attributed shift, every priced audit finding. The
 * caveats are part of the artifact and not a comment: a program reading `inp: 96` needs to know it is
 * a warm, unthrottled floor from a theme-toggle click, or it will be quoted as a field measurement.
 */
function buildResults({ payload, all, meta }) {
  return {
    schema: survey.output.schema,
    generatedAt: payload.generatedAt,
    tool: {
      command: 'sitesweep',
      rerenderOnly: 'sitesweep dashboard',
      instruments: {
        journey: 'puppeteer-core driving the installed Chrome, with an in-page web-vitals collector (this machine, unthrottled)',
        load: 'Lighthouse via helpers/audit.ts, under simulated slow-4G and a 4x CPU slowdown (see the lighthouse entry in package.json for the version)',
      },
    },
    baseURL: payload.baseURL,
    devices: payload.devices,
    startedAt: payload.startedAt,
    finishedAt: payload.finishedAt,
    durationMs: payload.durationMs,
    run: meta ?? {},
    thresholds: { timings: TIMINGS, desktop: DESKTOP_TIMINGS, desktopDevices: [...DESKTOP_DEVICES], categoryBands: CATEGORY_BANDS },
    // The measured spread of the same page between runs of the same code, as [p75, p95]. A reader
    // comparing two of these files should not treat a delta inside p75 as a change.
    noise: payload.noise,
    baseline: payload.baseline,
    caveats: [
      'Lighthouse columns (perf, a11y, bp, seo, lcp, fcp, tbt, si, clsLab) are lab data under a simulated slow phone: 4x CPU slowdown, 150 ms RTT, 1638.4 kbps, cold cache, one navigation.',
      'Journey columns (inp, cls, ttfb, interactions, clsShifts, longFrames) are this machine, unthrottled and warm, measured while Chrome (driven by puppeteer-core) loaded the page, scrolled it and clicked once.',
      `inp comes from a generic ${survey.brand.click}, not a real visitor's interaction. The rows in this file were collected with an Event Timing durationThreshold of ` +
        [...new Set(all.map((row) => row.inpFloor))].sort((a, b) => a - b).join(' / ') +
        ` ms (the collector now uses ${EVENT_FLOOR_MS} ms, Chromium's floor; durations are quantised to 8 ms), so a row with no INP means the click answered faster than that row's floor - \`inpNote\` on the row says which, and \`inpFloor\` says what the row was measured against.`,
      'cls is the whole journey including the part after scrolling; clsLab is Lighthouse single-navigation CLS. They can disagree, and that split is informative.',
      'Attribution (clsAt, clsStage, clsWhen, clsPhase, clsWhy, inpCause) is observational evidence ranked by likely cause, not a measurement. clsNear records the gap to every candidate.',
      'inp counts only entries Chromium marked as an interaction (a shared interactionId), so hover and pointer-move events are not in it; interactions is that distinct count.',
      `Traces are recorded on every journey and kept only where journey INP > ${survey.trace.inpMs} ms or journey CLS > ${survey.trace.cls}. A kept file is Chrome trace JSON, roughly 2-9 MB per journey on this machine; Chrome gzips the stream, so about a fifteenth of that crossed CDP. Open a kept trace in Chrome DevTools > Performance.`,
      'checks are the failing accessibility / best-practice / SEO audits, named, with up to three blamed elements. They have no ms or KB: Lighthouse prices performance work and only counts these.',
      `Comparing two runs needs noise floors - how far a number moves between runs of unchanged code - and each device is judged by its own: ${Object.entries(payload.noise ?? {}).map(([device, n]) => `${device}: ${n.text}`).join('; ')}. A metric with no floor is labelled "unknown" rather than judged.`,
      'Nothing here is CrUX field data, and no measured number can fail the run: the survey measures, the dashboard judges.',
    ],
    files: {
      dashboard: 'dashboard.html',
      journeyRows: 'data/vitals/<device>__<page>.json',
      auditRows: 'data/audit/<device>__<page>.json',
      lighthouseReports: 'reports/',
      thumbnails: 'shots/',
      chromeTraces: 'traces/',
    },
    summary: payload.summary,
    rows: all,
  }
}

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char])

/**
 * The page: summary first, detail on demand. Four views behind one menu (Overview, Issues, Pages,
 * Compare), a drawer that opens one row in full, and the reading notes behind a "How to read" button.
 *
 * Only the comparison section is built here on the server; everything else is drawn by the inline
 * script from the same `payload`, so the file stays one self-contained, offline HTML page.
 */
function render(payload) {
  const s = payload.summary
  const minutes = payload.durationMs ? (payload.durationMs / 60000).toFixed(1) : 'n/a'
  const ranAt = payload.startedAt ? new Date(payload.startedAt) : new Date(payload.generatedAt)
  const ranLabel = Number.isNaN(ranAt.getTime())
    ? 'unknown date'
    : ranAt.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

  const t = s.traces
  // Rows written before the CDP byte counter existed carry no wire total, so it can legitimately be
  // zero for a run that did move traces - say nothing rather than report zero bytes.
  const wire = t.wireBytes ? `, ${fmtBytes(t.wireBytes)} read back over CDP (Chrome gzips the stream)` : ''
  const traceNote = t.recorded
    ? `<b>${t.kept} trace(s) kept</b> · ${fmtBytes(t.bytes)} on ${t.pages} of ${s.pages} pages, from ${t.recorded} journeys recorded
       · ${fmtBytes(t.capturedBytes)} of trace in all${wire}. ${esc(t.openWith)}.`
    : `No Chrome traces were recorded in this run (\`${survey.envPrefix}_SURVEY_TRACE=0\`).`

  // Rows written before `helpers/audit.ts` collected failed checks have to say so, instead of showing
  // an empty list that reads like a clean bill of health.
  const agedNote = s.checksAgedRows
    ? `<p class="note-box"><b>${s.checksAgedRows} of ${s.rows} rows carry no failed-check data.</b> Their Lighthouse JSON was written before the <code>checks</code> field existed, so an empty list there means <i>not recorded</i>, never <i>nothing failed</i>. Re-running the survey collects it; <code>sitesweep baseline --backfill-live</code> rebuilds it from the reports already on disk without measuring anything.</p>`
    : ''

  // --- the pinned-baseline comparison ----------------------------------------------------------

  const c = s.comparison
  const fmtValue = (key, value) => {
    if (value === null || value === undefined) return 'n/a'
    if (key === 'cls' || key === 'clsLab') return Number(value).toFixed(3)
    if (['perf', 'a11y', 'bp', 'seo'].includes(key)) return String(Math.round(value))
    return Number(value).toLocaleString('en-US')
  }
  /**
   * The floors every colour in the comparison is judged against, printed next to the colours. A delta
   * of 300 ms on lab LCP looks like progress and is nothing: unchanged code moved 259 ms between runs
   * at p75.
   */
  const noiseLine = (floors) => Object.entries(floors)
    .filter(([, floor]) => Array.isArray(floor))
    .map(([key, floor]) => `<li><b>${esc(METRIC_LABELS[key] ?? key)}</b> ${floor[0] === 0 ? 'did not move at all' : `p75 ${fmtValue(key, floor[0])} · p95 ${fmtValue(key, floor[1])}`}</li>`)
    .join('')
  const noiseByDevice = Object.entries(payload.noise ?? {})
  const compareBody = c
    ? (() => {
        const head = `<p class="lede">Against the baseline captured <b>${esc(c.capturedAt ?? 'unknown')}</b> · ${c.rowsMatched} of ${c.rowsTotal} rows matched by page and device · source run ${esc(c.sourceRun?.startedAt ?? 'unknown')}.</p>` +
          (c.scope?.baselineRowsLeftOut ? `<p class="note-box small">Partial run: ${esc(scopeText(c.scope))}.</p>` : '')
        const noise = `<details class="fold"><summary>How big must a change be to count? (measured noise)</summary>
          <p>Each device is judged by its own floors - a simulated slow phone wobbles far more than a desktop. A change inside these numbers is not progress:</p>
          ${noiseByDevice.map(([device, n]) => `<h4>${esc(device)}</h4><p class="muted small">${esc(n.text)}</p><ul class="noise">${noiseLine(n.floors)}</ul>`).join('')}
          <p>${(() => {
            const missing = [...new Set(noiseByDevice.flatMap(([, n]) => Object.keys(n.floors).filter((key) => !Array.isArray(n.floors[key]))))].map((key) => METRIC_LABELS[key] ?? key)
            return missing.length
              ? `${esc(missing.join(', '))} ${missing.length === 1 ? 'has' : 'have'} no measured floor, so a change there is labelled <span class="lv unknown">noise unmeasured</span> instead of coloured - run <code>sitesweep noise</code> to measure ${missing.length === 1 ? 'it' : 'them'}. `
              : ''
          })()}A row missing a number on either side is left out of that metric's count, so the Rows column shows how much of the run was actually comparable.</p>
          <p><b>Never counted, whatever the floors say</b> (${USER_SET_MIN ? 'minimums partly set in the config' : 'sitesweep defaults - change them with <code>noise: { minChange: { lcp: 20 } }</code>'}): ${minChangeText()}.</p>
          <p><b>Better / Worse</b> count only real changes, past the p95 floor. <b>Maybe</b> is a move between the p75 and p95 floors - run again before believing it. <b>Within noise</b> moved, but no more than unchanged code does. <b>Band flips</b> counts pages whose result crossed one of Google's colour lines (good / needs improvement / poor, or 90 / 50 for scores) - that says how good the page is now, not whether the change is real.</p>
        </details>`
        const largest = (m) => {
          if (m.best || m.worst) {
            return [m.best ? `best ${esc(m.best.pathname)} [${esc(m.best.device)}] ${fmtValue(m.key, m.best.from)} &rarr; ${fmtValue(m.key, m.best.to)}` : '', m.worst ? `worst ${esc(m.worst.pathname)} [${esc(m.worst.device)}] ${fmtValue(m.key, m.worst.from)} &rarr; ${fmtValue(m.key, m.worst.to)}` : '']
              .filter(Boolean)
              .join('<br>')
          }
          if (!m.rows) return '<span class="muted">no numbers to compare</span>'
          return `<span class="muted">${m.same === m.rows ? 'no change' : 'no real change'}</span>`
        }
        const table = `<div class="tablewrap"><table class="cmp"><thead><tr><th>Metric</th><th class="r">Rows</th><th class="r">Better</th><th class="r">Worse</th><th class="r">Maybe</th><th class="r">Within noise</th><th class="r">Band flips</th><th>Largest real move</th></tr></thead><tbody>${c.metrics
          .map(
            (m) => `<tr>
          <td><b>${esc(m.label)}</b></td>
          <td class="r">${m.rows}</td>
          <td class="r up">${m.better}</td>
          <td class="r down">${m.worse}</td>
          <td class="r">${m.maybe}</td>
          <td class="r">${m.withinNoise}</td>
          <td class="r">${m.bandFlips}</td>
          <td class="small">${largest(m)}${m.unmeasured ? `<span class="muted"> (${m.unmeasured} rows with noise unmeasured)</span>` : ''}</td>
        </tr>`,
          )
          .join('')}</tbody></table></div>`
        const checks = c.checksComparable
          ? (() => {
              const line = (check, note, cls) => `<li><span class="lv ${cls}">${note}</span> <b>${esc(check.title)}</b> <code>${esc(check.id)}</code> <span class="muted">${check.before} &rarr; ${check.after} pages</span></li>`
              const items = [
                ...c.checks.filter((x) => x.status === 'gone').map((x) => line(x, 'fixed', 'signal')),
                ...c.checks.filter((x) => x.status === 'fewer').map((x) => line(x, 'partly fixed', 'signal')),
                ...c.checks.filter((x) => x.status === 'more').map((x) => line(x, 'worse', 'possible')),
                ...c.checks.filter((x) => x.status === 'new').map((x) => line(x, 'new failure', 'possible')),
              ].join('')
              const scope = `<p class="muted small">Counted on the ${c.checkPages} ${c.checkPages === 1 ? 'page' : 'pages'} in both runs${c.pagesAdded.length ? ` - the ${c.pagesAdded.length} new ${c.pagesAdded.length === 1 ? 'page is' : 'pages are'} not compared, the baseline never measured ${c.pagesAdded.length === 1 ? 'it' : 'them'}` : ''}.</p>`
              return (items ? `<ul class="plain">${items}</ul>` : `<p class="muted">No change. Every failed check is on the same pages as in the baseline. a11y, bp and seo scores moved by zero between runs of unchanged code, so a change here is never noise.</p>`) + scope
            })()
          : `<p class="muted">The failed-check comparison is unavailable: ${c.rowsWithoutCheckData} of ${c.rowsTotal} rows in this run and ${c.baselineRowsWithoutCheckData} baseline rows carry no <code>checks</code> field. Re-run the survey to collect them.</p>`
        const pageList = (list) => (list.length ? list.map((p) => `<code>${esc(p.pathname)}</code> <span class="chip">${esc(p.device)}</span>`).join(' ') : '<span class="muted">none</span>')
        const pages = `<p>Only in this run: ${pageList(c.pagesAdded)}</p><p>Only in the baseline: ${pageList(c.pagesRemoved)}</p>`
        return `${head}${noise}<h3>Per metric</h3>${table}
          <div class="two"><div class="panel"><h3>Failed checks that changed</h3>${checks}</div><div class="panel"><h3>Which pages the survey found</h3>${pages}</div></div>
          <p class="muted small">Per-page changes are in each page's detail panel (Pages &rarr; click a row) and in the Change column.</p>`
      })()
    : `<div class="empty"><h3>Nothing to compare yet</h3><p>This is the first run, so there is no "before". Change your code and run sitesweep again: this run is kept as the "before" automatically, and this tab then shows what really changed, page by page.</p><p class="muted small">To choose which run is the "before" yourself, run <code>npx sitesweep baseline</code> right after it. It is kept in <code>${esc(survey.output.baseline)}/</code> until you pin another with <code>npx sitesweep baseline --force</code>.</p></div>`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(survey.brand.title)}</title>
<style>
  :root { color-scheme: light;
    --bg: #f4f5f7; --surface: #ffffff; --surface-2: #f8f9fb; --line: #e2e6eb; --line-2: #cfd5dd;
    --fg: #14181f; --muted: #5b6574; --accent: #2f5bd3; --accent-bg: #e8eefc;
    --good: #0b7a35; --good-bg: #e3f5ea; --good-bar: #0aac23;
    --warn: #8a5300; --warn-bg: #fdf0d5; --warn-bar: #fbb315;
    --bad: #b3141f; --bad-bg: #fde2e2; --bad-bar: #dc3c3d;
    --na: #6b7480; --na-bg: #eef0f3; --na-bar: #cdd3da;
    --shadow: 0 1px 2px rgba(16,24,40,.06), 0 1px 3px rgba(16,24,40,.08); }
  @media (prefers-color-scheme: dark) {
    :root { color-scheme: dark;
      --bg: #101317; --surface: #191d23; --surface-2: #1f242b; --line: #2b313a; --line-2: #3a414c;
      --fg: #e8ebef; --muted: #9aa4b2; --accent: #8fb0ff; --accent-bg: #1f2a44;
      --good: #6fd38a; --good-bg: #12301d; --good-bar: #0aac23;
      --warn: #f5c060; --warn-bg: #3a2a0c; --warn-bar: #fbb315;
      --bad: #ff8a8a; --bad-bg: #3d1517; --bad-bar: #dc3c3d;
      --na: #9aa4b2; --na-bg: #262b33; --na-bar: #474f5a;
      --shadow: none; }
  }
  * { box-sizing: border-box; }
  html { scroll-padding-top: 120px; }
  body { margin: 0; font: 14px/1.5 ui-sans-serif, system-ui, "Segoe UI", Roboto, sans-serif; color: var(--fg); background: var(--bg); }
  a { color: var(--accent); }
  code { font-family: ui-monospace, "Cascadia Code", Consolas, monospace; font-size: 12px; }
  h2 { font-size: 18px; margin: 0 0 4px; }
  h3 { font-size: 14px; margin: 18px 0 8px; }
  .muted { color: var(--muted); }
  .small { font-size: 12px; }
  .lede { color: var(--muted); margin: 0 0 16px; }
  .wrap { max-width: 1440px; margin: 0 auto; padding: 0 24px; }

  /* top bar */
  .top { position: sticky; top: 0; z-index: 20; background: var(--surface); border-bottom: 1px solid var(--line); }
  .top .wrap { display: flex; align-items: center; gap: 24px; min-height: 60px; flex-wrap: wrap; }
  .brand { display: flex; flex-direction: column; line-height: 1.25; padding: 8px 0; }
  .brand b { font-size: 16px; }
  .brand span { font-size: 12px; color: var(--muted); }
  nav.views { display: flex; gap: 2px; flex: 1; }
  nav.views a { text-decoration: none; color: var(--muted); font-weight: 600; padding: 19px 12px 17px; border-bottom: 3px solid transparent; }
  nav.views a:hover { color: var(--fg); }
  nav.views a[aria-current="page"] { color: var(--fg); border-bottom-color: var(--accent); }
  nav.views .badge { display: inline-block; min-width: 20px; padding: 0 6px; margin-left: 4px; border-radius: 999px; background: var(--bad-bg); color: var(--bad); font-size: 11px; text-align: center; }
  button.ghost { font: inherit; font-weight: 600; color: var(--fg); background: var(--surface-2); border: 1px solid var(--line); border-radius: 8px; padding: 6px 12px; cursor: pointer; }
  button.ghost:hover { border-color: var(--line-2); }

  main { padding: 24px 0 60px; }
  .view[hidden] { display: none; }
  .view-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 16px; }

  /* segmented device switch */
  .seg { display: inline-flex; background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 3px; }
  .seg button { font: inherit; border: 0; background: transparent; color: var(--muted); padding: 5px 14px; border-radius: 7px; cursor: pointer; font-weight: 600; }
  .seg button[aria-pressed="true"] { background: var(--fg); color: var(--surface); }

  /* cards */
  .grid { display: grid; gap: 14px; }
  .kpis { grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); }
  .scores { grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); margin-top: 14px; }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 16px 18px; box-shadow: var(--shadow); }
  .kpi-top { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .kpi-name { font-weight: 700; font-size: 15px; }
  .kpi-long { color: var(--muted); font-size: 12px; }
  .kpi-src { font-size: 11px; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 1px 8px; white-space: nowrap; }
  .kpi-value { display: flex; align-items: center; gap: 10px; margin: 10px 0 2px; }
  .kpi-value b { font-size: 30px; line-height: 1.1; font-variant-numeric: tabular-nums; }
  .kpi-what { font-size: 12px; color: var(--muted); margin: 0 0 12px; }
  .pass { font-size: 13px; margin-top: 8px; }
  .pass b { font-size: 15px; }
  .segbar { display: flex; gap: 2px; height: 8px; margin-top: 4px; }
  .segbar span { border-radius: 4px; min-width: 2px; }
  .segbar .good { background: var(--good-bar); } .segbar .warn { background: var(--warn-bar); }
  .segbar .bad { background: var(--bad-bar); } .segbar .na { background: var(--na-bar); }
  .seglegend { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; color: var(--muted); margin-top: 6px; }
  .score-row { display: flex; align-items: baseline; justify-content: space-between; }
  .score-row b { font-size: 26px; font-variant-numeric: tabular-nums; }

  /* status chips: colour always travels with an icon and a word */
  .st { display: inline-flex; align-items: center; gap: 4px; font-size: 12px; font-weight: 700; border-radius: 999px; padding: 1px 9px; white-space: nowrap; }
  .st.good { background: var(--good-bg); color: var(--good); }
  .st.warn { background: var(--warn-bg); color: var(--warn); }
  .st.bad { background: var(--bad-bg); color: var(--bad); }
  .st.na { background: var(--na-bg); color: var(--na); }
  .ic { font-size: 11px; }
  .ic.good { color: var(--good); } .ic.warn { color: var(--warn); } .ic.bad { color: var(--bad); } .ic.na { color: var(--na); }
  .chip { display: inline-block; font-size: 11px; color: var(--muted); border: 1px solid var(--line); border-radius: 999px; padding: 0 7px; white-space: nowrap; background: var(--surface); }

  .two { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 14px; margin-top: 14px; }
  .panel { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 4px 18px 14px; box-shadow: var(--shadow); }
  .panel-head { display: flex; justify-content: space-between; align-items: baseline; }
  .panel-head a { font-size: 13px; font-weight: 600; text-decoration: none; }
  ul.plain { list-style: none; margin: 0; padding: 0; }
  ul.plain li { padding: 8px 0; border-top: 1px solid var(--line); }
  ul.plain li:first-child { border-top: 0; }
  .click { cursor: pointer; }
  .click:hover { background: var(--surface-2); }
  .li-row { display: flex; gap: 10px; align-items: flex-start; }
  .li-row .grow { flex: 1; min-width: 0; }
  .li-sub { font-size: 12px; color: var(--muted); }

  /* by-device table + compare table */
  table { border-collapse: collapse; width: 100%; }
  th, td { padding: 7px 10px; text-align: left; border-bottom: 1px solid var(--line); vertical-align: middle; }
  th { font-size: 12px; color: var(--muted); font-weight: 600; white-space: nowrap; background: var(--surface-2); }
  td.r, th.r { text-align: right; font-variant-numeric: tabular-nums; }
  td.up { color: var(--good); font-weight: 700; } td.down { color: var(--bad); font-weight: 700; }
  .tablewrap { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; overflow: auto; box-shadow: var(--shadow); }
  .v { font-variant-numeric: tabular-nums; font-weight: 700; white-space: nowrap; border-radius: 6px; padding: 2px 7px; display: inline-block; min-width: 54px; text-align: right; }
  .v.good { background: var(--good-bg); color: var(--good); }
  .v.warn { background: var(--warn-bg); color: var(--warn); }
  .v.bad { background: var(--bad-bg); color: var(--bad); }
  .v.na { background: transparent; color: var(--na); font-weight: 500; }

  /* issues */
  .filters { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; }
  .filters select, .filters input[type="search"] { font: inherit; padding: 6px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); color: var(--fg); }
  .filters label { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: var(--muted); }
  .group-title { font-size: 12px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 22px 0 8px; }
  details.issue { background: var(--surface); border: 1px solid var(--line); border-left: 4px solid var(--na-bar); border-radius: 10px; margin-bottom: 8px; box-shadow: var(--shadow); }
  details.issue.bad { border-left-color: var(--bad-bar); }
  details.issue.warn { border-left-color: var(--warn-bar); }
  details.issue summary { list-style: none; display: grid; grid-template-columns: 22px 1fr auto auto; gap: 4px 14px; align-items: center; padding: 12px 16px; cursor: pointer; }
  details.issue summary::-webkit-details-marker { display: none; }
  details.issue summary .t { font-weight: 700; }
  details.issue summary .m { grid-column: 2; font-size: 12.5px; color: var(--muted); }
  details.issue .count { text-align: right; white-space: nowrap; }
  details.issue .count b { font-size: 18px; }
  details.issue .devs { display: flex; gap: 4px; justify-content: flex-end; flex-wrap: wrap; max-width: 260px; }
  details.issue[open] summary { border-bottom: 1px solid var(--line); }
  .issue-body { padding: 12px 16px 14px 52px; }
  .issue-body .ex { font-size: 13px; margin: 0 0 10px; }
  .affected { max-height: 320px; overflow: auto; border: 1px solid var(--line); border-radius: 8px; }
  .affected table td, .affected table th { padding: 5px 10px; font-size: 13px; }

  /* pages table */
  .pages-table thead th { position: sticky; top: 0; z-index: 2; cursor: pointer; user-select: none; }
  .pages-table thead th[aria-sort="descending"]::after { content: " \\25BC"; color: var(--accent); }
  .pages-table thead th[aria-sort="ascending"]::after { content: " \\25B2"; color: var(--accent); }
  .pages-table tbody tr { cursor: pointer; }
  .pages-table tbody tr:hover, .pages-table tbody tr:focus { background: var(--surface-2); outline: none; }
  .pages-table .pg { display: flex; align-items: center; gap: 10px; min-width: 260px; }
  .pages-table img { width: 56px; height: 40px; object-fit: cover; object-position: top; border-radius: 4px; border: 1px solid var(--line); background: var(--surface-2); flex: none; }
  .pages-table .pg-t { font-size: 12px; color: var(--muted); max-width: 260px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .tablewrap.tall { max-height: calc(100vh - 210px); }
  .risk { font-weight: 700; font-variant-numeric: tabular-nums; }
  .delta-cell { font-size: 12px; white-space: nowrap; }
  .delta-cell .better { color: var(--good); font-weight: 700; } .delta-cell .worse { color: var(--bad); font-weight: 700; }

  /* drawer */
  .scrim { position: fixed; inset: 0; background: rgba(10,14,20,.35); z-index: 40; }
  .drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(640px, 100vw); background: var(--surface); z-index: 50; border-left: 1px solid var(--line); overflow: auto; box-shadow: -8px 0 24px rgba(0,0,0,.12); }
  .scrim[hidden], .drawer[hidden] { display: none; }
  .d-head { position: sticky; top: 0; background: var(--surface); border-bottom: 1px solid var(--line); padding: 14px 20px; display: flex; gap: 10px; align-items: flex-start; z-index: 1; }
  .d-head .grow { flex: 1; min-width: 0; }
  .d-head code { font-size: 15px; font-weight: 700; word-break: break-all; }
  .d-body { padding: 4px 20px 30px; }
  .d-shot { width: 100%; max-height: 260px; object-fit: cover; object-position: top; border: 1px solid var(--line); border-radius: 8px; margin-top: 14px; background: var(--surface-2); }
  .d-links { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .d-links a { font-size: 13px; font-weight: 600; text-decoration: none; border: 1px solid var(--line); border-radius: 8px; padding: 4px 10px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 8px; }
  .tile { border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; }
  .tile > span { display: block; font-size: 11px; color: var(--muted); }
  .tile > div { margin-top: 2px; }
  .tile .st { font-size: 11px; padding: 0 7px; white-space: normal; }
  .tile b { font-size: 17px; font-variant-numeric: tabular-nums; }
  .tile.good { border-color: var(--good-bar); } .tile.warn { border-color: var(--warn-bar); } .tile.bad { border-color: var(--bad-bar); }
  .kv { display: grid; grid-template-columns: 130px 1fr; gap: 4px 12px; font-size: 13px; }
  .kv dt { color: var(--muted); } .kv dd { margin: 0; word-break: break-word; }
  .lv { display: inline-block; font-size: 11px; border-radius: 4px; padding: 0 6px; font-weight: 700; white-space: nowrap; }
  .lv.signal { background: var(--accent-bg); color: var(--accent); }
  .lv.possible { background: var(--warn-bg); color: var(--warn); }
  .lv.noise, .lv.same { background: var(--na-bg); color: var(--na); }
  .lv.unknown { background: var(--na-bg); color: var(--na); border: 1px dashed var(--line-2); }
  .els code { display: block; margin: 2px 0; color: var(--muted); word-break: break-all; }

  /* help dialog + folds */
  dialog { border: 1px solid var(--line); border-radius: 14px; padding: 0; width: min(760px, 94vw); background: var(--surface); color: var(--fg); }
  dialog::backdrop { background: rgba(10,14,20,.4); }
  .dlg-head { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; border-bottom: 1px solid var(--line); position: sticky; top: 0; background: var(--surface); }
  .dlg-body { padding: 4px 20px 20px; }
  .dlg-body p { margin: 10px 0; }
  details.fold { background: var(--surface); border: 1px solid var(--line); border-radius: 10px; padding: 8px 14px; margin: 0 0 14px; }
  details.fold summary { cursor: pointer; font-weight: 600; }
  ul.noise { columns: 2; font-size: 13px; }
  .note-box { background: var(--warn-bg); color: var(--fg); border-radius: 10px; padding: 10px 14px; }
  .empty { background: var(--surface); border: 1px dashed var(--line-2); border-radius: 12px; padding: 18px 22px; }
  .legend-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  @media (max-width: 720px) {
    .wrap { padding: 0 14px; }
    nav.views { order: 3; width: 100%; overflow-x: auto; }
    nav.views a { padding: 10px 10px 8px; }
    .two { grid-template-columns: 1fr; }
    details.issue summary { grid-template-columns: 22px 1fr; }
    details.issue .count, details.issue .devs { grid-column: 2; justify-content: flex-start; text-align: left; }
    .issue-body { padding-left: 16px; }
  }
</style>
</head>
<body>
<header class="top">
  <div class="wrap">
    <div class="brand"><b>${esc(survey.brand.label)}</b><span>${esc(payload.baseURL)} · ${s.pages} pages × ${payload.devices.length} devices · ${esc(ranLabel)} · ${minutes} min</span></div>
    <nav class="views" aria-label="Views">
      <a href="#overview" data-view="overview">Overview</a>
      <a href="#issues" data-view="issues">Issues <span class="badge" id="issue-count"></span></a>
      <a href="#pages" data-view="pages">Pages</a>
      <a href="#compare" data-view="compare">Compare</a>
    </nav>
    <button class="ghost" id="help-open" type="button">&#9432; How to read</button>
  </div>
</header>

<main class="wrap">
  <section class="view" id="v-overview" aria-label="Overview">
    <div class="view-head">
      <div><h2>Core Web Vitals</h2><p class="lede">Share of measured rows inside Google's good targets. Big number = 75th percentile of these lab and journey measurements - not CrUX field data from real visitors.</p></div>
      <div class="seg" id="ov-device" role="group" aria-label="Device"></div>
    </div>
    <div class="grid kpis" id="ov-kpis"></div>
    <div class="grid scores" id="ov-scores"></div>
    <div class="two">
      <div class="panel"><div class="panel-head"><h3>Top issues</h3><a href="#issues">All issues &rarr;</a></div><ul class="plain" id="ov-issues"></ul></div>
      <div class="panel"><div class="panel-head"><h3>Worst pages</h3><a href="#pages">All pages &rarr;</a></div><ul class="plain" id="ov-worst"></ul></div>
    </div>
    <h3>By device</h3>
    <div class="tablewrap" id="ov-devices"></div>
  </section>

  <section class="view" id="v-issues" aria-label="Issues" hidden>
    <div class="view-head">
      <div><h2>Issues</h2><p class="lede">Every problem once, with how many pages it hits. Open one to see where it happens and click a page for its details.</p></div>
      <div class="seg" id="is-device" role="group" aria-label="Device"></div>
    </div>
    ${agedNote}
    <div id="issues-list"></div>
  </section>

  <section class="view" id="v-pages" aria-label="Pages" hidden>
    <div class="view-head">
      <div><h2>Pages</h2><p class="lede">One row per page per device. Click a column to sort, click a row for the full detail.</p></div>
    </div>
    <div class="filters">
      <select id="f-device" aria-label="Device"><option value="">All devices</option>${payload.devices.map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('')}</select>
      <select id="f-type" aria-label="Page type"><option value="">All page types</option>${['home', 'catalog', 'product', 'static'].map((x) => `<option value="${x}">${x}</option>`).join('')}</select>
      <input type="search" id="f-text" placeholder="Search /products/..." aria-label="Search pages">
      <label><input type="checkbox" id="f-failing"> Only pages failing a Core Web Vital</label>
      <span class="muted small" id="f-count"></span>
    </div>
    <div class="tablewrap tall"><table class="pages-table" id="pages-table"><thead></thead><tbody></tbody></table></div>
  </section>

  <section class="view" id="v-compare" aria-label="Compare" hidden>
    <div class="view-head"><div><h2>Compare with baseline</h2></div></div>
    ${compareBody}
  </section>
</main>

<div class="scrim" id="scrim" hidden></div>
<aside class="drawer" id="drawer" hidden aria-label="Page detail" role="dialog" aria-modal="true">
  <div class="d-head">
    <div class="grow" id="d-title"></div>
    <button class="ghost" type="button" id="d-prev" title="Previous row (k)">&#8249;</button>
    <button class="ghost" type="button" id="d-next" title="Next row (j)">&#8250;</button>
    <button class="ghost" type="button" id="d-close" title="Close (Esc)">&#10005;</button>
  </div>
  <div class="d-body" id="d-body"></div>
</aside>

<dialog id="help">
  <div class="dlg-head"><b>How to read this dashboard</b><button class="ghost" type="button" id="help-close">Close</button></div>
  <div class="dlg-body">
    <h3>Two kinds of numbers</h3>
    <p><b>Lab (Lighthouse):</b> LCP, CLS lab, FCP, TBT, Speed Index and the four scores. Measured under a <b>simulated slow phone</b>: Moto G Power class CPU (4x slowdown), 150&nbsp;ms RTT and 1.6&nbsp;Mbps, cold cache, one navigation - not what a visitor on your machine experienced. Tablet rows use a tablet viewport with Lighthouse's mobile emulation (Lighthouse has only mobile and desktop presets).</p>
    <p><b>Journey (Chrome):</b> INP, CLS after scrolling and TTFB. <b>This machine, unthrottled, warm</b>, measured while a real browser scrolled the page and clicked. The click is a <b>generic ${esc(survey.brand.click)}, not a real visitor's interaction</b>, so INP here is a floor, not a field measurement.</p>
    <p>Neither is CrUX field data from real visitors. That comes from Google Search Console once the site is live.</p>
    <h3>Colours</h3>
    <div class="legend-row"><span class="st good">&#10003; Good</span><span class="st warn">&#9650; Needs improvement</span><span class="st bad">&#10005; Poor</span><span class="st na">&ndash; Not measured</span></div>
    <p class="small muted">${esc(targetsText())}</p>
    <h3>Why columns (attribution)</h3>
    <p>"Why the layout moved" comes from the collector watching the page while the journey ran: it notes every image that loaded, webfont that applied, block of nodes that was inserted and scroll sample, then attaches the most likely one to each shift. "Slowest interaction" names what the Long Animation Frames recorded. Both are evidence ranked by cause, not measurements.</p>
    <h3>Chrome traces</h3>
    <p>${traceNote}</p>
    <h3>Risk</h3>
    <p>One sortable number per row: each metric in the poor band adds 2, each in needs-improvement adds 1 (both CLS figures and the four scores included). It only orders the table.</p>
    <h3>Files</h3>
    <p>Reproduce with <code>sitesweep</code> (<code>--tablet</code>, <code>--desktop</code> or <code>--all</code>). Re-draw this page without measuring: <code>sitesweep dashboard</code>. Every number here, plus the full attribution, is in <code>survey-results.json</code> beside this file. Lighthouse reports are in <code>reports/</code>, raw rows in <code>data/</code>, traces in <code>traces/</code>. This folder is git-ignored.</p>
  </div>
</dialog>

<script>
const DATA = ${JSON.stringify(payload).replace(/</g, '\\u003c')};
const TH = DATA.thresholds;
const TH_DESKTOP = DATA.desktopThresholds || {};
const DESKTOP_DEVICES = DATA.desktopDevices || [];
const ROWS = DATA.rows;
ROWS.forEach(function (r, i) { r._i = i; });
const PAGE_TOTAL = DATA.summary.pages;
const DEVICES = DATA.devices;

const esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
const $ = function (id) { return document.getElementById(id); };
const BAND = {
  good: { icon: '&#10003;', word: 'Good' },
  warn: { icon: '&#9650;', word: 'Needs improvement' },
  bad: { icon: '&#10005;', word: 'Poor' },
  na: { icon: '&ndash;', word: 'Not measured' },
};
const SCORE_KEYS = ['perf', 'a11y', 'bp', 'seo'];
// Which threshold table each row field is graded against.
const TH_OF = { lcp: 'lcp', fcp: 'fcp', tbt: 'tbt', si: 'si', inp: 'inp', ttfb: 'ttfb', cls: 'cls', clsLab: 'cls' };
const LABEL = { lcp: 'LCP', clsLab: 'CLS lab', cls: 'CLS scroll', inp: 'INP', ttfb: 'TTFB', fcp: 'FCP', tbt: 'TBT', si: 'Speed Index', perf: 'Perf', a11y: 'A11y', bp: 'BP', seo: 'SEO' };
const CWV_KEYS = ['lcp', 'clsLab', 'cls', 'inp', 'ttfb'];

function isNum(v) { return typeof v === 'number' && !Number.isNaN(v); }
function grade(key, v, device) {
  if (!isNum(v)) return 'na';
  if (SCORE_KEYS.indexOf(key) >= 0) return v >= 90 ? 'good' : v >= 50 ? 'warn' : 'bad';
  // A desktop-preset device is graded on Lighthouse's stricter desktop lab targets where there are some.
  const t = (DESKTOP_DEVICES.indexOf(device) >= 0 && TH_DESKTOP[TH_OF[key]]) || TH[TH_OF[key]];
  if (!t) return 'na';
  return v <= t[0] ? 'good' : v <= t[1] ? 'warn' : 'bad';
}
function fmt(key, v) {
  if (!isNum(v)) return 'n/a';
  if (key === 'cls' || key === 'clsLab') return v.toFixed(3);
  if (SCORE_KEYS.indexOf(key) >= 0) return String(Math.round(v));
  if (v >= 1000) return (v / 1000).toFixed(2) + ' s';
  return Math.round(v) + ' ms';
}
function chip(band) { return '<span class="st ' + band + '"><span aria-hidden="true">' + BAND[band].icon + '</span>' + BAND[band].word + '</span>'; }
function val(key, v, row) {
  const g = grade(key, v, row && row.device);
  const lab = ['lcp', 'clsLab', 'fcp', 'tbt', 'si'].indexOf(key) >= 0 && row && row.emulationLabel ? ' - ' + row.emulationLabel : '';
  return '<span class="v ' + g + '" title="' + esc(BAND[g].word + lab) + '">' + fmt(key, v) + '</span>';
}
function p75(values) {
  const list = values.filter(isNum).sort(function (a, b) { return a - b; });
  if (!list.length) return null;
  return list[Math.max(0, Math.ceil(list.length * 0.75) - 1)];
}
function avg(values) {
  const list = values.filter(isNum);
  return list.length ? Math.round(list.reduce(function (a, b) { return a + b; }, 0) / list.length) : null;
}
function rowsFor(device) { return device ? ROWS.filter(function (r) { return r.device === device; }) : ROWS; }
function countBands(rows, key) {
  const c = { good: 0, warn: 0, bad: 0, na: 0 };
  rows.forEach(function (r) { c[grade(key, r[key], r.device)] += 1; });
  return c;
}
function segbar(c, total) {
  const part = function (band) { return c[band] ? '<span class="' + band + '" style="flex:' + c[band] + '"></span>' : ''; };
  const legend = ['good', 'warn', 'bad', 'na'].filter(function (b) { return c[b]; })
    .map(function (b) { return '<span><span class="ic ' + b + '" aria-hidden="true">' + BAND[b].icon + '</span> ' + c[b] + ' ' + BAND[b].word.toLowerCase() + '</span>'; }).join('');
  return '<div class="segbar" role="img" aria-label="' + c.good + ' good, ' + c.warn + ' needs improvement, ' + c.bad + ' poor, ' + c.na + ' not measured of ' + total + '">' +
    part('good') + part('warn') + part('bad') + part('na') + '</div><div class="seglegend">' + legend + '</div>';
}
// Mobile, tablet and desktop run under different throttling, so one pooled value has no honest grade.
const MIXED = '<span class="st na" title="Pools mobile, tablet and desktop, which run under different throttling - pick a device for a grade">Mixed devices - no grade</span>';
function unitWord(device) { return device ? 'pages' : 'page+device rows'; }
function deviceSwitch(el, current, onPick) {
  el.innerHTML = ['', ...DEVICES].map(function (d) {
    return '<button type="button" data-d="' + d + '" aria-pressed="' + (d === current) + '">' + (d ? d[0].toUpperCase() + d.slice(1) : 'All devices') + '</button>';
  }).join('');
  el.querySelectorAll('button').forEach(function (b) { b.onclick = function () { onPick(b.dataset.d); }; });
}
function shortEl(moved) {
  if (!moved) return 'an unnamed element';
  const m = String(moved).match(/^([a-z0-9-]+)[^"]*("[^"]*")?/i);
  if (!m) return moved;
  return '&lt;' + esc(m[1]) + '&gt;' + (m[2] ? ' ' + esc(m[2].replace(/^"|"$/g, '').slice(0, 48)) : '');
}

/* ---------------- issues: every problem once, with the rows it hits ---------------- */

const PHASE_TEXT = {
  image: 'An image finished loading and pushed the layout.',
  font: 'A webfont applied and the text reflowed.',
  content: 'Content was inserted with no space reserved for it.',
  scroll: 'Content arrived late while scrolling.',
  interaction: 'The layout changed right after the click.',
  loading: 'The page was still building its own layout.',
  unknown: 'Nothing measurable happened just before it.',
};
const GROUP_TITLES = { cwv: 'Core Web Vitals', checks: 'Accessibility, SEO and best-practice checks', speed: 'Speed opportunities (Lighthouse estimates)' };
function buildIssues() {
  const list = [];
  const bad = function (key) { return function (r) { const g = grade(key, r[key], r.device); return g === 'warn' || g === 'bad'; }; };
  const sevOf = function (rows, key) { return rows.some(function (r) { return grade(key, r[key], r.device) === 'bad'; }) ? 'bad' : 'warn'; };

  const lcp = ROWS.filter(bad('lcp'));
  if (lcp.length) list.push({ group: 'cwv', sev: sevOf(lcp, 'lcp'), key: 'lcp', rows: lcp,
    title: 'Main content appears slowly (LCP over 2.5 s)',
    means: 'Lab number on a simulated slow phone. Most common cause here: render-blocking CSS/JS - see Speed opportunities.' });

  // Journey CLS, one issue per element that moved: the footer moving on 45 pages is one fix.
  const byEl = new Map();
  ROWS.filter(bad('cls')).forEach(function (r) {
    const k = (r.moved || 'unnamed') + '|' + (r.clsPhase || 'unknown');
    if (!byEl.has(k)) byEl.set(k, []);
    byEl.get(k).push(r);
  });
  byEl.forEach(function (rows) {
    const worst = rows.slice().sort(function (a, b) { return b.cls - a.cls; })[0];
    list.push({ group: 'cwv', sev: sevOf(rows, 'cls'), key: 'cls', rows: rows,
      title: 'Layout shift: ' + shortEl(worst.moved) + ' moves', titleHtml: true,
      means: (PHASE_TEXT[worst.clsPhase] || '') + ' Measured over the whole visit including scrolling.',
      example: worst.clsWhy ? 'Worst: ' + worst.device + ' ' + worst.pathname + ' - ' + worst.clsWhy : null });
  });

  const labOnly = ROWS.filter(function (r) { return bad('clsLab')(r) && !bad('cls')(r); });
  if (labOnly.length) list.push({ group: 'cwv', sev: sevOf(labOnly, 'clsLab'), key: 'clsLab', rows: labOnly,
    title: 'Layout shift during load (Lighthouse only)',
    means: 'Lighthouse saw the shift on a cold, throttled load; the warm journey did not.' });

  const byScript = new Map();
  ROWS.filter(bad('inp')).forEach(function (r) {
    const k = r.inpCause || 'no long frame named';
    if (!byScript.has(k)) byScript.set(k, []);
    byScript.get(k).push(r);
  });
  byScript.forEach(function (rows, cause) {
    list.push({ group: 'cwv', sev: sevOf(rows, 'inp'), key: 'inp', rows: rows,
      title: 'Slow response to a click (INP over 200 ms)', means: 'Long Animation Frames blame: ' + cause });
  });

  const ttfb = ROWS.filter(bad('ttfb'));
  if (ttfb.length) list.push({ group: 'cwv', sev: sevOf(ttfb, 'ttfb'), key: 'ttfb', rows: ttfb,
    title: 'Slow server response (TTFB over 800 ms)', means: 'Measured on this machine, warm.' });

  const checks = new Map();
  ROWS.forEach(function (r) {
    (r.checks || []).forEach(function (c) {
      const k = c.category + '|' + c.id;
      if (!checks.has(k)) checks.set(k, { c: c, rows: [], els: new Set() });
      const e = checks.get(k);
      if (e.rows.indexOf(r) < 0) e.rows.push(r);
      (c.elements || []).forEach(function (x) { if (e.els.size < 4) e.els.add(x); });
    });
  });
  const CAT = { accessibility: 'Accessibility', 'best-practices': 'Best practices', seo: 'SEO' };
  checks.forEach(function (e) {
    list.push({ group: 'checks', sev: e.rows.some(function (r) { return r.checks.some(function (c) { return c.id === e.c.id && c.score < 0.5; }); }) ? 'bad' : 'warn',
      rows: e.rows, title: e.c.title.replace(/\\.$/, ''), tag: CAT[e.c.category] || e.c.category, code: e.c.id,
      means: e.c.displayValue || '', els: Array.from(e.els) });
  });

  // One issue per distinct message, so an error every page logs is one finding, not forty.
  const errs = new Map();
  ROWS.forEach(function (r) {
    (r.errors || []).forEach(function (e) {
      const k = e.kind + '|' + e.text;
      if (!errs.has(k)) errs.set(k, { e: e, rows: [], src: new Set() });
      const x = errs.get(k);
      if (x.rows.indexOf(r) < 0) x.rows.push(r);
      if (e.source && x.src.size < 4) x.src.add(e.source);
    });
  });
  errs.forEach(function (x) {
    list.push({ group: 'checks', sev: x.e.kind === 'exception' ? 'bad' : 'warn', rows: x.rows,
      title: (x.e.kind === 'exception' ? 'Uncaught error: ' : 'Console error: ') + (x.e.text.length > 140 ? x.e.text.slice(0, 140) + '...' : x.e.text),
      tag: 'Browser errors', code: x.e.kind,
      means: x.e.kind === 'exception' ? 'The page threw this and nothing caught it - something on the page may not work.' : 'Logged with console.error, or a resource that failed to load.',
      els: Array.from(x.src), elsLabel: 'Where it came from:' });
  });

  const fixes = new Map();
  ROWS.forEach(function (r) {
    (r.fixes || []).forEach(function (f) {
      if (!fixes.has(f.id)) fixes.set(f.id, { f: f, rows: [], ms: 0, kb: 0 });
      const e = fixes.get(f.id);
      e.rows.push(r); e.ms += f.ms || 0; e.kb += f.kb || 0;
    });
  });
  fixes.forEach(function (e) {
    const n = e.rows.length;
    const ms = Math.round(e.ms / n), kb = Math.round(e.kb / n);
    const save = [ms ? '~' + ms.toLocaleString('en-US') + ' ms' : '', kb ? '~' + kb.toLocaleString('en-US') + ' KB' : ''].filter(Boolean).join(' · ');
    list.push({ group: 'speed', sev: 'na', rows: e.rows, title: e.f.title, code: e.f.id,
      means: save ? 'Estimated saving per page: ' + save : 'No saving estimated - a diagnostic, not a priced fix.', fixText: true });
  });

  const order = { cwv: 0, checks: 1, speed: 2 };
  const sev = { bad: 0, warn: 1, na: 2 };
  list.forEach(function (i) { i.pages = new Set(i.rows.map(function (r) { return r.pathname; })).size; });
  return list.sort(function (a, b) { return order[a.group] - order[b.group] || sev[a.sev] - sev[b.sev] || b.pages - a.pages || b.rows.length - a.rows.length; });
}
const ISSUES = buildIssues();
$('issue-count').textContent = String(ISSUES.filter(function (i) { return i.group !== 'speed'; }).length);

function sevIcon(sev) { return '<span class="ic ' + sev + '" aria-label="' + BAND[sev].word + '">' + (sev === 'na' ? '&#9679;' : BAND[sev].icon) + '</span>'; }
function issueTitle(i) { return i.titleHtml ? i.title : esc(i.title); }
function devChips(rows) {
  return DEVICES.map(function (d) {
    const n = rows.filter(function (r) { return r.device === d; }).length;
    return n ? '<span class="chip">' + d + ' ' + n + '</span>' : '';
  }).join('');
}

/* ---------------- overview ---------------- */

const KPIS = [
  { key: 'lcp', name: 'LCP', long: 'Largest Contentful Paint', src: 'Lab', what: 'How long until the main content shows (simulated slow phone).' },
  { key: 'cls', name: 'CLS', long: 'Cumulative Layout Shift', src: 'Journey', what: 'How much the layout jumps, including after scrolling.' },
  { key: 'inp', name: 'INP', long: 'Interaction to Next Paint', src: 'Journey', what: ${JSON.stringify('How fast the page answers a click (' + survey.brand.click + ' - a floor).')} },
  { key: 'ttfb', name: 'TTFB', long: 'Time to First Byte', src: 'Journey', what: 'How fast the server answers (this machine, warm).' },
];
const SCORES = [
  { key: 'perf', name: 'Performance' }, { key: 'a11y', name: 'Accessibility' },
  { key: 'bp', name: 'Best practices' }, { key: 'seo', name: 'SEO' },
];
let ovDevice = DEVICES.indexOf('mobile') >= 0 ? 'mobile' : '';
function drawOverview() {
  deviceSwitch($('ov-device'), ovDevice, function (d) { ovDevice = d; drawOverview(); });
  const rows = rowsFor(ovDevice);
  const unit = unitWord(ovDevice);
  $('ov-kpis').innerHTML = KPIS.map(function (k) {
    const c = countBands(rows, k.key);
    const v = p75(rows.map(function (r) { return r[k.key]; }));
    const g = grade(k.key, v, ovDevice);
    const measured = rows.length - c.na;
    return '<article class="card"><div class="kpi-top"><div><div class="kpi-name">' + k.name + '</div><div class="kpi-long">' + k.long + '</div></div>' +
      '<span class="kpi-src">' + k.src + '</span></div>' +
      '<div class="kpi-value"><b>' + fmt(k.key, v) + '</b>' + (ovDevice ? chip(g) : MIXED) + '</div>' +
      '<p class="kpi-what">' + k.what + '</p>' +
      segbar(c, rows.length) +
      '<div class="pass"><b>' + c.good + '</b> of ' + measured + ' ' + unit + ' good' + (c.na ? ' <span class="muted">(' + c.na + ' not measured)</span>' : '') + '</div></article>';
  }).join('');
  $('ov-scores').innerHTML = SCORES.map(function (k) {
    const v = avg(rows.map(function (r) { return r[k.key]; }));
    const c = countBands(rows, k.key);
    return '<article class="card"><div class="score-row"><span class="kpi-name">' + k.name + '</span><b>' + (v == null ? 'n/a' : v) + '</b></div>' +
      '<div style="margin:4px 0 8px">' + (ovDevice ? chip(grade(k.key, v)) : MIXED) + ' <span class="muted small">average Lighthouse score</span></div>' +
      segbar(c, rows.length) + '</article>';
  }).join('');

  const top = ISSUES.filter(function (i) { return i.group !== 'speed' && (!ovDevice || i.rows.some(function (r) { return r.device === ovDevice; })); }).slice(0, 6);
  $('ov-issues').innerHTML = top.map(function (i) {
    const n = ovDevice ? new Set(i.rows.filter(function (r) { return r.device === ovDevice; }).map(function (r) { return r.pathname; })).size : i.pages;
    return '<li class="li-row click" data-issue="' + ISSUES.indexOf(i) + '">' + sevIcon(i.sev) + '<div class="grow"><b>' + issueTitle(i) + '</b>' +
      '<div class="li-sub">' + n + ' of ' + PAGE_TOTAL + ' pages · ' + devChips(ovDevice ? i.rows.filter(function (r) { return r.device === ovDevice; }) : i.rows) + '</div></div></li>';
  }).join('') || '<li class="muted">No issue on this device.</li>';
  $('ov-issues').querySelectorAll('[data-issue]').forEach(function (li) {
    li.onclick = function () { openIssue = Number(li.dataset.issue); location.hash = '#issues'; };
  });

  const worst = rows.slice().sort(function (a, b) { return b.risk - a.risk || (a.perf || 0) - (b.perf || 0); }).slice(0, 6);
  $('ov-worst').innerHTML = worst.map(function (r) {
    return '<li class="li-row click" data-i="' + r._i + '"><span class="risk" title="Risk score">' + r.risk + '</span><div class="grow"><code>' + esc(r.pathname) + '</code> <span class="chip">' + r.device + '</span>' +
      '<div class="li-sub">LCP ' + val('lcp', r.lcp, r) + ' CLS ' + val('cls', r.cls, r) + ' INP ' + val('inp', r.inp, r) + '</div></div></li>';
  }).join('');
  $('ov-worst').querySelectorAll('[data-i]').forEach(function (li) { li.onclick = function () { openDrawer(Number(li.dataset.i), worst.map(function (r) { return r._i; })); }; });

  const metrics = [['lcp', 'LCP p75'], ['cls', 'CLS p75 (scroll)'], ['clsLab', 'CLS p75 (lab)'], ['inp', 'INP p75'], ['ttfb', 'TTFB p75'], ['perf', 'Performance'], ['a11y', 'Accessibility'], ['bp', 'Best practices'], ['seo', 'SEO']];
  $('ov-devices').innerHTML = '<table><thead><tr><th>Metric</th>' + DEVICES.map(function (d) { return '<th class="r">' + d + '</th>'; }).join('') + '</tr></thead><tbody>' +
    metrics.map(function (m) {
      return '<tr><td>' + m[1] + '</td>' + DEVICES.map(function (d) {
        const vals = rowsFor(d).map(function (r) { return r[m[0]]; });
        const v = SCORE_KEYS.indexOf(m[0]) >= 0 ? avg(vals) : p75(vals);
        return '<td class="r">' + val(m[0], v) + '</td>';
      }).join('') + '</tr>';
    }).join('') + '</tbody></table>';
}

/* ---------------- issues view ---------------- */

let isDevice = '';
let openIssue = null;
function drawIssues() {
  deviceSwitch($('is-device'), isDevice, function (d) { isDevice = d; drawIssues(); });
  let html = '';
  let lastGroup = '';
  ISSUES.forEach(function (issue, idx) {
    const rows = isDevice ? issue.rows.filter(function (r) { return r.device === isDevice; }) : issue.rows;
    if (!rows.length) return;
    if (issue.group !== lastGroup) { html += '<div class="group-title">' + GROUP_TITLES[issue.group] + '</div>'; lastGroup = issue.group; }
    const pages = new Set(rows.map(function (r) { return r.pathname; })).size;
    const key = issue.key;
    const sorted = rows.slice().sort(function (a, b) { return key ? (b[key] || 0) - (a[key] || 0) : b.risk - a.risk; });
    const table = '<div class="affected"><table><thead><tr><th>Page</th><th>Device</th>' + (key ? '<th class="r">' + LABEL[key] + '</th>' : '<th class="r">LCP</th><th class="r">CLS scroll</th>') + '</tr></thead><tbody>' +
      sorted.map(function (r) {
        return '<tr class="click" data-i="' + r._i + '"><td><code>' + esc(r.pathname) + '</code></td><td>' + r.device + '</td>' +
          (key ? '<td class="r">' + val(key, r[key], r) + '</td>' : '<td class="r">' + val('lcp', r.lcp, r) + '</td><td class="r">' + val('cls', r.cls, r) + '</td>') + '</tr>';
      }).join('') + '</tbody></table></div>';
    const els = issue.els && issue.els.length ? '<div class="ex els"><span class="muted">' + esc(issue.elsLabel || 'Example elements:') + '</span>' + issue.els.map(function (e) { return '<code>' + esc(e) + '</code>'; }).join('') + '</div>' : '';
    html += '<details class="issue ' + issue.sev + '" data-idx="' + idx + '"' + (openIssue === idx ? ' open' : '') + '><summary>' + sevIcon(issue.sev) +
      '<span class="t">' + issueTitle(issue) + (issue.tag ? ' <span class="chip">' + issue.tag + '</span>' : '') + '</span>' +
      '<span class="count"><b>' + pages + '</b> <span class="muted">of ' + PAGE_TOTAL + ' pages</span></span>' +
      '<span class="devs">' + devChips(rows) + '</span>' +
      '<span class="m">' + esc(issue.means) + (issue.code ? ' <code>' + esc(issue.code) + '</code>' : '') + '</span></summary>' +
      '<div class="issue-body">' + (issue.example ? '<p class="ex">' + esc(issue.example) + '</p>' : '') + els + table + '</div></details>';
  });
  $('issues-list').innerHTML = html || '<div class="empty">No issue on this device.</div>';
  $('issues-list').querySelectorAll('details.issue').forEach(function (d) {
    const ids = Array.from(d.querySelectorAll('tr[data-i]')).map(function (tr) { return Number(tr.dataset.i); });
    d.querySelectorAll('tr[data-i]').forEach(function (tr) { tr.onclick = function () { openDrawer(Number(tr.dataset.i), ids); }; });
  });
  if (openIssue !== null) {
    const target = document.querySelector('details.issue[data-idx="' + openIssue + '"]');
    if (target) target.scrollIntoView({ block: 'start' });
    openIssue = null;
  }
}

/* ---------------- pages view ---------------- */

const HAS_BASELINE = ROWS.some(function (r) { return r.baseline; });
const COLS = [
  { key: 'risk', label: 'Risk', title: 'Higher = more metrics outside Google targets' },
  { key: 'pathname', label: 'Page' },
  { key: 'device', label: 'Device' },
  { key: 'lcp', label: 'LCP', title: 'Largest Contentful Paint - lab, simulated slow phone' },
  { key: 'clsLab', label: 'CLS lab', title: 'Layout shift during load - Lighthouse' },
  { key: 'cls', label: 'CLS scroll', title: 'Layout shift over the whole visit incl. scrolling - journey' },
  { key: 'inp', label: 'INP', title: ${JSON.stringify('Response to the ' + survey.brand.click + ' - journey, a floor')} },
  { key: 'ttfb', label: 'TTFB', title: 'Server response - journey, this machine' },
  { key: 'perf', label: 'Perf' }, { key: 'a11y', label: 'A11y' }, { key: 'bp', label: 'BP' }, { key: 'seo', label: 'SEO' },
].concat(HAS_BASELINE ? [{ key: 'deltaMoves', label: 'Change', title: 'How many measurements on the page really changed vs the baseline (more than the normal wobble)' }] : []);
let sortKey = 'risk', sortDir = -1, pageOrder = [];
function failsCwv(r) { return CWV_KEYS.some(function (k) { const g = grade(k, r[k], r.device); return g === 'warn' || g === 'bad'; }); }
function drawPages() {
  const device = $('f-device').value, type = $('f-type').value, text = $('f-text').value.trim().toLowerCase(), failing = $('f-failing').checked;
  const rows = ROWS.filter(function (r) {
    return (!device || r.device === device) && (!type || r.type === type) && (!failing || failsCwv(r)) &&
      (!text || r.pathname.toLowerCase().indexOf(text) >= 0 || String(r.title || '').toLowerCase().indexOf(text) >= 0);
  }).sort(function (a, b) {
    const x = a[sortKey], y = b[sortKey];
    if (x === y) return a.pathname < b.pathname ? -1 : a.pathname > b.pathname ? 1 : 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (typeof x === 'string' ? x.localeCompare(y) : x - y) * sortDir;
  });
  pageOrder = rows.map(function (r) { return r._i; });
  $('pages-table').querySelector('thead').innerHTML = '<tr>' + COLS.map(function (c) {
    const numeric = ['pathname', 'device'].indexOf(c.key) < 0;
    return '<th data-k="' + c.key + '"' + (numeric ? ' class="r"' : '') + (c.title ? ' title="' + esc(c.title) + '"' : '') +
      (c.key === sortKey ? ' aria-sort="' + (sortDir < 0 ? 'descending' : 'ascending') + '"' : '') + '>' + c.label + '</th>';
  }).join('') + '</tr>';
  $('pages-table').querySelector('tbody').innerHTML = rows.map(function (r) {
    const cells = COLS.map(function (c) {
      if (c.key === 'risk') return '<td class="r risk">' + r.risk + '</td>';
      if (c.key === 'pathname') {
        const img = r.thumb ? '<img loading="lazy" alt="" src="shots/' + encodeURI(r.thumb.split('/').pop()) + '">' : '';
        return '<td><div class="pg">' + img + '<div><code>' + esc(r.pathname) + '</code><div class="pg-t">' + esc(r.title || '') + '</div></div></div></td>';
      }
      if (c.key === 'device') return '<td><span class="chip">' + r.device + '</span></td>';
      if (c.key === 'deltaMoves') {
        if (!r.baseline) return '<td class="r muted small">new</td>';
        const worse = (r.deltaMoves || 0) - (r.deltaImproved || 0);
        if (!r.deltaMoves) return '<td class="r muted small">&ndash;</td>';
        // Words, not arrows: a down arrow reads as "went down", which is good for LCP and bad for Perf.
        return '<td class="r delta-cell" title="Measurements on this page that really changed vs the baseline - click the row to see which">' +
          (r.deltaImproved ? '<span class="better">' + r.deltaImproved + ' better</span>' : '') +
          (r.deltaImproved && worse ? '<br>' : '') +
          (worse ? '<span class="worse">' + worse + ' worse</span>' : '') + '</td>';
      }
      if (c.key === 'inp' && r.inp == null) return '<td class="r muted small" title="' + esc(r.inpNote || '') + '">' + (r.clicked === false ? 'no click' : 'under ' + r.inpFloor + ' ms floor') + '</td>';
      return '<td class="r">' + val(c.key, r[c.key], r) + '</td>';
    }).join('');
    return '<tr tabindex="0" data-i="' + r._i + '">' + cells + '</tr>';
  }).join('');
  $('f-count').textContent = rows.length + ' of ' + ROWS.length + ' rows';
  $('pages-table').querySelectorAll('thead th').forEach(function (th) {
    th.onclick = function () {
      const k = th.dataset.k;
      if (k === sortKey) sortDir = -sortDir;
      else { sortKey = k; sortDir = k === 'pathname' || k === 'device' || SCORE_KEYS.indexOf(k) >= 0 ? 1 : -1; } // worst first by default
      drawPages();
    };
  });
  $('pages-table').querySelectorAll('tbody tr').forEach(function (tr) {
    const open = function () { openDrawer(Number(tr.dataset.i), pageOrder); };
    tr.onclick = open;
    tr.onkeydown = function (e) { if (e.key === 'Enter') open(); };
  });
}
['f-device', 'f-type', 'f-failing'].forEach(function (id) { $(id).addEventListener('change', drawPages); });
$('f-text').addEventListener('input', drawPages);

/* ---------------- detail drawer ---------------- */

const STAGES = { parsing: 'while the document was still parsing', loading: 'during the initial load', settled: 'after the page had settled' };
const LEVEL_WORDS = { same: 'unchanged', noise: 'within noise', possible: 'maybe', signal: 'real change', unknown: 'noise unmeasured' };
let drawerList = [], drawerAt = -1, lastFocus = null;
function tile(key, r) {
  const g = grade(key, r[key], r.device);
  return '<div class="tile ' + g + '"><span>' + LABEL[key] + '</span><b>' + fmt(key, r[key]) + '</b><div>' + chip(g) + '</div></div>';
}
function openDrawer(i, list) {
  if ($('drawer').hidden) lastFocus = document.activeElement;
  drawerList = list && list.length ? list : [i];
  drawerAt = Math.max(0, drawerList.indexOf(i));
  const r = ROWS[i];
  $('d-title').innerHTML = '<code>' + esc(r.pathname) + '</code> <span class="chip">' + r.device + '</span> <span class="chip">' + esc(r.type) + '</span>' +
    '<div class="muted small">' + esc(r.title || '') + ' · risk ' + r.risk + ' · ' + (drawerAt + 1) + ' of ' + drawerList.length + '</div>';
  let h = '';
  if (r.thumb) h += '<img class="d-shot" alt="Screenshot of ' + esc(r.pathname) + ' on ' + r.device + '" src="shots/' + encodeURI(r.thumb.split('/').pop()) + '">';
  h += '<div class="d-links">' + (r.url ? '<a href="' + esc(r.url) + '" target="_blank" rel="noopener">Open page &#8599;</a>' : '') +
    (r.report ? '<a href="' + encodeURI(r.report) + '" target="_blank">Lighthouse report</a>' : '<span class="muted small">no Lighthouse report</span>') +
    (r.trace ? '<a href="' + encodeURI(r.trace) + '" download title="Chrome DevTools > Performance > Load performance profile">Chrome trace (' + (r.traceBytes / 1048576).toFixed(1) + ' MB)</a>' : '') + '</div>';
  if (r.notes && r.notes.length) h += '<p class="note-box small">' + esc(r.notes.join(' · ')) + '</p>';
  if (r.errors && r.errors.length) {
    h += '<h3>Browser errors (' + r.errors.length + ')</h3><ul class="small">' + r.errors.map(function (e) {
      return '<li><b>' + (e.kind === 'exception' ? 'Uncaught' : 'Console') + ':</b> <code>' + esc(e.text) + '</code>' + (e.source ? '<br><span class="muted">' + esc(e.source) + '</span>' : '') + '</li>';
    }).join('') + '</ul>';
  }
  h += '<h3>Core Web Vitals</h3><div class="tiles">' + ['lcp', 'clsLab', 'cls', 'inp', 'ttfb'].map(function (k) { return tile(k, r); }).join('') + '</div>';
  h += '<h3>Other lab metrics and scores</h3><div class="tiles">' + ['fcp', 'tbt', 'si', 'perf', 'a11y', 'bp', 'seo'].map(function (k) { return tile(k, r); }).join('') + '</div>';

  h += '<h3>Why the layout moved</h3>';
  if (r.clsAt == null) h += '<p class="muted">No layout shift was counted on this journey.</p>';
  else {
    const when = [r.clsAt.toLocaleString('en-US') + ' ms after navigation'];
    if (r.clsStage) when.push(STAGES[r.clsStage] || r.clsStage);
    if (r.clsY != null) when.push(r.clsY.toLocaleString('en-US') + ' px down the page');
    if (r.clsMovedBy) when.push('moved ' + Math.abs(r.clsMovedBy) + ' px ' + (r.clsMovedBy >= 0 ? 'down' : 'up'));
    if (r.clsGap != null) when.push(r.clsGap + ' ms after the cause');
    h += '<dl class="kv"><dt>Element</dt><dd><code>' + esc(r.moved || 'unnamed') + '</code></dd>' +
      '<dt>Why</dt><dd>' + esc(r.clsWhy || 'not attributed') + (r.clsPhase ? ' <span class="chip">' + esc(r.clsPhase) + '</span>' : '') + '</dd>' +
      '<dt>When</dt><dd>' + esc(when.join(' · ')) + '</dd></dl>' +
      (r.cls <= TH.cls[0] ? '<p class="muted small">Biggest shift on the journey, but the total stays inside the 0.1 budget.</p>' : '');
  }

  h += '<h3>Slowest interaction</h3>';
  if (r.inp == null) h += '<p class="muted">' + esc(r.inpNote || 'No interaction recorded.') + '</p>';
  else {
    h += '<dl class="kv"><dt>Event</dt><dd>' + esc(r.inpEvent || 'unknown') + '</dd>' +
      '<dt>Split</dt><dd>input delay ' + (r.inpDelay ?? '?') + ' ms · processing ' + (r.inpProcessing ?? '?') + ' ms · presentation ' + (r.inpPresentation ?? '?') + ' ms</dd>' +
      '<dt>Busy with</dt><dd>' + esc(r.inpCause || 'no long frame overlapped') + (r.inpFrameMs ? ' <span class="muted">[' + r.inpFrameMs + ' ms frame]</span>' : '') + '</dd>' +
      (r.worstFrameMs ? '<dt>Longest frame</dt><dd>' + r.worstFrameMs + ' ms' + (r.worstFrameScript ? ' - ' + esc(r.worstFrameScript) : '') + '</dd>' : '') + '</dl>';
  }

  h += '<h3>Speed fixes (Lighthouse estimate)</h3>';
  const fixItem = function (f) { return '<li><b>' + esc(f.title) + '</b> ' + (f.text ? '<span class="st bad">' + esc(f.text) + '</span>' : '<span class="muted small">no estimate</span>') + ' <code class="muted">' + esc(f.id) + '</code></li>'; };
  const moreFixes = r.fixes ? r.fixes.slice(3) : [];
  h += r.fixes && r.fixes.length
    ? '<ul class="plain">' + r.fixes.slice(0, 3).map(fixItem).join('') + '</ul>' +
      (moreFixes.length ? '<details class="more-fixes"><summary class="muted">' + moreFixes.length + ' more ' + (moreFixes.length === 1 ? 'suggestion' : 'suggestions') + '</summary><ul class="plain">' + moreFixes.map(fixItem).join('') + '</ul></details>' : '')
    : '<p class="muted">Lighthouse priced no fix on this page.</p>';

  h += '<h3>Failed checks</h3>';
  if (r.checksAged) h += '<p class="muted">Not recorded for this row - re-run to collect.</p>';
  else if (!r.checks || !r.checks.length) h += '<p>' + chip('good') + ' No failed accessibility, SEO or best-practice check.</p>';
  else h += '<ul class="plain">' + r.checks.map(function (c) {
    return '<li><b>' + esc(c.title) + '</b> <span class="chip">' + esc(c.category) + '</span> <code class="muted">' + esc(c.id) + '</code>' +
      (c.displayValue ? '<div class="small muted">' + esc(c.displayValue) + '</div>' : '') +
      (c.elements && c.elements.length ? '<div class="els">' + c.elements.map(function (e) { return '<code>' + esc(e) + '</code>'; }).join('') + '</div>' : '') + '</li>';
  }).join('') + '</ul>';

  if (DATA.baseline) {
    h += '<h3>Change vs baseline</h3>';
    if (!r.baseline) h += '<p class="muted">This page is not in the baseline.</p>';
    else {
      const lines = DATA.compare.map(function (m) {
        const d = r.baseline[m.key];
        if (!d || d.diff === 0) return '';
        // A move inside the noise keeps its arrow but not its colour: it is neither a fix nor a regression.
        return '<li><span class="' + (d.level === 'noise' ? 'ic muted' : d.dir === 'improved' ? 'ic good' : 'ic bad') + '">' + (d.dir === 'improved' ? '&#9660;' : '&#9650;') + '</span> <b>' + esc(m.label) + '</b> ' +
          fmt(m.key, d.from) + ' &rarr; ' + fmt(m.key, d.to) + ' <span class="lv ' + d.level + '">' + LEVEL_WORDS[d.level] + '</span>' +
          (d.band ? ' <span class="lv ' + (d.dir === 'improved' ? 'signal' : 'possible') + '">' + esc(d.band) + '</span>' : '') + '</li>';
      }).filter(Boolean);
      h += lines.length ? '<ul class="plain">' + lines.join('') + '</ul>' : '<p class="muted">Unchanged on every compared metric.</p>';
      const ids = function (list) { return list.map(function (k) { return '<code>' + esc(String(k).split('|').pop()) + '</code>'; }).join(' '); };
      if (r.checksRemoved && r.checksRemoved.length) h += '<p><span class="lv signal">fixed checks</span> ' + ids(r.checksRemoved) + '</p>';
      if (r.checksAdded && r.checksAdded.length) h += '<p><span class="lv possible">new failed checks</span> ' + ids(r.checksAdded) + '</p>';
      if (r.checksAdded && r.checksRemoved && !r.checksAdded.length && !r.checksRemoved.length) h += '<p class="muted small">Same failed checks as the baseline.</p>';
    }
  }

  h += '<h3>Measured with</h3><dl class="kv"><dt>Lighthouse</dt><dd>' + esc(r.emulationLabel || 'n/a') + '</dd>' +
    '<dt>Trace</dt><dd>' + (r.trace ? esc(r.trace) + ' - open in Chrome DevTools &gt; Performance &gt; Load performance profile' : (r.traceCaptured ? 'recorded, inside budget, discarded' : 'not traced')) + '</dd></dl>';
  $('d-body').innerHTML = h;
  $('d-prev').disabled = drawerAt <= 0;
  $('d-next').disabled = drawerAt >= drawerList.length - 1;
  $('drawer').hidden = false; $('scrim').hidden = false;
  $('drawer').scrollTop = 0;
  $('d-close').focus();
}
function closeDrawer() {
  if ($('drawer').hidden) return;
  $('drawer').hidden = true; $('scrim').hidden = true;
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
function step(n) { const next = drawerAt + n; if (next >= 0 && next < drawerList.length) openDrawer(drawerList[next], drawerList); }
$('d-close').onclick = closeDrawer; $('scrim').onclick = closeDrawer;
$('d-prev').onclick = function () { step(-1); }; $('d-next').onclick = function () { step(1); };
document.addEventListener('keydown', function (e) {
  if ($('drawer').hidden) return;
  if (e.key === 'Escape') closeDrawer();
  else if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); step(1); }
  else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); step(-1); }
});

/* ---------------- help + routing ---------------- */

$('help-open').onclick = function () { $('help').showModal(); };
$('help-close').onclick = function () { $('help').close(); };
$('help').addEventListener('click', function (e) { if (e.target === $('help')) $('help').close(); });

const VIEWS = ['overview', 'issues', 'pages', 'compare'];
const drawn = {};
function route() {
  const name = VIEWS.indexOf(location.hash.slice(1)) >= 0 ? location.hash.slice(1) : 'overview';
  VIEWS.forEach(function (v) { $('v-' + v).hidden = v !== name; });
  document.querySelectorAll('nav.views a').forEach(function (a) {
    if (a.dataset.view === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  closeDrawer();
  window.scrollTo(0, 0);
  if (name === 'overview') drawOverview();
  if (name === 'issues') drawIssues();
  if (name === 'pages' && !drawn.pages) { drawPages(); drawn.pages = true; }
}
window.addEventListener('hashchange', route);
route();
</script>
</body>
</html>
`
}

// `sitesweep dashboard` re-renders the dashboard from the JSON already on disk.
// Worth having: the measurement costs forty minutes, the presentation should cost none, and a
// dashboard change you can only see by re-running the survey is a change nobody reviews.
/** `sitesweep dashboard`: re-renders from the data on disk. Returns the exit code. */
export function rebuildDashboard() {
  const root = fromRoot(survey.output.results)
  // Before the first survey there is nothing to render, and "ENOENT while writing dashboard.html" is
  // a poor way to say so.
  if (!existsSync(path.join(root, 'data', 'vitals'))) {
    console.error(`sitesweep dashboard: no survey data in ${path.relative(process.cwd(), root)} - run \`sitesweep\` first.`)
    return 1
  }
  const runFile = path.join(root, 'run.json')
  const run = existsSync(runFile) ? JSON.parse(readFileSync(runFile, 'utf8')) : {}
  const baseline = fromRoot(survey.output.baseline)
  const built = buildDashboard({
    root,
    devices: run.devices ?? survey.devices.map((device) => String(device.name)),
    meta: { startedAt: run.startedAt, finishedAt: run.finishedAt, durationMs: run.durationMs, baseURL: String(survey.site.origin || survey.site.previewOrigin), limit: run.limit ?? null },
    // The same baseline `survey.mjs` passes, or re-rendering by hand would quietly drop the
    // comparison section from a dashboard that had it a moment ago.
    baselineDir: existsSync(path.join(baseline, 'BASELINE.json')) ? baseline : null,
  })
  const s = built.payload.summary
  console.log(`dashboard: ${path.relative(process.cwd(), built.file)} rebuilt from the data on disk - ${s.rows} rows over ${s.pages} pages`)
  console.log(`  results: ${path.relative(process.cwd(), built.resultsFile)}`)
  console.log(`  ${s.fixes.map((fix) => `${fix.id} ${fix.pages}/${fix.pageTotal}`).join('  ')}`)
  if (s.causes.length) console.log(`  cls causes: ${s.causes.map((c) => `${c.phase} ${c.pages}/${s.pages}`).join('  ')}`)
  if (s.frameCauses.length) console.log(`  inp causes: ${s.frameCauses.map((c) => `${c.cause} ${c.pages}/${s.pages}`).join('  ')}`)
  for (const line of summaryLines(built.payload)) console.log(line)
  const t = s.traces
  if (t.recorded) {
    // The gap between produced and kept is the whole point of the keep-rule: every journey is traced,
    // only a bad one leaves a file. Under the survey-trace switch's `all` nothing is discarded, so say so.
    const discarded = Math.max(0, t.capturedBytes - t.bytes)
    console.log(
      `  traces: ${t.kept} kept (${fmtBytes(t.bytes)}) of ${t.recorded} recorded, ${fmtBytes(t.capturedBytes)} produced` +
        (discarded ? `, ${fmtBytes(discarded)} discarded` : ', every journey kept its file') +
        (t.wireBytes ? `, ${fmtBytes(t.wireBytes)} read back over CDP` : ''),
    )
  }
  return 0
}

export { buildDashboard, compareRuns, deltaOf, deviceClass, MIN_CHANGE, noiseFor, readRows, summaryLines, TIMINGS }
