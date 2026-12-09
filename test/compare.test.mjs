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

/** Runs `body` (which can use deltaOf, compareRuns and MIN_CHANGE) in a project with BStore's noise. */
function inBStore(body) {
  const dir = project({
    'sitesweep.config.mjs': config({ site: { origin: 'http://localhost:4173' } }),
    'sitesweep-noise.json': JSON.stringify(NOISE_FILE),
  })
  return evaluate(dir, `const { deltaOf, compareRuns, MIN_CHANGE } = await import(${JSON.stringify(srcUrl('dashboard.mjs'))})\n${body}`)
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
