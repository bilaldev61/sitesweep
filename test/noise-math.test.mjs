// The arithmetic behind `sitesweep noise`: floors, and which one-off results are left out.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { computeNoise } from '../src/noise-math.mjs'

/**
 * Runs as computeNoise takes them: one Map per run. `pages` is { metric: [[run1, run2, ...], ...] },
 * one inner list per page, all on one device.
 */
function runsOf(pages) {
  const [metric] = Object.keys(pages)
  const lists = pages[metric]
  return lists[0].map((_, run) => new Map(lists.map((values, page) => [`mobile__/p${page}`, { [metric]: values[run] }])))
}

const noise = (metric, lists) => computeNoise(runsOf({ [metric]: lists }), [metric])

describe('one-off unlucky loads', () => {
  it('leaves out a value far from runs that agree with each other', () => {
    const { outliers } = noise('lcp', [[744, 745, 2111]])
    assert.equal(outliers.length, 1)
    assert.deepEqual(outliers[0], { metric: 'lcp', page: '/p0', device: 'mobile', run: 3, value: 2111, others: [744, 745] })
  })

  it('catches a jump on slow-phone timings too (a quarter of the value is enough)', () => {
    assert.equal(noise('lcp', [[2839, 2860, 3953]]).outliers.length, 1)
  })

  it('keeps a page whose runs simply spread out', () => {
    assert.deepEqual(noise('lcp', [[2713, 2955, 2970]]).outliers, [])
  })

  it('keeps a page whose runs disagree with each other', () => {
    assert.deepEqual(noise('lcp', [[700, 1200, 1900]]).outliers, [])
  })

  it('never calls a few milliseconds an outlier', () => {
    assert.deepEqual(noise('ttfb', [[2, 3, 9]]).outliers, [])
  })

  it('cannot tell which run is odd with only two', () => {
    assert.deepEqual(noise('lcp', [[700, 2000]]).outliers, [])
  })

  it('judges scores in points: 21 points is an outlier, 4 is not', () => {
    assert.equal(noise('perf', [[99, 99, 78]]).outliers.length, 1)
    assert.deepEqual(noise('perf', [[99, 99, 95]]).outliers, [])
  })

  it('judges CLS on its own scale', () => {
    assert.equal(noise('clsLab', [[0, 0, 0.066]]).outliers.length, 1)
    assert.deepEqual(noise('clsLab', [[0, 0, 0.03]]).outliers, [])
  })

  it('keeps everything when too many pages have one - the metric is unstable, not unlucky', () => {
    const pages = Array.from({ length: 10 }, (_, i) => (i < 4 ? [700, 701, 2000] : [700, 705, 710]))
    const result = noise('lcp', pages)
    assert.deepEqual(result.outliers, [])
    assert.deepEqual(result.unstable, [{ key: 'lcp', pages: 4, of: 10 }])
    assert.equal(result.noise.lcp[1] > 1000, true, 'the large wobble must show the instability')
  })

  it('removes the outlier from the floor it would otherwise decide', () => {
    const steady = Array.from({ length: 4 }, () => [700, 705, 710])
    assert.equal(noise('lcp', [...steady, [744, 745, 2111]]).noise.lcp[1] < 100, true)
  })
})

describe('floors', () => {
  it('is [p75, p95] of the run-to-run differences, by nearest rank', () => {
    // Five pages, two runs: differences 10, 20, 30, 40, 50.
    const result = noise('lcp', [[100, 110], [100, 120], [100, 130], [100, 140], [100, 150]])
    assert.deepEqual(result.noise.lcp, [40, 50])
    assert.equal(result.pairs.lcp, 5)
  })

  it('sets no floor from fewer than five differences, and says how many there were', () => {
    const result = noise('lcp', [[100, 110], [100, 120]])
    assert.equal(result.noise.lcp, null)
    assert.equal(result.pairs.lcp, 2)
  })

  it('skips pages where a run has no value', () => {
    const result = noise('inp', [[null, null, null], [40, 48, 48], [56, 56, 64]])
    assert.equal(result.pairs.inp, 6)
  })

  it('keeps CLS to three decimals', () => {
    const result = noise('cls', [[0, 0.0123], [0, 0.0123], [0, 0.0123], [0, 0.0123], [0, 0.0123]])
    assert.deepEqual(result.noise.cls, [0.012, 0.012])
  })

  it('computes every metric it is given, independently', () => {
    const run = (lcp, perf) => new Map([['desktop__/', { lcp, perf }], ['desktop__/a', { lcp, perf }], ['desktop__/b', { lcp, perf }]])
    const result = computeNoise([run(100, 90), run(110, 90), run(120, 90)], ['lcp', 'perf'])
    assert.deepEqual(result.noise.perf, [0, 0])
    assert.deepEqual(result.noise.lcp, [20, 20])
  })
})
