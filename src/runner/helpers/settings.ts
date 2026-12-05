/**
 * Every switch the browser suite reads, in one place.
 *
 * The suite refuses to run rather than guessing: an automation that points at the
 * wrong host is how a "test" ends up writing to production data, so the origin check
 * lives here and is called from both the config factory and the global setup.
 *
 * What site is under test is not decided here: every value comes from survey.config.mjs.
 */
import survey, { configSource } from '../../config.mjs'

export type Target = 'dev' | 'preview' | 'custom'

/** The origins this project's own tooling serves, named once in survey.config.mjs. */
const DEV_ORIGIN = survey.site.devOrigin
const PREVIEW_ORIGIN = survey.site.previewOrigin
const DEFAULT_API_ORIGIN = survey.site.apiOrigin

/** Hosts a browser test may treat as "not the public internet". */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * Every switch is `${envPrefix}_NAME`, resolved here.
 *
 * The prefix is configurable rather than hardcoded because the suite is a tool that may point at a
 * second site: two runs on one machine must not inherit each other's worker count, budget or safety
 * flags just because they happen to use the same variable name.
 */
export function envKey(name: string): string {
  return `${survey.envPrefix}_${name}`
}

/** Read a switch with the site's prefix applied, so callers never spell the prefix. */
export function envValue(name: string): string {
  return (process.env[envKey(name)] ?? '').trim()
}

