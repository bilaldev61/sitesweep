import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import survey, { configSource, projectRoot } from '../../config.mjs'
import { surveyLimit } from './settings.ts'

/**
 * The page list the full-site survey walks.
 *
 * Where it comes from is `pages.source` in survey.config.mjs: 'sitemap' parses the generated file,
 * 'urls' takes the list written in the config. Both end up as the same thing here - a set of
 * pathnames with a type each - so nothing downstream knows which was used.
 *
 * Why the sitemap when there is one: the catalog is data, so the only honest inventory of pages is
 * the one the generator builds from the running site. Reading it here means the survey and the
 * search engines see the same set, and a new route turns up in the next census by itself.
 *
 * Why from disk instead of over HTTP: Playwright collects tests synchronously when it loads a
 * spec file, and one test per page is what makes a failure name the page it happened on. A fetch
 * would have to be awaited before `test()` could be called, which Playwright does not allow.
 *
 * Why pathnames and never the host: `<loc>` carries whatever the generator was told when the file
 * was written, and `sitesweep` measures the origin the config started. Keeping only the
 * pathname makes the survey immune to a sitemap generated for another port or a real domain - a
 * mismatch that would otherwise audit a different build than the one the run claims to measure.
 */

/** `pages.types[].type` / `pages.fallbackType` are free text, so a site names its own groups. */
export type PageType = string

export type SurveyPage = {
  /** Path only, with any query string dropped. This is the join key between the two instruments. */
  pathname: string
  type: PageType
  /** Readable name for a report line, derived from the path rather than from seeded product data. */
  label: string
}

/** frontend root, resolved from this file so the read does not depend on the working directory. */
const PROJECT = projectRoot
const SITEMAP_FILE = path.join(PROJECT, String(survey.pages.sitemap))
const ROBOTS_FILE = path.join(PROJECT, String(survey.pages.robots))

/**
 * Login-only paths, straight from robots.txt.
 *
 * The generated sitemap already omits them, but the two lists are written by different people, so
 * the survey re-applies the exclusion instead of trusting the file above it: an authenticated page
 * renders a redirect rather than content, and Lighthouse would score the redirect.
 */
function readDisallowed(file = ROBOTS_FILE): string[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter((line) => /^disallow:/i.test(line))
    .map((line) => line.slice(line.indexOf(':') + 1).trim())
    .filter((value) => value.length > 1)
}

function readLocs(file = SITEMAP_FILE): string[] {
  if (!existsSync(file)) {
    throw new Error(
      `${file} does not exist, so there is no page list to survey.\n` +
        'Capture it from the running site first:\n\n' +
        `    ${survey.site.serve.sitemap}\n\n` +
        `Or name the pages in ${configSource} (pages.source = 'urls', pages.urls = [...]).`,
    )
  }
  const xml = readFileSync(file, 'utf8')
  const locs: string[] = []
  for (const match of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) locs.push(match[1])
  if (locs.length === 0)
    throw new Error(`${file} contains no <loc> entries - run \`${survey.site.serve.sitemap}\` to regenerate it.`)
  return locs
}

/** Trailing slash, except on the root, so `/products/` and `/products` become one page. */
function normalize(value: string): string {
  const clean = value.startsWith('/') ? value : `/${value}`
  return clean.length > 1 ? clean.replace(/\/+$/, '') || '/' : '/'
}

/** First matching `pages.types` pattern wins; anything unmatched is `pages.fallbackType`. */
function classify(pathname: string): PageType {
  for (const rule of survey.pages.types as Array<{ type: string; pattern: string }>) {
    if (new RegExp(rule.pattern).test(pathname)) return rule.type
  }
  return String(survey.pages.fallbackType)
}

/** `<type> <last segment>`, except the root, where the leaf would be empty. */
function labelFor(pathname: string, type: PageType): string {
  const leaf = pathname.split('/').filter(Boolean).at(-1) ?? 'home'
  return pathname === '/' ? `${type} /` : `${type} ${leaf}`
}

/** An absolute `<loc>` and a configured `/path` both reduce to a pathname plus a query flag. */
function splitEntry(value: string): { pathname: string; hasQuery: boolean } | null {
  const raw = value.trim()
  if (!raw) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const url = new URL(raw)
      return { pathname: url.pathname, hasQuery: url.search !== '' }
    } catch {
      // A malformed absolute URL is useless to a crawler too; skip it quietly rather than
      // failing a census over one line of somebody else's sitemap.
      return null
    }
  }
  const [pathname, query] = raw.replace(/#.*$/, '').split('?')
  return { pathname, hasQuery: Boolean(query) }
}

let cached: SurveyPage[] | null = null

/**
 * Every page the survey should visit, in source order, deduplicated and without query variants.
 *
 * `pages.extraUrls` is appended after the source list and then filtered by the same rules, so an extra
 * the sitemap already carries lands in `droppedHost` rather than becoming a second measurement, and one
 * that is genuinely missing lands as a page. `source` alone was either/or, which forced a census to
 * inherit an SEO inventory's blind spots.
 *
 * Memoised: it is read once at collection time for each spec file and again inside the tests, and
 * a second parse of the same 300-line file would only add a chance to disagree with the first.
 */
export function surveyPages(): SurveyPage[] {
  if (cached) return cached

  const fromSitemap = survey.pages.source !== 'urls'
  const extras = (survey.pages.extraUrls as string[] | undefined) ?? []
  const entries = [
    ...(fromSitemap ? readLocs() : (survey.pages.urls as string[])).map((url) => ({ url, extra: false })),
    ...extras.map((url) => ({ url, extra: true })),
  ]
  const disallowed = readDisallowed()
  const seen = new Set<string>()
  const pages: SurveyPage[] = []
  let droppedQuery = 0
  let droppedAuth = 0
  let droppedHost = 0
  let extrasAdded = 0

  for (const { url, extra } of entries) {
    const split = splitEntry(url)
    if (!split) continue
    // `?category=action-cameras` is the same document as `/products`, so it is not a page. Counting
    // it as one is how a survey ends up reporting 80 routes for a 49-page storefront.
    if (split.hasQuery) {
      droppedQuery += 1
      continue
    }

    const pathname = normalize(split.pathname)
    if (disallowed.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
      droppedAuth += 1
      continue
    }
    if (seen.has(pathname)) {
      droppedHost += 1
      continue
    }

    seen.add(pathname)
    const type = classify(pathname)
    pages.push({ pathname, type, label: labelFor(pathname, type) })
    if (extra) extrasAdded += 1
  }

  const limit = surveyLimit()
  const taken = limit > 0 ? pages.slice(0, limit) : pages

  const notes = [
    `${taken.length} pages from ${fromSitemap ? path.relative(process.cwd(), SITEMAP_FILE) : `${configSource} (pages.urls)`}`,
    `dropped ${droppedQuery} query-string ${droppedQuery === 1 ? 'variant' : 'variants'}`,
    `dropped ${droppedAuth} login-only ${droppedAuth === 1 ? 'path' : 'paths'} (robots.txt Disallow)`,
    `dropped ${droppedHost} duplicate ${droppedHost === 1 ? 'path' : 'paths'}`,
    ...(extras.length > 0
      ? [`${extrasAdded} of ${extras.length} pages.extraUrls ${extras.length === 1 ? 'was' : 'were'} not in the source list`]
      : []),
  ]
  if (limit > 0) notes.push(`limited to --limit=${limit}`)
  console.log(`[survey] ${notes.join(', ')}`)

  cached = taken
  return taken
}
