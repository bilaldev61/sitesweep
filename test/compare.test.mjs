// The before/after comparison: what counts as a real change. The cases are the ones four reruns of
// unchanged code on BStore produced against one baseline, judged by BStore's measured mobile noise.
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { cleanup, config, evaluate, project, srcUrl } from './helpers.mjs'

after(cleanup)

// What `sitesweep noise --pages=3 --runs=5` measured on BStore's mobile, 2026-12-09.
const BSTORE_MOBILE = {
  lcp: [147, 330], fcp: [2, 3], tbt: [69, 137], si: [2, 136], clsLab: [0, 0], perf: [1, 5],
  a11y: [0, 0], bp: [0, 0], seo: [0, 0], inp: [16, 32], cls: [0, 0], ttfb: [3, 7],
}
const NOISE_FILE = { schema: 2, byDevice: { mobile: { measuredAt: '2026-12-09T00:00:00Z', runs: 5, pages: 3, noise: BSTORE_MOBILE } } }

/**
 * Runs `body` (which can use deltaOf, compareRuns, MIN_CHANGE and noiseFor) in a project with BStore's
 * noise, and `extra` merged into its config.
 */
function inBStore(body, extra = {}, noiseFile = NOISE_FILE) {
  const dir = project({
    'sitesweep.config.mjs': config({ site: { origin: 'http://localhost:4173' }, ...extra }),
    ...(noiseFile ? { 'sitesweep-noise.json': JSON.stringify(noiseFile) } : {}),
  })
  return evaluate(dir, `const { deltaOf, compareRuns, MIN_CHANGE, noiseFor } = await import(${JSON.stringify(srcUrl('dashboard.mjs'))})\n${body}`)
}

describe('one number against the baseline', () => {
  const cases = {
    clsLabTiny: ['clsLab', 0, 0.001],
    clsJourneyTiny: ['cls', 0.0004, 0],
    inpWobble: ['inp', 80, 56],
    ttfbWobble: ['ttfb', 7, 5],
    ttfbBaselineSpike: ['ttfb', 6, 267],
    lcpBeyondP95: ['lcp', 3552, 2937],
    lcpBetweenFloors: ['lcp', 3200, 2937],
    perfFourPoints: ['perf', 90, 94],
    perfTwoPoints: ['perf', 92, 94],
    a11yOnePoint: ['a11y', 92, 93],
    unchanged: ['lcp', 2937, 2937],
  }
  const result = inBStore(
    `console.log(JSON.stringify(Object.fromEntries(Object.entries(${JSON.stringify(cases)}).map(([name, [key, now, before]]) => [name, deltaOf(key, now, before, 'mobile')]))))`,
  )

  it('calls a CLS move too small to see noise, though the measured floor was 0', () => {
    assert.equal(result.clsLabTiny.level, 'noise')
    assert.equal(result.clsJourneyTiny.level, 'noise')
  })

  it('calls an INP or TTFB move of 50 ms or less noise, though the measured floors were smaller', () => {
    assert.equal(result.inpWobble.level, 'noise')
    assert.equal(result.ttfbWobble.level, 'noise')
  })

  it('still reports a move far past the minimum - even one caused by a spike in the baseline', () => {
    assert.equal(result.ttfbBaselineSpike.level, 'signal')
    assert.equal(result.ttfbBaselineSpike.dir, 'improved')
    assert.equal(result.lcpBeyondP95.level, 'signal')
    assert.equal(result.lcpBeyondP95.dir, 'regressed')
  })

  it('keeps a measured floor that is bigger than the minimum', () => {
    assert.equal(result.lcpBetweenFloors.level, 'possible')
  })

  it('treats Perf moves of 2 points as noise and 3 to 5 as maybe', () => {
    assert.equal(result.perfTwoPoints.level, 'noise')
    assert.equal(result.perfFourPoints.level, 'possible')
  })

  it('gives A11y no minimum: one point is a check that changed', () => {
    assert.equal(result.a11yOnePoint.level, 'signal')
  })

  it('says same for an identical number', () => {
    assert.equal(result.unchanged.dir, 'same')
  })
})

