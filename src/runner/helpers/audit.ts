import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { launch } from 'chrome-launcher'
import lighthouse, { desktopConfig } from 'lighthouse'
import type { DeviceProfile } from '../devices.ts'
import survey from '../../config.mjs'
import { offSite, originGuard } from './address.ts'
import { denyDownloadsOnPort } from './chrome.ts'
import { stemOf } from './stem.ts'

/**
 * Lighthouse as a library, driven by whichever Chrome the caller names (`chromePath`).
 *
 * Why this exists next to the Web Vitals collector in helpers/vitals.ts: the collector answers
 * "what did this journey experience", and it can only ever report the machine it runs on -
 * localhost, warm cache, an unthrottled desktop CPU. Lighthouse answers the different question
 * "why, and what would the fix be worth", because every failing audit carries a saving in ms and
 * KB, and because it simulates a slow mobile connection and a 4x CPU slowdown instead of
 * flattering your laptop. Both are synthetic; only Lighthouse is synthetic under field-like
 * conditions.
 *
 * Nothing here is uploaded anywhere. Lighthouse runs locally and the reports are written to
 * test-results/, which is git-ignored.
 */

/** Flags and result types are taken from lighthouse's own signature rather than named imports,
 * so a minor version that reshuffles its type paths cannot silently change what we assert. */
type LighthouseFlags = NonNullable<Parameters<typeof lighthouse>[1]>
type LighthouseResult = Awaited<ReturnType<typeof lighthouse>>

/** A page worth auditing, resolved by the caller so no slug is hardcoded - the catalog is seeded. */
export type AuditTarget = {
  /** Appears in the test title and the report, so it has to identify the page to a reader. */
  label: string
  /** Stable identifier for the route, because `label` carries seeded data (a product name) and a
   * budget table cannot be keyed on something that changes when the catalog is re-seeded. */
  key: string
  /** Path only; the origin under test is prepended by the caller. */
  pathname: string
}

export type RouteAudit = {
  label: string
  key: string
  url: string
  /** Lighthouse's performance score, 0-1. Reported, never asserted: it is a weighted blend of
   * the audits below and moves for reasons unrelated to the storefront. */
  performanceScore: number | null
  /** Accessibility and best-practice scores. Reported, not asserted, for the same reason -
   * they are findings to work through, not a gate that would block a functional run. */
  otherScores: { label: string; score: number | null }[]
  metrics: { lcp: number | null; cls: number | null; tbt: number | null; fcp: number | null; speedIndex: number | null }
  /** Performance audits that lost points and are not themselves a metric, biggest saving first,
   * with the saving in the units Lighthouse estimated. This is the part the metrics alone cannot
   * say, and the reason the pass exists.
   *
   * `ms`/`kb` are the machine-readable form of the same estimate (see `describeSaving`) so a
   * caller can rank audits by what they are worth and total a fix across pages. `saving` stays
   * the human string, because one figure cannot say "40 ms LCP, 120 KB" on its own. */
  findings: { id: string; title: string; saving: string; hasSaving: boolean; ms: number; kb: number }[]
  /**
   * The failing accessibility / best-practice / SEO checks, named.
   *
   * These were always measured (`onlyCategories` below runs four categories) and always thrown away:
   * the dashboard showed an `A11y 96` without ever saying which check lost the points, so a reader had
   * to open each Lighthouse report to learn that 144 of 147 rows were the same contrast problem.
   * A score is a verdict; this is the worklist behind it.
   *
   * `elements` carries up to three selectors Lighthouse blamed, because "color-contrast fails" is not
   * something to schedule and "`form.card label.block span.mt-1` is 3.1:1" is. No ms/kb here: these
   * audits have no time estimate, and inventing one to make a column line up is how fake numbers get
   * into a report.
   */
  checks: { category: string; id: string; title: string; score: number; displayValue: string; elements: string[] }[]
  /** The conditions the numbers were measured under, read back out of the report. Printed so a
   * saved result cannot be mistaken for a localhost measurement. */
  emulation: string
  reportPath: string
}