function flag(name: string): boolean {
  const value = envValue(name).toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

export function readTarget(): Target {
  const raw = envValue('TARGET').toLowerCase() || 'dev'
  if (raw !== 'dev' && raw !== 'preview' && raw !== 'custom') {
    throw new Error(
      `${envKey('TARGET')} must be "dev", "preview" or "custom" (got "${raw}").\n` +
        `  dev     -> the dev server on ${DEV_ORIGIN} (functional journeys)\n` +
        `  preview -> a production build served by the preview command on ${PREVIEW_ORIGIN} (Core Web Vitals)\n` +
        `  custom  -> the URL in ${envKey('BASE_URL')}, for a deployment you do not build`,
    )
  }
  return raw as Target
}

/**
 * Whether the site is something already being served rather than a build this run owns.
 *
 * This is what a second site (a local WordPress, a staging host) looks like to the suite: an origin in
 * survey.config.mjs, no build, no webServer block, no assumption about how it was produced.
 */
export function usesExternalOrigin(): boolean {
  return Boolean((survey.site.origin as string | null) ?? '')
}

/**
 * Resolves the origin under test.
 *
 * `site.origin` in survey.config.mjs wins over the target's own port, and `${prefix}_BASE_URL` still
 * beats both so a one-off run can point elsewhere without editing the config. For the local targets the
 * override is refused rather than honoured: silently letting it win would decouple the visited origin
 * from the one the webServer block starts, and a run that measures a port nobody built is worse than a
 * run that fails.
 */
export function resolveBaseUrl(): string {
  const external = (survey.site.origin as string | null) ?? null
  const override = envValue('BASE_URL')

  if (external) return override || external

  const target = readTarget()
  if (target === 'custom') {
    if (!override) {
      throw new Error(
        `${envKey('TARGET')}=custom needs a URL: set ${envKey('BASE_URL')} (for example https://staging.example.com)\n` +
          `or name it once in ${configSource} (site.origin).`,
      )
    }
    return override
  }

  if (override && override !== (target === 'preview' ? PREVIEW_ORIGIN : DEV_ORIGIN)) {
    throw new Error(
      `${envKey('BASE_URL')}="${override}" conflicts with ${envKey('TARGET')}="${target}".\n` +
        `Either drop ${envKey('BASE_URL')}, or set ${envKey('TARGET')}=custom to visit an arbitrary origin,\n` +
        `or name the origin once in ${configSource} (site.origin).`,
    )
  }

  return target === 'preview' ? PREVIEW_ORIGIN : DEV_ORIGIN
}

export function resolveApiBaseUrl(): string {
  return envValue('API_URL') || DEFAULT_API_ORIGIN
}

export function originOf(url: string): URL {
  try {
    return new URL(url)
  } catch {
    throw new Error(`"${url}" is not an absolute URL (it needs a scheme, e.g. ${DEV_ORIGIN}).`)
  }
}

export function isLocalOrigin(url: string): boolean {
  return LOCAL_HOSTS.has(originOf(url).hostname.toLowerCase())
}

/**
 * The safety gate. Returns human-readable warnings, throws to abort the whole run.
 *
 * Two separate opt-ins exist because the two risks are different: `ALLOW_WRITE_OPS`
 * lets a journey create a cart row, `ALLOW_ENQUIRY_SUBMIT` lets a journey POST to
 * /contact. Both are meaningless against a host you do not control, so they are
 * refused there even when explicitly requested.
 */
export function checkSafetyGuards(): string[] {
  const base = resolveBaseUrl()
  const local = isLocalOrigin(base)
  const warnings: string[] = []

  if (!local) {
    if (!flag('ALLOW_REMOTE')) {
      throw new Error(
        `Refusing to drive ${base}: the host is not local.\n` +
          'Automated journeys must not run against production. Start the local stack, or\n' +
          `point at a staging deployment with ${envKey('TARGET')}=custom + ${envKey('ALLOW_REMOTE')}=1.`,
      )
    }
    if (envValue('CONFIRM_NOT_PRODUCTION') !== 'staging') {
      throw new Error(
        `Refusing to drive ${base}: a remote host needs a second confirmation.\n` +
          `Set ${envKey('CONFIRM_NOT_PRODUCTION')}=staging once you have checked that this origin\n` +
          'is a staging deployment with disposable data.',
      )
    }
    warnings.push(`Remote origin ${base} accepted because ${envKey('ALLOW_REMOTE')}=1 and ${envKey('CONFIRM_NOT_PRODUCTION')}=staging.`)

    // These two would create rows on a host someone else may be measuring, so a
    // flag alone is not enough to unlock them.
    if (flag('ALLOW_WRITE_OPS')) {
      throw new Error(`${envKey('ALLOW_WRITE_OPS')} is only honoured on a local origin, so a run cannot add rows to a shared database.`)
    }
    if (flag('ALLOW_ENQUIRY_SUBMIT')) {
      throw new Error(`${envKey('ALLOW_ENQUIRY_SUBMIT')} is only honoured on a local origin, so a test run can never queue a real enquiry.`)
    }
  }

  if (flag('ALLOW_WRITE_OPS')) {
    warnings.push(`${envKey('ALLOW_WRITE_OPS')} is on: the cart button is clicked and rows are created in the local database.`)
  }
  if (flag('ALLOW_ENQUIRY_SUBMIT')) {
    warnings.push(`${envKey('ALLOW_ENQUIRY_SUBMIT')} is on: the contact form is really POSTed (to the local mail log).`)
  }
  if (process.env.CI) {
    warnings.push('CI is set; the suite still refuses production origins and still skips writes by default.')
  }

  return warnings
}

export function allowsWriteOps(): boolean {
  return flag('ALLOW_WRITE_OPS') && isLocalOrigin(resolveBaseUrl())
}

export function allowsEnquirySubmit(): boolean {
  return flag('ALLOW_ENQUIRY_SUBMIT') && isLocalOrigin(resolveBaseUrl())
}

/**
 * How many browsers run at once.
 *
 * `budgets.workers` in survey.config.mjs, which is 1 for this site, and the reason is the backend
 * rather than Playwright: `php artisan serve` is the single-threaded built-in web server, so two
 * contexts each asking for categories, banners and products on first paint queue behind one another
 * until a fetch is abandoned and the storefront shows its "Could not reach the server" card. A host
 * that serves concurrent requests raises the number in the config instead of in the shell:
 *
 *     $env:BSTORE_WORKERS = '2'; npm run test:browser:desktop
 */
export function workerCount(): number {
  const raw = envValue('WORKERS')
  if (!raw) return survey.budgets.workers
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${envKey('WORKERS')} must be a positive integer (got "${raw}").`)
  }
  return parsed
}

/**
 * Whether this run should also audit the key routes with Lighthouse.
 *
 * Set by playwright.audit.config.ts through the config factory rather than by the shell, so
 * `npm run test:browser:audit` behaves identically in PowerShell, bash and CI. Off by default
 * on purpose: a Lighthouse pass measures about fifteen seconds per route once Chrome is up,
 * which belongs in an audit run rather than in every functional journey.
 */
export function lighthouseAudits(): boolean {
  return flag('LIGHTHOUSE')
}

/**
 * How many pages the full-site survey should visit, set by `sitesweep --limit=3`.
 *
 * It exists so the plumbing can be checked on three pages in a minute instead of on forty-nine
 * in twenty minutes. Unset, the survey takes the whole sitemap, which is the point of the command.
 */
export function surveyLimit(): number {
  const raw = envValue('SURVEY_LIMIT')
  if (!raw) return 0
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${envKey('SURVEY_LIMIT')} must be a positive integer (got "${raw}").`)
  }
  return parsed
}

/**
 * How the survey should handle the Chrome performance trace of each journey.
 *
 * `breach` is the default: record every journey, keep the file only where it was bad (INP over 200ms or
 * CLS over 0.1), because a trace is several megabytes. `BSTORE_SURVEY_TRACE=0` switches recording off,
 * which is how its cost gets measured rather than argued about. `BSTORE_SURVEY_TRACE=all` keeps every
 * file: it exists to check the save path and what a clean page's trace costs before a census has to
 * breach anything to find out.
 */
export function surveyTraces(): 'off' | 'breach' | 'all' {
  const raw = envValue('SURVEY_TRACE').toLowerCase()
  if (raw === '0' || raw === 'false' || raw === 'no') return 'off'
  return raw === 'all' ? 'all' : 'breach'
}

/** Published product count, probed once by global-setup. */
export function productTotal(): number {
  return Number(envValue('PRODUCT_TOTAL') || '0')
}
