import { existsSync, readFileSync, statSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import path from 'node:path'
import survey, { configSource, projectRoot } from '../../config.mjs'
import { surveyLimit, surveySample } from './settings.ts'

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
 * `pages.sitemap` is a file in the project or a URL. Either may be a sitemap index - the form
 * WordPress, Shopify and most large sites publish, a list of further sitemaps rather than of pages - in
 * which case every child is followed (see readLocs). `.xml.gz` is read as well as `.xml`.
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

const isUrl = (value: string) => /^https?:\/\//i.test(value)
/** A URL as written, or a file resolved against the config's folder. */
const locate = (value: unknown) => (isUrl(String(value)) ? String(value) : path.resolve(projectRoot, String(value)))
const SITEMAP_SOURCE = locate(survey.pages.sitemap)
const ROBOTS_SOURCE = survey.pages.robots ? locate(survey.pages.robots) : null

/** Sitemap indexes can nest; real ones stop at two levels, and a loop must not run forever. */
const MAX_DEPTH = 3
/** A guard against an index that lists thousands of children (a 50k-product store's archive). */
const MAX_SITEMAPS = 200

const FETCH_TIMEOUT_MS = 20_000

/**
 * The most a sitemap may be, before or after unzipping - the sitemap protocol's own limit. A site the
 * run does not control could otherwise send a few kilobytes that unzip to gigabytes and take the run's
 * memory with them.
 */
export const MAX_SITEMAP_BYTES = 50 * 1024 * 1024
const tooBig = (source: string) => new Error(`${source} is larger than ${MAX_SITEMAP_BYTES / 1024 / 1024} MB, the most a sitemap may be - not read`)

/** The body of a response, stopped as soon as it passes the limit instead of after it is all in memory. */
async function readCapped(response: Response, source: string): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > MAX_SITEMAP_BYTES) throw tooBig(source)
  if (!response.body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let size = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_SITEMAP_BYTES) {
      await reader.cancel()
      throw tooBig(source)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/** The most redirects one sitemap fetch follows, so a loop of redirects ends. */
const MAX_REDIRECTS = 5

/**
 * Fetches a URL, following redirects one at a time and only on the URL's own site.
 *
 * fetch would follow a redirect anywhere by itself, so a sitemap on the right site could still send
 * the run to `http://169.254.169.254/...` or another program on this machine by answering "moved".
 * Each hop is checked against the site the run asked for: http(s) only, same host with or without
 * `www.`, at most MAX_REDIRECTS hops. Anything else stops this fetch with the reason.
 */
async function fetchSameSite(source: string): Promise<Response> {
  let current = source
  for (let hop = 0; ; hop++) {
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }).catch((error: unknown) => {
      throw new Error(`could not fetch ${current}: ${error instanceof Error ? error.message : String(error)}`)
    })
    const location = response.headers.get('location')
    if (response.status < 300 || response.status > 399 || !location) return response
    await response.body?.cancel()
    if (hop >= MAX_REDIRECTS) throw new Error(`${source} redirected more than ${MAX_REDIRECTS} times`)
    let next: string
    try {
      next = new URL(location, current).href
    } catch {
      throw new Error(`${current} redirected to an address that is not valid: ${location}`)
    }
    if (!isUrl(next)) throw new Error(`${current} redirected to ${next}, which is not an http(s) address - only those are followed`)
    if (siteOf(next) !== siteOf(source))
      throw new Error(`${current} redirected to ${next}, on another site than ${new URL(source).hostname} - redirects are only followed on the same site`)
    current = next
  }
}