describe('the per-metric roll-up', () => {
  const row = (pathname, values) => ({ device: 'mobile', pathname, checkIds: [], checks: [], ...values })
  // The baseline of the BStore test, and a rerun of the same code that drifted the way the reruns did.
  const baseline = [
    row('/', { lcp: 2937, ttfb: 5, inp: 56, perf: 94, a11y: 93, cls: 0, clsLab: 0 }),
    row('/products', { lcp: 4948, ttfb: 267, inp: 56, perf: 82, a11y: 96, cls: 0, clsLab: 0 }),
    row('/about-us', { lcp: 2818, ttfb: 5, inp: 48, perf: 95, a11y: 100, cls: 0, clsLab: 0.001 }),
  ]
  const rerun = [
    row('/', { lcp: 3552, ttfb: 6, inp: 80, perf: 90, a11y: 93, cls: 0, clsLab: 0 }),
    row('/products', { lcp: 4800, ttfb: 6, inp: 64, perf: 82, a11y: 96, cls: 0.0004, clsLab: 0 }),
    row('/about-us', { lcp: 2752, ttfb: 7, inp: 48, perf: 95, a11y: 100, cls: 0, clsLab: 0 }),
  ]
  const result = inBStore(
    `const c = compareRuns(${JSON.stringify(baseline)}, ${JSON.stringify(rerun)}, { devices: ['mobile'] })
     console.log(JSON.stringify({ metrics: Object.fromEntries(c.metrics.map((m) => [m.key, m])) }))`,
  )
  const m = result.metrics

  it('counts only real changes as better or worse', () => {
    assert.deepEqual([m.lcp.better, m.lcp.worse, m.lcp.maybe, m.lcp.withinNoise], [0, 1, 1, 1], '148 ms is just past the 147 ms p75: maybe')
    assert.deepEqual([m.inp.better, m.inp.worse, m.inp.withinNoise, m.inp.same], [0, 0, 2, 1])
    assert.deepEqual([m.clsLab.better, m.clsLab.worse, m.clsLab.withinNoise], [0, 0, 1])
    assert.deepEqual([m.perf.worse, m.perf.maybe, m.perf.same], [0, 1, 2])
  })

  it('names only a real change as the biggest regression or fix', () => {
    assert.equal(m.lcp.worst.pathname, '/')
    assert.equal(m.lcp.best, null, 'a 148 ms gain is only a maybe and 66 ms is noise - neither is named')
    assert.equal(m.inp.worst, null)
    assert.equal(m.ttfb.best.pathname, '/products')
  })

  it('leaves a metric with nothing real to name without a best or worst', () => {
    assert.equal(m.cls.best, null)
    assert.equal(m.cls.worst, null)
    assert.equal(m.a11y.same, 3)
  })
})

describe('the minimums themselves', () => {
  it('cover every timing, CLS and Perf, and leave A11y, BP and SEO strict', () => {
    const min = inBStore('console.log(JSON.stringify(MIN_CHANGE))')
    for (const key of ['lcp', 'fcp', 'si', 'tbt', 'ttfb', 'inp']) assert.equal(min[key], 50)
    assert.equal(min.cls, 0.01)
    assert.equal(min.clsLab, 0.01)
    assert.equal(min.perf, 2)
    for (const key of ['a11y', 'bp', 'seo']) assert.equal(min[key], undefined)
  })
})

