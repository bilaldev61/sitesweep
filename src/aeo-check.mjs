import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import survey, { projectRoot } from './config.mjs'
import { originGuard } from './runner/helpers/address.ts'
import { readGuarded, surveyPages } from './runner/helpers/sitemap.ts'

const USER_AGENT = 'sitesweep (aeo-check)'
const MAX_HTML_BYTES = 5 * 1024 * 1024
const OUTPUT = path.resolve(projectRoot, String(survey.output.aeoCheck))
const argv = process.argv.slice(2)

function option(name) {
  return argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
}

function parseLimit() {
  for (const arg of argv) {
    if (!arg.startsWith('--')) throw new Error(`unexpected argument "${arg}"`)
    if (!arg.startsWith('--limit=')) throw new Error(`unknown option "${arg}"`)
  }
  const value = option('limit')
  if (value === undefined) return 0
  const limit = Number(value)
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit wants a positive integer (got "${value}").`)
  return limit
}

function decodeEntities(value) {
  const named = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' }
  return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/gi, (whole, entity) => {
    if (entity[0] !== '#') return named[entity.toLowerCase()] ?? whole
    const hex = entity[1]?.toLowerCase() === 'x'
    const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

function attributes(source) {
  const result = {}
  let index = 0
  while (index < source.length) {
    while (/\s|\//.test(source[index] ?? '')) index += 1
    const start = index
    while (index < source.length && !/[\s=/>]/.test(source[index])) index += 1
    if (index === start) {
      index += 1
      continue
    }
    const name = source.slice(start, index).toLowerCase()
    while (/\s/.test(source[index] ?? '')) index += 1
    let value = ''
    if (source[index] === '=') {
      index += 1
      while (/\s/.test(source[index] ?? '')) index += 1
      const quote = source[index] === '"' || source[index] === "'" ? source[index++] : null
      const valueStart = index
      if (quote) {
        while (index < source.length && source[index] !== quote) index += 1
        value = source.slice(valueStart, index)
        if (source[index] === quote) index += 1
      } else {
        while (index < source.length && !/[\s>]/.test(source[index])) index += 1
        value = source.slice(valueStart, index)
      }
    }
    if (!(name in result)) result[name] = decodeEntities(value)
  }
  return result
}

function htmlTags(html) {
  const found = []
  const text = []
  let cursor = 0
  let inBody = true
  while (cursor < html.length) {
    const start = html.indexOf('<', cursor)
    if (start < 0) {
      if (inBody) text.push(html.slice(cursor))
      break
    }
    if (inBody && start > cursor) text.push(html.slice(cursor, start))
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4)
      cursor = end < 0 ? html.length : end + 3
      continue
    }
    if (html[start + 1] === '!' || html[start + 1] === '?') {
      const end = html.indexOf('>', start + 2)
      cursor = end < 0 ? html.length : end + 1
      continue
    }
    let end = start + 1
    let quote = ''
    while (end < html.length) {
      const char = html[end]
      if (quote) {
        if (char === quote) quote = ''
      } else if (char === '"' || char === "'") {
        quote = char
      } else if (char === '>') {
        break
      }
      end += 1
    }
    if (end === html.length) break
    const token = html.slice(start + 1, end)
    const closingTag = token.match(/^\s*\/\s*([a-z][\w:-]*)\b/i)
    if (closingTag) {
      if (closingTag[1].toLowerCase() === 'head') inBody = true
      if (closingTag[1].toLowerCase() === 'body') inBody = false
      cursor = end + 1
      continue
    }
    const match = token.match(/^\s*([a-z][\w:-]*)\b([\s\S]*)$/i)
    if (!match) {
      cursor = end + 1
      continue
    }
    const name = match[1].toLowerCase()
    if (name === 'head') inBody = false
    if (name === 'body') inBody = true
    let rawText = ''
    cursor = end + 1
    if (['title', 'script', 'style', 'template', 'svg'].includes(name)) {
      const close = new RegExp(`<\\/${name}\\s*>`, 'ig')
      close.lastIndex = cursor
      const rawClosing = close.exec(html)
      rawText = html.slice(cursor, rawClosing?.index ?? html.length)
      if (inBody && name === 'title') text.push(rawText)
      cursor = rawClosing ? close.lastIndex : html.length
    }
    if (['title', 'meta', 'link', 'h1', 'script', 'html'].includes(name)) {
      found.push({ name, attributes: attributes(match[2]), text: rawText })
    }
  }
  return { tags: found, text }
}

function analyzeHtml(html, pageUrl, headers) {
  const { tags, text } = htmlTags(html)
  const findings = []
  const add = (id, severity, message) => findings.push({ id, severity, message })
  const titles = tags.filter((tag) => tag.name === 'title')
  if (!titles.some((tag) => decodeEntities(tag.text.replace(/<[^>]*>/g, '')).trim())) add('title-missing', 'warning', 'No non-empty <title> was found in the initial HTML.')

  const descriptions = tags.filter(
    (tag) => tag.name === 'meta' && tag.attributes.name?.toLowerCase() === 'description' && tag.attributes.content?.trim(),
  )
  if (!descriptions.length) add('description-missing', 'warning', 'No meta description was found in the initial HTML.')

  const robotDirectives = tags
    .filter((tag) => tag.name === 'meta' && ['robots', 'googlebot', 'bingbot'].includes(tag.attributes.name?.toLowerCase()))
    .flatMap((tag) => (tag.attributes.content ?? '').toLowerCase().split(/[\s,]+/))
  if (robotDirectives.includes('noindex')) add('meta-noindex', 'warning', 'A robots meta directive contains noindex.')
  const headerRobots = headers['x-robots-tag']
  if ((Array.isArray(headerRobots) ? headerRobots.join(' ') : headerRobots ?? '').toLowerCase().split(/[\s,;]+/).includes('noindex')) {
    add('header-noindex', 'warning', 'The X-Robots-Tag response header contains noindex.')
  }

  const canonicals = tags.filter((tag) => tag.name === 'link' && tag.attributes.rel?.toLowerCase().split(/\s+/).includes('canonical'))
  if (!canonicals.length) {
    add('canonical-missing', 'info', 'No canonical link was found; confirm whether this page needs one.')
  } else if (canonicals.length > 1) {
    add('canonical-duplicate', 'warning', `Found ${canonicals.length} canonical links; use one canonical URL.`)
  } else if (canonicals[0].attributes.href) {
    try {
      const canonical = new URL(canonicals[0].attributes.href, pageUrl)
      if (canonical.origin !== new URL(pageUrl).origin) {
        add('canonical-cross-origin', 'warning', `Canonical points to another origin: ${canonical.origin}.`)
      }
    } catch {
      add('canonical-invalid', 'warning', 'The canonical href is not a valid URL.')
    }
  } else {
    add('canonical-invalid', 'warning', 'The canonical link has no href.')
  }

  const headings = tags.filter((tag) => tag.name === 'h1')
  if (!headings.length) add('h1-missing', 'info', 'No h1 heading was found in the initial HTML.')
  if (!decodeEntities(text.join(' ')).replace(/\s+/g, ' ').trim()) {
    add('page-text-missing', 'warning', 'No page text was found in the initial HTML.')
  }

  const structuredData = tags.filter((tag) => tag.name === 'script' && tag.attributes.type?.trim().toLowerCase() === 'application/ld+json')
  if (!structuredData.length) {
    add('jsonld-missing', 'info', 'No JSON-LD structured data was found; it is optional and not required for AI citations.')
  }
  structuredData.forEach((script, index) => {
    try {
      JSON.parse(script.text)
    } catch {
      add('jsonld-invalid', 'warning', `JSON-LD block ${index + 1} is not valid JSON.`)
    }
  })

  return findings
}

function parseRobots(text) {
  const groups = []
  let group = null
  const flush = () => {
    if (group?.agents.length) groups.push(group)
    group = null
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    const agent = line.match(/^user-agent\s*:\s*(.+)$/i)
    if (agent) {
      if (group?.rules.length) flush()
      group ??= { agents: [], rules: [] }
      group.agents.push(agent[1].trim().toLowerCase())
      continue
    }
    const rule = line.match(/^(allow|disallow)\s*:\s*(.*)$/i)
    if (rule && group) group.rules.push({ allow: rule[1].toLowerCase() === 'allow', path: rule[2].trim() })
  }
  flush()
  return groups
}

/**
 * A robots.txt path rule: `*` is any run of characters and a trailing `$` anchors the end. Matched
 * piece by piece with indexOf rather than as a regular expression: robots.txt is written by the site,
 * and a rule like `/*a*a*a*a*a*a*b` compiled to a regex backtracks for minutes on a long path.
 * Leftmost matching of each piece is enough for `*`-only patterns, so this never backtracks.
 */
function matchesRule(pathname, rulePath) {
  if (!rulePath) return false
  const endAnchored = rulePath.endsWith('$')
  const pieces = (endAnchored ? rulePath.slice(0, -1) : rulePath).split('*')
  const first = pieces[0]
  if (!pathname.startsWith(first)) return false
  if (pieces.length === 1) return !endAnchored || pathname.length === first.length
  let at = first.length
  const middle = endAnchored ? pieces.slice(1, -1) : pieces.slice(1)
  for (const piece of middle) {
    const found = pathname.indexOf(piece, at)
    if (found < 0) return false
    at = found + piece.length
  }
  if (!endAnchored) return true
  const last = pieces[pieces.length - 1]
  return pathname.length - last.length >= at && pathname.endsWith(last)
}

function allowedByRobots(groups, pathname) {
  const specific = groups.filter((group) => group.agents.includes('sitesweep'))
  const selected = specific.length ? specific : groups.filter((group) => group.agents.includes('*'))
  const matching = selected.flatMap((group) => group.rules).filter((rule) => matchesRule(pathname, rule.path))
  if (!matching.length) return true
  // A loop, not Math.max(...list): spreading a robots.txt's worth of rules overflows the call stack.
  const mostSpecific = matching.reduce((longest, rule) => Math.max(longest, rule.path.replace(/[*$]/g, '').length), 0)
  return matching
    .filter((rule) => rule.path.replace(/[*$]/g, '').length === mostSpecific)
    .some((rule) => rule.allow)
}

const sanitizeError = (error) =>
  String(error instanceof Error ? error.message : error)
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/([?&][^=\s]+)=([^&\s]*)/g, '$1=[redacted]')

