import process from 'node:process'
import survey from '../config.mjs'
import { checkOrigin, envKey, readTarget, resolveApiBaseUrl, resolveBaseUrl, usesExternalOrigin, workerCount } from './helpers/settings.ts'
import { readGuarded } from './helpers/sitemap.ts'
import { apiBudget, limitPerMinute } from './helpers/throttle.ts'

/**
 * Runs once per suite, before any browser starts, and aborts the whole run if this
 * machine is not in the state the journeys assume.
 *
 * Note the order Playwright uses: globalSetup runs BEFORE the webServer block starts the
 * frontend. So only the backend - which this suite never launches, because serve.ps1
 * deliberately refuses to join an already-bound port - is probed here. The storefront is
 * verified inside the journeys, where a failure names the page it could not load.
 *
 * What is probed, and how the content count is read out of the answer, comes from
 * `pages.probe` in survey.config.mjs. A site with no JSON catalog sets it to null and this
 * whole check steps aside, because "the API is down" is not a finding about a WordPress theme.
 */

/** Shape of the startup probe as the config declares it. */
type ProbeSpec = { path: string; totalField: string; minTotal: number }

// Read like a sitemap (readGuarded): a plain fetch would follow a redirect from the API anywhere.
async function probe(url: string): Promise<{ ok: boolean; status: number; json: unknown }> {
  try {
    const { status, text } = await readGuarded(url, 'application/json')
    const ok = status >= 200 && status <= 299
    let json: unknown = null
    if (ok) {
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
    }
    return { ok, status, json }
  } catch {
    return { ok: false, status: 0, json: null }
  }
}

/** Follow a dotted path (`meta.total`) through a response body, so the field name stays config data. */
function pickValue(source: unknown, dottedPath: string): number | null {
  let node: unknown = source
  for (const part of dottedPath.split('.')) {
    if (typeof node !== 'object' || node === null) return null
    node = (node as Record<string, unknown>)[part]
  }
  return typeof node === 'number' ? node : null
}

async function globalSetup(): Promise<void> {
  checkOrigin()
  const base = resolveBaseUrl()
  const target = readTarget()
  const api = resolveApiBaseUrl()
  const probeSpec = (survey.pages.probe as ProbeSpec | null) ?? null
  let total: number | null = null

  if (probeSpec) {
    // The backend has to already be running: the hint printed on failure is the project's own.
    const result = await probe(`${api.replace(/\/$/, '')}${probeSpec.path}`)
    if (!result.ok) {
      throw new Error(
        `The site API at ${api} is not answering (status ${result.status || 'unreachable'}).\n` +
          'Start it first - this suite never launches it, because two servers\n' +
          'on one port silently disagree about the configuration they started with:\n\n' +
          `    ${survey.site.startHint}\n`,
      )
    }

    total = pickValue(result.json, probeSpec.totalField) ?? 0
    if (total < probeSpec.minTotal) {
      throw new Error(
        `The API answers but reports ${total} items at ${probeSpec.totalField} (${probeSpec.path}); the survey needs at least ${probeSpec.minTotal}.\n` +
          `Seed the catalog (${survey.site.startHint}) or set pages.probe to null in survey.config.mjs.`,
      )
    }

    process.env[envKey('PRODUCT_TOTAL')] = String(total)
  }

  // Labelled as the configured value, because a --workers flag on the command line wins.
  console.log(
    `[browser] target=${target} base=${base}` +
      (probeSpec ? ` api=${api}${total === null ? '' : ` products=${total}`}` : ' api=none (pages.probe is off)') +
      ` ${envKey('WORKERS')}=${workerCount()}`,
  )
  // The host throttles its API per IP, and every context in the run
  // shares one IP, so the suite paces itself against this number instead of earning 429s.
  console.log(
    limitPerMinute() > 0
      ? `[browser] api budget: ${apiBudget(workerCount())} requests/minute per worker (${envKey('API_BUDGET')} overrides the configured ${limitPerMinute()})`
      : '[browser] api budget: unlimited - budgets.rateLimitPerMinute is 0, so no pacing',
  )
  if (usesExternalOrigin()) {
    console.log(`[browser] measuring site.origin ${base} as served - nothing is built or started`)
  } else if (target !== 'custom') {
    console.log(`[browser] ${target === 'preview' ? 'building and serving the preview command' : 'using the dev server'} at ${base}`)
  }
}

export default globalSetup