describe('minimums set in the config', () => {
  const levels = `console.log(JSON.stringify({
    inp: deltaOf('inp', 80, 56, 'mobile').level,
    ttfb: deltaOf('ttfb', 7, 5, 'mobile').level,
    a11y: deltaOf('a11y', 92, 93, 'mobile').level,
    min: MIN_CHANGE,
  }))`

  it('replaces only the minimums it names, keeping the rest', () => {
    const result = inBStore(levels, { noise: { minChange: { inp: 10, a11y: 1 } } })
    assert.equal(result.min.inp, 10)
    assert.equal(result.min.ttfb, 50)
    assert.equal(result.inp, 'possible', '24 ms is past the 16 ms p75 once the minimum is 10, not 50')
    assert.equal(result.ttfb, 'noise')
    assert.equal(result.a11y, 'noise', 'a minimum of 1 point lets A11y ignore one-point moves')
  })

  it('never makes a floor smaller than what sitesweep noise measured', () => {
    const result = inBStore(`console.log(JSON.stringify(deltaOf('lcp', 3037, 2937, 'mobile')))`, { noise: { minChange: { lcp: 20 } } })
    assert.equal(result.level, 'noise', 'BStore measured a 147 ms p75 on LCP, so 100 ms stays noise')
  })

  it('does not count as setting flat floors, so each device keeps its own defaults', () => {
    const result = inBStore(`console.log(JSON.stringify(noiseFor('mobile').floors))`, { noise: { minChange: { lcp: 20 } } }, null)
    assert.deepEqual(result.lcp, [90, 132], 'the mobile default, not the older flat set')
  })

  it('refuses a name that is not a metric, instead of silently ignoring it', () => {
    assert.throws(() => inBStore(levels, { noise: { minChange: { lpc: 20 } } }), /noise\.minChange\.lpc .* is not a metric/)
  })

  it('refuses a minimum that is not a number of 0 or more', () => {
    assert.throws(() => inBStore(levels, { noise: { minChange: { lcp: -5 } } }), /should be a number of 0 or more/)
    assert.throws(() => inBStore(levels, { noise: { minChange: { lcp: '20' } } }), /should be a number of 0 or more/)
  })
})

describe('speed suggestions in the dashboard', () => {
  // Three pages, each with five Lighthouse suggestions. `fourth` is fourth on every page - the old
  // top-three cut counted it on none of them.
  const finding = (id) => ({ id, title: id, saving: '~100 ms', hasSaving: true, ms: 100, kb: 0 })
  const audit = (pathname) => JSON.stringify({ device: 'mobile', pathname, findings: ['a', 'b', 'c', 'fourth', 'e', 'interactive'].map(finding) })
  const result = () => {
    const dir = project({
      'sitesweep.config.mjs': config({ site: { origin: 'http://localhost:1' }, pages: { source: 'urls', urls: ['/'] } }),
      'out/data/audit/mobile__one.json': audit('/one'),
      'out/data/audit/mobile__two.json': audit('/two'),
      'out/data/audit/mobile__three.json': audit('/three'),
    })
    return evaluate(
      dir,
      `const { buildDashboard } = await import(${JSON.stringify(srcUrl('dashboard.mjs'))})
       const built = buildDashboard({ root: 'out', devices: ['mobile'] })
       console.log(JSON.stringify({ rowFixes: built.payload.rows.map((r) => r.fixes.length), fourth: built.payload.summary.fixes.find((f) => f.id === 'fourth'), total: built.payload.summary.fixesTotal }))`,
    )
  }

  it('keeps every suggestion, so one that is never in a top three is still counted on every page - and drops measurements that fix nothing', () => {
    const { rowFixes, fourth, total } = result()
    assert.deepEqual(rowFixes, [5, 5, 5])
    assert.equal(fourth?.pages, 3)
    assert.equal(total, 5)
  })
})