/**
 * Lighthouse's preset for a profile, taken from `devices[].formFactor` in survey.config.mjs.
 *
 * The choice changes the throttling preset rather than the viewport - the viewport is set separately
 * below from our own device profile. Tablet is mapped to the mobile preset deliberately: an 820 px
 * viewport renders the desktop layout, but the device it stands for is a mobile-class machine, and the
 * desktop preset's 1x CPU would report a number nobody on a tablet will ever see. Lighthouse offers two
 * buckets rather than three, so a tablet is a judgement, not a measurement - which is why it is written
 * down in the config rather than derived here.
 */
export function formFactorFor(profile: DeviceProfile): 'mobile' | 'desktop' {
  return profile.formFactor
}

const METRIC_AUDITS = {
  lcp: 'largest-contentful-paint',
  cls: 'cumulative-layout-shift',
  tbt: 'total-blocking-time',
  fcp: 'first-contentful-paint',
  speedIndex: 'speed-index',
} as const

// `interactive` and `max-potential-fid` are older Lighthouse measurements that still sit in the
// performance list: they fail on a slow page but name nothing to change, so they are not findings.
const METRIC_IDS: ReadonlySet<string> = new Set([...Object.values(METRIC_AUDITS), 'interactive', 'max-potential-fid'])

/** Audits already reported for an unexpected details shape, so the warning prints once per run. */
const warnedShapes = new Set<string>()

/** The three categories whose failing audits become `checks`. Performance has `findings` instead. */
const CHECK_CATEGORIES = survey.lab.checkCategories

/** Scored audits that cannot fail: nothing was checked, or the check is a human's job. */
const UNJUDGED_MODES = survey.lab.unjudgedModes

/** Below this an audit counts as failed. Lighthouse's own green line, shared with the baseline script. */
const FAIL_BELOW = Number(survey.lab.failBelow)

function isFailing(audit: { score: number | null; scoreDisplayMode?: string } | undefined): boolean {
  return !!audit && audit.score !== null && audit.score < FAIL_BELOW && !UNJUDGED_MODES.includes(audit.scoreDisplayMode ?? '')
}

/**
 * The elements an audit blamed, if it named any.
 *
 * Lighthouse puts them in `details.items[]`, but which key holds the node differs by audit family:
 * accessibility audits use `node.selector`, insights use `source.url` or a plain `url`. Reading them
 * in that order costs nothing and keeps the column populated when v14 reshuffles the shapes.
 */
function blamedElements(audit: unknown): string[] {
  const rawList = (audit as { details?: { items?: unknown } } | undefined)?.details?.items
  const items = Array.isArray(rawList) ? (rawList as unknown[]) : []
  const found: string[] = []
  for (const raw of items) {
    const item = raw as { node?: { selector?: string; path?: string }; selector?: string; source?: { url?: string }; url?: string }
    const value = item?.node?.selector ?? item?.node?.path ?? item?.selector ?? item?.source?.url ?? item?.url
    if (typeof value !== 'string' || !value || found.includes(value)) continue
    found.push(value.length > 90 ? `${value.slice(0, 87)}...` : value)
    if (found.length === 3) break
  }
  return found
}

function numeric(audit: { numericValue?: number } | undefined): number | null {
  return audit && typeof audit.numericValue === 'number' ? Math.round(audit.numericValue) : null
}

/**
 * Lighthouse writes audit titles in markdown, so a placeholder element name arrives wrapped in
 * backticks: "`<dl>`'s do not contain only properly-ordered `<dt>` and `<dd>` groups". The ticks are
 * formatting for a markdown renderer, and nothing here renders markdown - the title lands in a table
 * cell, a console line and a JSON field, where the backticks are noise a reader has to edit out by
 * hand. Stripped at capture so every consumer sees the same clean string.
 */