function pageUrl(origin, pathname) {
  return `${origin.replace(/\/+$/, '')}${pathname.startsWith('/') ? pathname : `/${pathname}`}`
}

async function main() {
  const limit = parseLimit()
  const origin = String(survey.site.origin || survey.site.previewOrigin).replace(/\/+$/, '')
  await originGuard(origin)
  const root = new URL(origin)
  const robotsUrl = new URL('/robots.txt', root).href
  let robotsStatus = null
  let robotsGroups = []
  let robotsError = null
  let robotsNote = null

  // RFC 9309: a 4xx means there is no robots.txt and every page may be read; a 5xx or no answer means
  // it could not be read, and nothing is. A single-page app with no robots.txt answers 200 with its
  // own index.html, which is no robots.txt either - not an error, or such a site could never be checked.
  try {
    const robots = await readGuarded(robotsUrl, 'text/plain', USER_AGENT)
    robotsStatus = robots.status
    if (robots.status >= 200 && robots.status < 300 && /^\s*<(?:!doctype\s+html|html\b)/i.test(robots.text)) {
      robotsNote = 'robots.txt answered with an HTML page, so the site has none: every page may be checked'
    } else if (robots.status >= 200 && robots.status < 300) {
      robotsGroups = parseRobots(robots.text)
    } else if (robots.status >= 400 && robots.status < 500) {
      robotsNote = `robots.txt answered HTTP ${robots.status}, so the site has none: every page may be checked`
    } else {
      robotsError = `robots.txt answered HTTP ${robots.status}`
    }
  } catch (error) {
    robotsError = sanitizeError(error)
  }

  const discovered = await surveyPages()
  const pages = limit ? discovered.slice(0, limit) : discovered
  const results = []
  let incomplete = Boolean(robotsError)
  if (robotsError) console.error(`aeo-check: could not read robots.txt (${robotsError}); page checks will not run.`)

  for (const page of pages) {
    const url = pageUrl(origin, page.pathname)
    const entry = { pathname: page.pathname, type: page.type, status: null, findings: [], skipped: false }
    if (robotsError) {
      entry.skipped = true
      entry.findings.push({
        id: 'robots-unavailable',
        severity: 'warning',
        message: 'robots.txt could not be checked, so this page was not fetched.',
      })
      results.push(entry)
      continue
    }
    if (!allowedByRobots(robotsGroups, page.pathname)) {
      entry.skipped = true
      entry.findings.push({
        id: 'robots-disallowed',
        severity: 'warning',
        message: 'robots.txt disallows this path for sitesweep; the page was not fetched.',
      })
      results.push(entry)
      continue
    }
    try {
      const response = await readGuarded(url, 'text/html,application/xhtml+xml', USER_AGENT)
      entry.status = response.status
      if (response.status < 200 || response.status >= 400) {
        entry.findings.push({
          id: 'http-status',
          severity: 'warning',
          message: `Page responded with HTTP ${response.status}.`,
        })
      }
      if (Buffer.byteLength(response.text, 'utf8') > MAX_HTML_BYTES) {
        entry.findings.push({
          id: 'html-too-large',
          severity: 'info',
          message: `Response exceeds ${MAX_HTML_BYTES / 1024 / 1024} MB; HTML checks were skipped.`,
        })
      } else {
        entry.findings.push(...analyzeHtml(response.text, url, response.headers))
      }
    } catch (error) {
      incomplete = true
      entry.findings.push({ id: 'fetch-failed', severity: 'warning', message: sanitizeError(error) })
    }
    results.push(entry)
  }

  const crawlerRules = robotsGroups
    .filter((group) => group.agents.some((agent) => agent !== '*'))
    .map((group) => ({ agents: group.agents, rules: group.rules }))
  const report = {
    schema: 'sitesweep-aeo-check/1',
    generatedAt: new Date().toISOString(),
    site: root.origin,
    robots: {
      status: robotsStatus,
      error: robotsError,
      note: robotsNote,
      crawlerSpecificGroups: crawlerRules,
    },
    pages: results,
    summary: {
      pages: results.length,
      scanned: results.filter((page) => page.status !== null).length,
      skipped: results.filter((page) => page.skipped).length,
      findings: results.reduce((total, page) => total + page.findings.length, 0),
      incomplete,
    },
  }
  mkdirSync(OUTPUT, { recursive: true })
  const file = path.join(OUTPUT, 'report.json')
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8')

  console.log(`\naeo-check: checked ${report.summary.scanned} of ${report.summary.pages} pages; ${report.summary.skipped} skipped by robots.txt.`)
  if (robotsNote) console.log(`  ${robotsNote}`)
  if (crawlerRules.length) console.log(`  robots.txt: ${crawlerRules.length} crawler-specific rule group(s) included in the report`)
  for (const page of results) {
    console.log(`  ${page.pathname}${page.status === null ? '' : ` [HTTP ${page.status}]`}`)
    for (const finding of page.findings) console.log(`    ${finding.severity}: ${finding.message}`)
  }
  console.log(`\nreport: ${path.relative(projectRoot, file)} (JSON)`)
  if (incomplete) process.exitCode = 1
}

await main()