describe('failed checks against a smaller baseline', () => {
  // The baseline measured 2 pages; this run measured those 2 and 3 more. Every page lacks a meta
  // description, and /a newly fails contrast. Only the 2 shared pages may be compared.
  const meta = { key: 'seo|meta-description', id: 'meta-description', title: 'No meta description' }
  const contrast = { key: 'accessibility|color-contrast', id: 'color-contrast', title: 'Low contrast' }
  const row = (pathname, checks) => ({ device: 'mobile', pathname, checks, checkIds: checks.map((c) => c.key) })
  const baseline = [row('/a', [meta]), row('/b', [meta])]
  const rerun = [row('/a', [meta, contrast]), row('/b', [meta]), row('/c', [meta, contrast]), row('/d', [meta]), row('/e', [meta])]

  it('counts only pages both runs measured, so new pages are not read as the problem spreading', () => {
    const c = inBStore(
      `const c = compareRuns(${JSON.stringify(baseline)}, ${JSON.stringify(rerun)}, { devices: ['mobile'] })
       console.log(JSON.stringify({ checkPages: c.checkPages, checks: c.checks.map((x) => [x.id, x.before, x.after, x.status]), added: c.pagesAdded.length }))`,
    )
    assert.equal(c.checkPages, 2)
    assert.equal(c.added, 3)
    assert.deepEqual(c.checks.find((x) => x[0] === 'meta-description'), ['meta-description', 2, 2, 'same'], 'not 2 -> 5')
    assert.deepEqual(c.checks.find((x) => x[0] === 'color-contrast'), ['color-contrast', 0, 1, 'new'], 'only /a counts, not /c')
  })
})

describe('desktop targets', () => {
  it('grades lab TBT, FCP and Speed Index on desktop with Lighthouse desktop targets, and the rest the same', () => {
    const r = inBStore(
      `const out = {
         mobileTbt: deltaOf('tbt', 250, 180, 'mobile').band,
         desktopTbt: deltaOf('tbt', 250, 180, 'desktop').band,
         desktopFcp: deltaOf('fcp', 1700, 1200, 'desktop').band,
         tabletFcp: deltaOf('fcp', 1700, 1200, 'tablet').band,
         desktopLcp: deltaOf('lcp', 2400, 1300, 'desktop').band,
       }
       console.log(JSON.stringify(out))`,
    )
    assert.equal(r.mobileTbt, 'good->warn', 'mobile: 200 ms is the good line')
    assert.equal(r.desktopTbt, null, 'desktop: 180 and 250 are both past the 150 ms good line')
    assert.equal(r.desktopFcp, 'warn->bad', 'desktop FCP: good under 0.93 s, poor over 1.6 s')
    assert.equal(r.tabletFcp, null, "tablet runs in Lighthouse's mobile mode, so mobile targets")
    assert.equal(r.desktopLcp, null, 'LCP is a Core Web Vital: one target on every device')
  })

  it('lists both sets of targets in the legend', () => {
    const dir = project({
      'sitesweep.config.mjs': config({ site: { origin: 'http://localhost:1' }, pages: { source: 'urls', urls: ['/'] } }),
      'out/data/audit/mobile__one.json': JSON.stringify({ device: 'mobile', pathname: '/one', findings: [] }),
    })
    const html = evaluate(
      dir,
      `const { readFileSync } = await import('node:fs')
       const { buildDashboard } = await import(${JSON.stringify(srcUrl('dashboard.mjs'))})
       const built = buildDashboard({ root: 'out', devices: ['mobile'] })
       console.log(JSON.stringify(readFileSync(built.file, 'utf8')))`,
    )
    assert.match(html, /Targets \(good \/ poor\): LCP 2\.5 \/ 4 s · CLS 0\.1 \/ 0\.25 · INP 200 \/ 500 ms · TTFB 800 \/ 1800 ms · FCP 1\.8 \/ 3 s · TBT 200 \/ 600 ms · Speed Index 3\.4 \/ 5\.8 s · scores 90 \/ 50\./)
    assert.match(html, /On desktop \(Lighthouse(&apos;|&#39;|')s desktop mode/)
    assert.match(html, /FCP 0\.9 \/ 1\.6 s · Speed Index 1\.3 \/ 2\.3 s · TBT 150 \/ 350 ms/)
  })
})

describe('the first run', () => {
  it('says plainly that there is nothing to compare yet and what happens next', () => {
    const lines = inBStore(
      `const { summaryLines } = await import(${JSON.stringify(srcUrl('dashboard.mjs'))})
       console.log(JSON.stringify(summaryLines({ summary: { checks: [], checksAgedRows: 0, rows: 1, comparison: null }, rows: [] })))`,
    ).join('\n')
    assert.match(lines, /nothing to compare yet - this is the first run/)
    assert.match(lines, /kept as the "before" automatically/)
  })
})