/** Reads a file or a URL; gunzips when the bytes say gzip, whatever the name says. */
async function readSource(source: string): Promise<string | null> {
  let bytes: Buffer
  if (isUrl(source)) {
    const response = await fetchSameSite(source)
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`${source} answered HTTP ${response.status}`)
    bytes = await readCapped(response, source)
  } else {
    if (!existsSync(source)) return null
    if (statSync(source).size > MAX_SITEMAP_BYTES) throw tooBig(source)
    bytes = readFileSync(source)
  }
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes.toString('utf8')
  try {
    return gunzipSync(bytes, { maxOutputLength: MAX_SITEMAP_BYTES }).toString('utf8')
  } catch (error) {
    if (error instanceof RangeError || (error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw tooBig(source)
    throw error
  }
}

const decodeXml = (value: string) =>
  value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")

const locsIn = (xml: string) => Array.from(xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)\s*(?:\]\]>)?\s*<\/loc>/gi), (match) => decodeXml(match[1]))

/**
 * Login-only paths, straight from robots.txt.
 *
 * The generated sitemap already omits them, but the two lists are written by different people, so
 * the survey re-applies the exclusion instead of trusting the file above it: an authenticated page
 * renders a redirect rather than content, and Lighthouse would score the redirect.
 */
async function readDisallowed(): Promise<string[]> {
  if (!ROBOTS_SOURCE) return []
  const text = await readSource(ROBOTS_SOURCE).catch(() => null)
  if (text === null) return []
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter((line) => /^disallow:/i.test(line))
    .map((line) => line.slice(line.indexOf(':') + 1).trim())
    .filter((value) => value.length > 1)
}

/**
 * Where a child sitemap named by an index is read from.
 *
 * An index written for production names its children by their production URL, while the run may be
 * measuring a local build. So a child is read from a file of the same name beside a local index when
 * one exists (a site that saves its sitemaps saves them together), and fetched from where the index
 * says only when it does not.
 */
function childSource(parent: string, loc: string): string {
  if (!isUrl(parent)) {
    const name = path.basename(new URL(loc, 'http://local/').pathname)
    const sibling = path.join(path.dirname(parent), name)
    if (name && existsSync(sibling)) return sibling
  }
  return isUrl(loc) ? loc : isUrl(parent) ? new URL(loc, parent).href : path.join(path.dirname(parent), loc)
}

/** A host without a leading `www.`, so `example.com` and `www.example.com` count as one site. */
const siteOf = (url: string) => new URL(url).hostname.toLowerCase().replace(/^www\./, '')

/**
 * Why a child named by a fetched index is not followed, or null to follow it. An index the run fetched
 * is written by whoever runs that site, and the run reads every child it names from this machine - so
 * an index that pointed at `http://192.168.1.1/...` or another program on localhost would have the run
 * send requests there. Only children on the index's own site, over http(s), are followed - the sitemap
 * protocol asks the same of every index. A local index is the project's own file, so it is trusted.
 */
function refusal(parent: string, child: string): string | null {
  if (!isUrl(parent)) return null
  if (!isUrl(child)) return 'not an http(s) address - only those are followed from a fetched index'
  if (siteOf(child) !== siteOf(parent)) return `on another site than ${new URL(parent).hostname} - only the index's own site is followed`
  return null
}