const plainTitle = (value: unknown): string => String(value ?? '').replace(/`/g, '')

/**
 * The largest single figure Lighthouse names, for ranking. Deliberately a maximum rather than a
 * sum: several audits report the same reclaimable time twice (`metricSavings.LCP` and
 * `details.overallSavingsMs` describe one fix), so adding them would invent milliseconds that do
 * not exist. CLS savings are left out entirely - they are not time, and a total that mixed
 * seconds with unitless shift area could not be quoted anywhere.
 */
const msOf = (...values: (number | undefined)[]): number => Math.round(Math.max(0, ...values.map((v) => v ?? 0)))
const kbOf = (...values: (number | undefined)[]): number => Math.round(Math.max(0, ...values.map((v) => v ?? 0)) / 1024)

/**
 * Turns one audit's savings into the sentence a reader needs, and says whether Lighthouse actually
 * quantified one.
 *
 * Lighthouse exposes savings three ways depending on the audit: `metricSavings` (estimated effect
 * on LCP/CLS/TBT, added in v10), `details.overallSavingsMs`/`overallSavingsBytes` (the opportunity
 * pair), and `details.items[].wastedMs`/`wastedBytes` - which is the *only* place several v13
 * insights put the number, with no aggregate field at all. Reading them in that order is what keeps
 * this working across versions instead of pinning it to one.
 */
function describeSaving(audit: Record<string, unknown>): { text: string; named: boolean; ms: number; kb: number } {
  const savings = audit.metricSavings as { lcp?: number; cls?: number; tbt?: number } | undefined
  const details = audit.details as
    | { overallSavingsMs?: number; overallSavingsBytes?: number; items?: { wastedMs?: number; wastedBytes?: number }[] }
    | undefined
  const parts: string[] = []

  // Insights such as "Use efficient cache lifetimes" report per-resource waste and nothing else.
  // Summing it is what turns their "Est savings of 838 KiB" prose into a number we can rank.
  // `details.items` is an array for the table/opportunity shapes, but Lighthouse also ships details
  // types where it is a record (keyed by script id) or absent. `?? []` only covers absent-or-null, so a
  // record reached `.reduce` and threw, taking the whole Lighthouse phase with it. Measured on a second
  // site; the BStore catalogue never produced one.
  const rawItems = details?.items
  const items = Array.isArray(rawItems) ? rawItems : []
  if (rawItems != null && !Array.isArray(rawItems)) {
    // Say which audit it was instead of silently dropping its savings, so the shape can be named in a
    // report rather than guessed at after the fact - once per audit per run, not once per page.
    const title = String(audit.title ?? '?')
    if (!warnedShapes.has(title)) {
      warnedShapes.add(title)
      console.warn(`[audit] "${title}" reported details.items as ${typeof rawItems}, not an array - its per-item savings are skipped (shown once)`)
    }
  }
  const itemMs = items.reduce((total, item) => total + (item.wastedMs ?? 0), 0)
  const itemBytes = items.reduce((total, item) => total + (item.wastedBytes ?? 0), 0)

  if (savings?.lcp) parts.push(`${Math.round(savings.lcp)} ms LCP`)
  if (savings?.cls) parts.push(`${savings.cls.toFixed(3)} CLS`)
  if (savings?.tbt) parts.push(`${Math.round(savings.tbt)} ms TBT`)
  if (details?.overallSavingsMs) parts.push(`${Math.round(details.overallSavingsMs)} ms`)
  if (details?.overallSavingsBytes) parts.push(`${(details.overallSavingsBytes / 1024).toFixed(0)} KB`)

  if (parts.length > 0) {
    return { text: parts.join(', '), named: true, ms: msOf(savings?.lcp, savings?.tbt, details?.overallSavingsMs, itemMs), kb: kbOf(details?.overallSavingsBytes, itemBytes) }
  }

  const summed = [itemMs ? `${Math.round(itemMs)} ms` : '', itemBytes ? `${(itemBytes / 1024).toFixed(0)} KB` : ''].filter(Boolean)
  if (summed.length > 0) return { text: summed.join(', '), named: true, ms: msOf(itemMs), kb: kbOf(itemBytes) }

  // Nothing reclaimable was named. Report the measured figure as context and let `formatAudit`
  // do the labelling - wording the fallback here as well would print it twice.
  if (audit.displayValue) return { text: String(audit.displayValue), named: false, ms: 0, kb: 0 }
  const value = audit.numericValue
  return { text: typeof value === 'number' && value > 0 ? String(Math.round(value)) : '', named: false, ms: 0, kb: 0 }
}

/**
 * Waits until Chrome's DevTools endpoint actually answers.
 *
 * `launch()` resolves when Chrome has *printed* its port, not when the HTTP endpoint behind it is
 * serving. Lighthouse then fetches `/json/version` straight away and, on a cold first launch on
 * Windows, can lose that race: `Failed to fetch browser webSocket URL ... fetch failed`. Polling
 * costs a fraction of a second when Chrome is ready and turns a lost profile into a measured one.
 */
async function waitForDebugger(port: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastError = 'no attempt made'

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) return
      lastError = `HTTP ${response.status}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }

  throw new Error(`Chrome's DevTools endpoint never answered on port ${port} within ${Math.round(timeoutMs / 1000)}s (last: ${lastError})`)
}

