/**
 * The arithmetic behind `sitesweep noise`, kept apart from the runs so it can be checked on numbers
 * alone.
 *
 * For every page+device and metric there is one value per run. The wobble is |a - b| between every
 * pair of those values; a metric's floor is the [p75, p95] of all its wobbles across the pages.
 *
 * One unlucky load - a page that took 2111 ms once and 745 ms twice - would otherwise decide the p95
 * on its own: with three runs it is in two of the three pairs. So, with three or more runs, a value is
 * set aside as an outlier when the other runs of that page agree closely and it lands far away from
 * them. It is never dropped silently: every one is returned, to be printed and saved. And if a metric
 * has outliers on more than a fifth of its pages, none are set aside - that metric is simply unstable
 * on this site, which is exactly what its floor should say.
 */

export const SCORE_KEYS = new Set(['perf', 'a11y', 'bp', 'seo'])
export const CLS_KEYS = new Set(['cls', 'clsLab'])
/** Fewer differences than this and a p95 is one page's bad luck, not a floor. */
export const MIN_PAIRS = 5
/** How many times further than the other runs disagree with each other a value must land. */
const SPREAD_FACTOR = 4
/** More outliers than this share of a metric's pages means the metric is unstable, not unlucky. */
const MAX_OUTLIER_SHARE = 0.2

/** The smallest gap that can ever count as an outlier: below it, a difference is just ordinary wobble. */
function minimumGap(key, othersMedian) {
  if (SCORE_KEYS.has(key)) return 10
  if (CLS_KEYS.has(key)) return 0.05
  // Timings: a quarter of the page's usual value, and never under 50 ms - a jump from 2 ms to 9 ms is not one.
  return Math.max(50, 0.25 * Math.abs(othersMedian))
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** The one value among `entries` ({ run, value }) that sits far from all the others, or null. */
function findOutlier(key, entries) {
  if (entries.length < 3) return null
  let worst = null
  for (const entry of entries) {
    const others = entries.filter((other) => other !== entry).map((other) => other.value)
    const othersMedian = median(others)
    const othersSpread = Math.max(...others) - Math.min(...others)
    const gap = Math.abs(entry.value - othersMedian)
    if (gap >= minimumGap(key, othersMedian) && gap > SPREAD_FACTOR * othersSpread && (!worst || gap > worst.gap)) {
      worst = { ...entry, gap, others }
    }
  }
  return worst
}

const round = (key, value) => (CLS_KEYS.has(key) ? Number(value.toFixed(3)) : Math.round(value))
/** Nearest-rank percentile: a value that was actually observed, never an interpolated one. */
function percentile(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}

/**
 * `runs` is one Map per run, from "device__pathname" to a row holding the metric values.
 * Returns { noise, pairs, outliers, unstable }.
 */
export function computeNoise(runs, keys) {
  const ids = [...new Set(runs.flatMap((run) => [...run.keys()]))]
  const noise = {}
  const pairs = {}
  const outliers = []
  const unstable = []

  for (const key of keys) {
    const perPage = ids.map((id) => ({
      id,
      entries: runs.map((run, index) => ({ run: index + 1, value: run.get(id)?.[key] })).filter((entry) => typeof entry.value === 'number'),
    }))
    const found = perPage.map((page) => ({ page, outlier: findOutlier(key, page.entries) })).filter((item) => item.outlier)
    const measuredPages = perPage.filter((page) => page.entries.length >= 2).length
    const setAside = found.length <= Math.max(1, Math.floor(MAX_OUTLIER_SHARE * measuredPages)) ? found : []
    if (found.length && !setAside.length) unstable.push({ key, pages: found.length, of: measuredPages })

    const diffs = []
    for (const page of perPage) {
      const dropped = setAside.find((item) => item.page === page)?.outlier
      const values = page.entries.filter((entry) => entry !== undefined && !(dropped && entry.run === dropped.run)).map((entry) => entry.value)
      for (let a = 0; a < values.length; a += 1) {
        for (let b = a + 1; b < values.length; b += 1) diffs.push(Math.abs(values[a] - values[b]))
      }
    }
    for (const { page, outlier } of setAside) {
      const [device, ...rest] = page.id.split('__')
      outliers.push({ metric: key, page: rest.join('__'), device, run: outlier.run, value: round(key, outlier.value), others: outlier.others.map((value) => round(key, value)) })
    }

    const sorted = diffs.sort((a, b) => a - b)
    pairs[key] = sorted.length
    noise[key] = sorted.length >= MIN_PAIRS ? [round(key, percentile(sorted, 75)), round(key, percentile(sorted, 95))] : null
  }
  return { noise, pairs, outliers, unstable }
}