/** Every page `<loc>` reachable from the configured sitemap, following sitemap indexes. */
async function readLocs(): Promise<{ locs: string[]; sitemaps: number; skipped: string[] }> {
  const missing = () =>
    new Error(
      `${SITEMAP_SOURCE} does not exist, so there is no page list to survey.\n` +
        (survey.site.serve?.sitemap ? `Capture it from the running site first:\n\n    ${survey.site.serve.sitemap}\n\n` : '') +
        `Or name the pages in ${configSource} (pages.source = 'urls', pages.urls = [...]).`,
    )
  const locs: string[] = []
  const skipped: string[] = []
  const visited = new Set<string>()

  const walk = async (source: string, depth: number): Promise<void> => {
    if (visited.has(source)) return
    if (visited.size >= MAX_SITEMAPS) {
      skipped.push(`${source} (over the ${MAX_SITEMAPS}-sitemap limit)`)
      return
    }
    visited.add(source)
    const isRoot = depth === 0
    let xml: string | null
    try {
      xml = await readSource(source)
    } catch (error) {
      if (isRoot) throw error
      skipped.push(`${source} (${error instanceof Error ? error.message : String(error)})`)
      return
    }
    if (xml === null) {
      if (isRoot) throw missing()
      skipped.push(`${source} (not found)`)
      return
    }
    if (/<sitemapindex[\s>]/i.test(xml)) {
      if (depth >= MAX_DEPTH) {
        skipped.push(`${source} (nested more than ${MAX_DEPTH} levels deep)`)
        return
      }
      for (const child of locsIn(xml)) {
        const target = childSource(source, child)
        const refused = refusal(source, target)
        if (refused) skipped.push(`${target} (${refused})`)
        else await walk(target, depth + 1)
      }
      return
    }
    locs.push(...locsIn(xml))
  }

  await walk(SITEMAP_SOURCE, 0)
  if (locs.length === 0) {
    const why = skipped.length ? ` - every child sitemap failed:\n  ${skipped.join('\n  ')}` : ''
    throw new Error(`${SITEMAP_SOURCE} lists no pages${why}` + (survey.site.serve?.sitemap ? `\nRegenerate it with: ${survey.site.serve.sitemap}` : ''))
  }
  return { locs, sitemaps: visited.size, skipped }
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
 * Memoised, so every caller in a run sees the one list - a sitemap fetched twice could differ.
 */
/**
 * `count` pages taken in turn from each page type (home, listing, product, info...), so a sample of
 * ten is not ten product pages. Deterministic: every repeat of a noise run gets the same pages.
 */
export function spreadSample(pages: SurveyPage[], count: number): SurveyPage[] {
  const groups = new Map<PageType, SurveyPage[]>()
  for (const page of pages) groups.set(page.type, [...(groups.get(page.type) ?? []), page])
  const queues = [...groups.values()]
  const picked: SurveyPage[] = []
  while (picked.length < count && queues.some((queue) => queue.length > 0)) {
    for (const queue of queues) {
      const next = queue.shift()
      if (next && picked.length < count) picked.push(next)
    }
  }
  return picked
}

export async function surveyPages(): Promise<SurveyPage[]> {
  if (cached) return cached

  const fromSitemap = survey.pages.source !== 'urls'
  const extras = (survey.pages.extraUrls as string[] | undefined) ?? []
  const read = fromSitemap ? await readLocs() : null
  const entries = [
    ...(read ? read.locs : (survey.pages.urls as string[])).map((url) => ({ url, extra: false })),
    ...extras.map((url) => ({ url, extra: true })),
  ]
  const disallowed = await readDisallowed()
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
  const sample = surveySample()
  const taken = sample > 0 ? spreadSample(pages, sample) : limit > 0 ? pages.slice(0, limit) : pages

  const notes = [
    `${taken.length} pages from ${read ? `${isUrl(SITEMAP_SOURCE) ? SITEMAP_SOURCE : path.relative(process.cwd(), SITEMAP_SOURCE)}${read.sitemaps > 1 ? ` (${read.sitemaps} sitemap files, from an index)` : ''}` : `${configSource} (pages.urls)`}`,
    `dropped ${droppedQuery} query-string ${droppedQuery === 1 ? 'variant' : 'variants'}`,
    `dropped ${droppedAuth} login-only ${droppedAuth === 1 ? 'path' : 'paths'} (robots.txt Disallow)`,
    `dropped ${droppedHost} duplicate ${droppedHost === 1 ? 'path' : 'paths'}`,
    ...(extras.length > 0
      ? [`${extrasAdded} of ${extras.length} pages.extraUrls ${extras.length === 1 ? 'was' : 'were'} not in the source list`]
      : []),
  ]
  if (sample > 0) notes.push(`a sample of ${taken.length} spread across ${new Set(taken.map((p) => p.type)).size} page types`)
  else if (limit > 0) notes.push(`limited to --limit=${limit}`)
  console.log(`[survey] ${notes.join(', ')}`)
  if (read?.skipped.length) console.log(`[survey] ${read.skipped.length} sitemap(s) could not be read and were skipped:\n  ${read.skipped.join('\n  ')}`)

  cached = taken
  return taken
}