/**
 * Audits every route for one profile in a single browser.
 *
 * One Chrome launch for the whole set, because launching is the expensive part and a fresh
 * process per route would triple the run for no extra signal. Each route is still a fresh
 * Lighthouse navigation, so nothing carries over between them.
 *
 * `onAudit` fires as each route finishes rather than at the end, because the caller's use for it
 * is writing annotations: reported at the end, one route throwing would discard the numbers
 * already collected for the routes before it.
 */
export async function auditRoutes(opts: {
  profile: DeviceProfile
  baseUrl: string
  routes: AuditTarget[]
  outDir: string
  /**
   * The browser binary to launch. The survey passes the installed Chrome (helpers/chrome.ts), so it needs
   * no browser download; the gate in journeys/05-performance.spec.ts passes Playwright's Chromium, so the
   * version it audits stays the version its journeys run in.
   */
  chromePath: string
  onAudit?: (audit: RouteAudit) => void
}): Promise<RouteAudit[]> {
  const { profile, baseUrl, routes, outDir, onAudit, chromePath } = opts
  const formFactor = formFactorFor(profile)
  const { width, height } = profile.use.viewport
  const deviceScaleFactor = profile.use.deviceScaleFactor ?? 1

  await mkdir(outDir, { recursive: true })

  // The same origin check the journey made: Chrome is pinned to the address that was checked.
  const guard = await originGuard(baseUrl)
  const chrome = await launch({ chromePath, chromeFlags: ['--headless', '--disable-gpu', ...guard.chromeFlags] })
  let allowDownloadsAgain: (() => Promise<void>) | undefined

  try {
    await waitForDebugger(chrome.port)
    allowDownloadsAgain = await denyDownloadsOnPort(chrome.port)

    const flags: LighthouseFlags = {
      port: chrome.port,
      output: ['json', 'html'],
      // Four categories by default, not three: `sitesweep` reports an SEO column beside the
      // other three. The gate in journeys/05-performance.spec.ts asserts on the performance metrics
      // alone, so the extra categories cost about a second per route and cannot change a verdict.
      onlyCategories: [...survey.lab.auditCategories] as LighthouseFlags['onlyCategories'],
      formFactor,
      // Our geometry, not Lighthouse's default, so the CSS breakpoints under audit are the ones
      // the device profiles claim to exercise.
      screenEmulation: { width, height, deviceScaleFactor, mobile: formFactor === 'mobile' },
      // Simulated, not devtools: it is the reproducible half. Real throttling on a shared
      // laptop makes every run measure a different machine.
      throttlingMethod: 'simulate',
      logLevel: 'error',
    }

    const audits: RouteAudit[] = []

    // One Lighthouse run, or the reason it produced nothing usable. `final` errors are not retried.
    const auditOnce = async (url: string): Promise<{ result: LighthouseResult } | { error: string; final?: boolean }> => {
      try {
        const result: LighthouseResult = await lighthouse(url, flags, formFactor === 'desktop' ? desktopConfig : undefined)
        const lhr = result?.lhr
        if (!lhr) return { error: `no report came back - is the site up on ${baseUrl}?` }
        // Checked before the runtime error, so a page that left the site is never retried or kept.
        const left = offSite(lhr.mainDocumentUrl ?? lhr.finalDisplayedUrl, baseUrl, guard.reach)
        if (left) return { error: left, final: true }
        if (lhr.runtimeError && lhr.runtimeError.code !== 'NO_ERROR') return { error: `${lhr.runtimeError.code} - ${lhr.runtimeError.message}` }
        return { result }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }

    for (const route of routes) {
      const url = `${baseUrl.replace(/\/$/, '')}${route.pathname}`
      // Lighthouse fails now and then for reasons of its own (NO_NAVSTART, a dropped trace): it says to
      // run it again, so it gets one more try. A page that fails twice is named and skipped - one bad
      // page must not cost the rest of the pass its scores.
      let attempt = await auditOnce(url)
      if ('error' in attempt && attempt.final) {
        console.log(`[audit] ${route.pathname}: skipped - ${attempt.error}`)
        continue
      }
      if ('error' in attempt) {
        console.log(`[audit] ${route.pathname}: ${attempt.error.split('\n')[0]} - trying once more`)
        attempt = await auditOnce(url)
      }
      if ('error' in attempt) {
        console.log(`[audit] ${route.pathname}: failed twice, skipped - ${attempt.error.split('\n')[0]}`)
        continue
      }
      // auditOnce only returns a result once it has checked that the report is there.
      const result = attempt.result!
      const lhr = result.lhr!

      const settings = lhr.configSettings
      const cs = settings.screenEmulation ?? { width: 0, height: 0, deviceScaleFactor: 1 }
      const th = settings.throttling ?? { rttMs: 0, throughputKbps: 0, cpuSlowdownMultiplier: 1 }
      const emulation =
        `${settings.formFactor} · ${cs.width}x${cs.height} @${cs.deviceScaleFactor}x · ` +
        `${settings.throttlingMethod} ${th.rttMs}ms/${th.throughputKbps}kbps/cpu ${th.cpuSlowdownMultiplier}x`

      const score = (id: string) => lhr.audits[id]?.score ?? null
      const categoryScores = Object.entries(lhr.categories)
        .filter(([id]) => id !== 'performance')
        .map(([id, category]) => ({ label: id, score: category?.score ?? null }))

      // The audits that lost points and are not themselves a metric.
      //
      // Filtering on `weight > 0` is the obvious rule and it is wrong in v13: every weighted
      // performance audit is a metric (FCP 10, LCP 25, TBT 30, CLS 25, SI 10) while every insight,
      // diagnostic and opportunity is weight 0. Weight-based findings would therefore echo the
      // score back and name no fix, ever. The metric ids are already reported above, so what is
      // left is the diagnosis - and insights are where v13 puts the savings a page can actually
      // reclaim. `manual`/`notApplicable`/`error` entries have no score to lose and are skipped.
      const perfRefs = lhr.categories.performance?.auditRefs ?? []
      const findings = perfRefs
        .filter((ref) => !METRIC_IDS.has(ref.id))
        .map((ref) => ({ id: ref.id, audit: lhr.audits[ref.id] }))
        .filter(({ audit }) => isFailing(audit))
        .map(({ id, audit }) => {
          const saving = describeSaving(audit as unknown as Record<string, unknown>)
          return {
            id,
            title: plainTitle(audit!.title),
            saving: saving.text,
            hasSaving: saving.named,
            ms: saving.ms,
            kb: saving.kb,
          }
        })
        // A named saving is actionable; a measured number is only context. Keep the actionable
        // ones at the top, then the worst score.
        .sort((a, b) => Number(b.hasSaving) - Number(a.hasSaving))

      // The same rule applied to the other three categories, which is where the points a reader
      // cannot explain actually go: an `A11y 96` is a number, `color-contrast on 144 of 147 rows` is a
      // task. Sorted worst first so a row that shows only its top checks still shows the real one.
      const checks = CHECK_CATEGORIES.flatMap((category) =>
        (lhr.categories[category]?.auditRefs ?? [])
          .map((ref) => ({ id: ref.id, audit: lhr.audits[ref.id] }))
          .filter(({ audit }) => isFailing(audit))
          .map(({ id, audit }) => ({
            category,
            id,
            title: plainTitle(audit!.title),
            score: Number(audit!.score),
            displayValue: audit!.displayValue ? String(audit!.displayValue) : '',
            elements: blamedElements(audit),
          })),
      ).sort((a, b) => a.score - b.score || a.category.localeCompare(b.category))

      const file = path.join(outDir, `${profile.name}-${stemOf(route.pathname)}.html`)
      // `output` above is an array, so v13 returns one entry per format in the same order:
      // [0] JSON for machine reading, [1] the HTML a human opens. Only the HTML is written;
      // the numbers the assertions need are already taken out of `lhr` above.
      const report = result.report
      const html = Array.isArray(report) ? report[1] : report
      if (html) await writeFile(file, html, 'utf8')

      const audit: RouteAudit = {
        label: route.label,
        key: route.key,
        url,
        performanceScore: score('performance') ?? lhr.categories.performance?.score ?? null,
        otherScores: categoryScores,
        metrics: {
          lcp: numeric(lhr.audits[METRIC_AUDITS.lcp]),
          cls: lhr.audits[METRIC_AUDITS.cls]?.numericValue != null ? Number(lhr.audits[METRIC_AUDITS.cls]!.numericValue!.toFixed(3)) : null,
          tbt: numeric(lhr.audits[METRIC_AUDITS.tbt]),
          fcp: numeric(lhr.audits[METRIC_AUDITS.fcp]),
          speedIndex: numeric(lhr.audits[METRIC_AUDITS.speedIndex]),
        },
        findings,
        checks,
        emulation,
        reportPath: file,
      }

      audits.push(audit)
      // Reported before the next route starts, so the picture survives a later failure.
      onAudit?.(audit)
    }

    return audits
  } finally {
    // A leaked headless Chrome would hold the debugging port and make the next audit hang, so
    // teardown is not allowed to be skipped by a throwing assertion above. kill() returns void,
    // so the only failure it can report is a thrown one.
    await allowDownloadsAgain?.()
    try {
      await chrome.kill()
    } catch {
      console.warn('[audit] the headless Chrome launched for Lighthouse did not shut down cleanly.')
    }
  }
}

/**
 * One finding, as a reader of the annotation needs it.
 *
 * Three states, and conflating them is how a summary becomes noise: a bracketed saving is what
 * Lighthouse says the fix is worth, a bracketed figure tagged `(measured)` is context only (the
 * `Max Potential First Input Delay` diagnostic), and an audit that names work without pricing it
 * gets `(no estimate)` so its silence is visible instead of looking like a zero.
 */
function describeFinding(finding: { title: string; saving: string; hasSaving: boolean }): string {
  if (!finding.saving) return `${finding.title} (no estimate)`
  if (finding.hasSaving) return `${finding.title} [${finding.saving}]`
  return `${finding.title} [${finding.saving}] (measured)`
}

/** One line per route, sized for a Playwright annotation rather than a terminal table. */
export function formatAudit(audit: RouteAudit): string {
  const m = audit.metrics
  const head =
    `${audit.label} (${audit.url}) - perf ${audit.performanceScore === null ? '?' : Math.round(audit.performanceScore * 100)}/100, ` +
    `LCP ${m.lcp}ms, CLS ${m.cls}, TBT ${m.tbt}ms, FCP ${m.fcp}ms, SI ${m.speedIndex}ms`
  const scores = audit.otherScores.map((s) => `${s.label} ${s.score === null ? '?' : Math.round(s.score * 100)}`).join(', ')
  // The three categories score but do not price, so the score alone tells a reader nothing to do.
  // Four names is the most an annotation should carry; the report below it has the full list.
  const checks = audit.checks ?? []
  const failed = checks.length
    ? `\n  failed checks: ${checks
        .slice(0, 4)
        .map((c) => `${c.id} [${c.category}${c.displayValue ? `: ${c.displayValue}` : ''}]`)
        .join(' | ') + (checks.length > 4 ? ` | +${checks.length - 4} more in the report` : '')}`
    : '\n  failed checks: none - every accessibility, best-practice and SEO audit scored 0.9 or above'
  // An empty list is a finding in itself, so it is worded as one rather than as "all good": it
  // means Lighthouse deducted points without naming anything to change.
  if (audit.findings.length === 0) {
    return `${head}\n  conditions: ${audit.emulation}\n  other categories: ${scores || 'n/a'}${failed}\n  lost points: nothing beyond the metrics - Lighthouse named no fix for this route\n  report: ${audit.reportPath}`
  }
  // Six, because the annotation is a summary and the HTML report below it is the full list.
  const shown = audit.findings.slice(0, 6)
  const rest = audit.findings.length - shown.length
  const findings =
    shown.map(describeFinding).join(' | ') +
    (rest > 0 ? ` | +${rest} more in the report` : '')

  return `${head}\n  conditions: ${audit.emulation}\n  other categories: ${scores || 'n/a'}${failed}\n  lost points: ${findings}\n  report: ${audit.reportPath}`
}
