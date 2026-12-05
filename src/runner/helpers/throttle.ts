import survey from '../../config.mjs'
import { envValue } from './settings.ts'

/**
 * Pacing against whatever the site's own request limit is.
 *
 * The number, the window it applies to, the path that identifies an API response and the words a
 * throttled page renders all come from `budgets` in survey.config.mjs, because they are facts about the
 * site rather than about the tool. For BStore: the backend throttles every /api/v1 route at 60 requests
 * per minute per client IP (bootstrap/app.php calls `throttleApi()`, and the 'api' limiter in
 * AppServiceProvider sets `Limit::perMinute(60)`), keyed by IP - so all browser contexts in a run share
 * one budget, and a storefront page costs five of those requests before you touch it.
 *
 * These journeys are meant to look like a shopper, not like a load test, so the suite does not try to
 * outrun the limiter. It recognises the response, waits one window, and says so in the report. A host
 * that does not throttle sets `rateLimitPerMinute: 0` and every wait in here becomes a no-op.
 */

/** One full limiter window, plus a second for the clock to roll over. */
export const RATE_LIMIT_WINDOW_MS = survey.budgets.windowMs + 1_000


/** Counted per worker process; the fixture attributes them to the test that saw them. */
export const throttle = { recoveries: 0 }

/**
 * Requests the backend allows per window, and the window itself.
 *
 * `${prefix}_API_BUDGET` exists so that raising Limit::perMinute() in AppServiceProvider is a
 * one-line change on each side instead of two: unset, the suite paces against the configured 60.
 */
const WINDOW_MS = survey.budgets.windowMs

export function limitPerMinute(): number {
  const raw = envValue('API_BUDGET')
  const parsed = Number(raw)
  if (raw && Number.isInteger(parsed) && parsed > 0) return parsed
  return survey.budgets.rateLimitPerMinute
}

/**
 * What one worker spends per window: the limit, held back by `budgets.headroomFactor` for the requests
 * a navigation makes before any assertion runs, divided by the number of workers sharing the IP.
 *
 * A limit of 0 means the host does not throttle, so the budget is unlimited and nothing ever waits.
 */
export function apiBudget(workers = 1): number {
  const limit = limitPerMinute()
  if (limit <= 0) return Number.POSITIVE_INFINITY
  return Math.max(
    survey.budgets.minPerWorker,
    Math.floor((limit * survey.budgets.headroomFactor) / Math.max(1, workers)),
  )
}

/** Timestamps of the API responses this worker has seen, oldest first. */
const stamps: number[] = []

/**
 * What a single journey costs, learned from the journeys themselves.
 *
 * A first paint asks for site, categories, banners, products and recommendations; a search
 * adds the autocomplete calls. The configured default covers that without measuring, and once a
 * worker has seen a more expensive test it reserves for that one instead - which is what keeps a
 * test's own spend from overflowing the window it is about to enter.
 */
const TYPICAL_SPEND = survey.budgets.typicalSpend
let observedSpend = 0

export function recordApiCalls(count: number): void {
  const now = Date.now()
  for (let index = 0; index < count; index += 1) stamps.push(now)
  observedSpend = Math.max(observedSpend, count)
}

/** Drop the stamps that have aged out of the window, then report what is left. */
function spentInWindow(): number {
  const cutoff = Date.now() - WINDOW_MS
  while (stamps.length > 0 && stamps[0] < cutoff) stamps.shift()
  return stamps.length
}

/**
 * Sleeps until this worker is back inside its share of the window, and reports how long it
 * waited. Pacing the suite is cheaper and more honest than letting it earn 429s: the journeys
 * are meant to look like a shopper, and a shopper does not spend sixty API calls a minute.
 *
 * `reserve` is the spend expected next, so the headroom is checked BEFORE a journey starts
 * rather than only after the previous one; accounting for it afterwards is what let a
 * well-behaved run overflow the window on its last few tests.
 */
export async function waitForApiHeadroom(budget: number, reserve = observedSpend || TYPICAL_SPEND): Promise<number> {
  if (!Number.isFinite(budget)) return 0
  let waited = 0
  while (waited < WINDOW_MS + 5_000) {
    if (spentInWindow() + reserve <= budget) return waited
    await new Promise((resolve) => setTimeout(resolve, 500))
    waited += 500
  }
  return waited
}
