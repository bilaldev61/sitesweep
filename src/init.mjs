import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline'

/**
 * `sitesweep init` - asks four questions and writes a short sitesweep.config.mjs.
 *
 * Deliberately does not import ./config.mjs: that module refuses to load without a config, and making
 * one is the point. Everything not asked here comes from src/defaults.mjs when the config is loaded.
 *
 * Answers are read line by line from stdin, so the questions can also be answered from a pipe.
 */

const FILE = 'sitesweep.config.mjs'
const argv = process.argv.slice(2)
const force = argv.includes('--force')

const target = path.resolve(FILE)
if (existsSync(target) && !force) {
  console.error(`sitesweep init: ${FILE} already exists here. Edit it, or run \`sitesweep init --force\` to replace it.`)
  process.exit(1)
}

// In a terminal, readline needs `output` to echo what is typed - without it the answers are read
// but never shown. The question goes through setPrompt so a backspace redraws it, not a bare "> ".
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY })
const pipedLines = process.stdin.isTTY ? null : readFileSync(0, 'utf8').split(/\r?\n/)
let pipedIndex = 0
const lines = rl[Symbol.asyncIterator]()
async function ask(question, fallback = '') {
  if (pipedLines) {
    const value = String(pipedLines[pipedIndex++] ?? '').trim()
    process.stdout.write(`${fallback ? `${question} (${fallback}): ` : `${question}: `}${value}\n`)
    return value || fallback
  }
  rl.setPrompt(fallback ? `${question} (${fallback}): ` : `${question}: `)
  rl.prompt()
  const { value, done } = await lines.next()
  const answer = done ? '' : String(value).trim()
  return answer || fallback
}

const pkg = existsSync('package.json') ? JSON.parse(readFileSync('package.json', 'utf8')) : null
const folderName = pkg?.name || path.basename(process.cwd())
const isUrl = (value) => /^https?:\/\/[^\s]+$/i.test(value)
const trimSlash = (value) => value.replace(/\/+$/, '')
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

console.log('sitesweep init - four questions, then a config you can edit.')
console.log('A suggested answer is shown in brackets: press Enter to accept it, or type your own.\n')

const site = await ask('1. Name of the site, as the dashboard should show it', folderName)

console.log('\n2. How should sitesweep reach the site?')
console.log('   a) it is already running at a URL (a built site you started, staging, a local WordPress)')
console.log('   b) a command builds and serves it, and sitesweep should run that command each time')
let mode = (await ask('   a or b', 'a')).toLowerCase()
if (mode !== 'b') mode = 'a'

// The usual address of a project's built site, so the suggestion is the one to measure. A dev server
// (Vite's 5173, `next dev`) serves unbundled, unminified code and is far slower than what visitors get.
const deps = { ...pkg?.dependencies, ...pkg?.devDependencies }
const builtSite = deps.vite ? { url: 'http://localhost:4173', how: 'npm run build && npm run preview' } : deps.next ? { url: 'http://localhost:3000', how: 'npm run build && npm start' } : null

let origin = null
let preview = null
let previewOrigin = null
if (mode === 'a') {
  origin = ''
  console.log('   Measure the built site, not a dev server: dev mode is much slower than what visitors get.')
  if (builtSite) console.log(`   For this project: ${builtSite.how}, then use ${builtSite.url}`)
  while (!isUrl(origin)) {
    origin = await ask('   URL of the running site', builtSite?.url ?? 'http://localhost:8080')
    if (!isUrl(origin)) console.log('   That is not a URL - it should start with http:// or https://')
  }
  origin = trimSlash(origin)
} else {
  const hasPreview = Boolean(pkg?.scripts?.preview && pkg?.scripts?.build)
  preview = await ask('   Command that builds and serves it', hasPreview ? 'npm run build && npm run preview' : 'npm start')
  previewOrigin = ''
  while (!isUrl(previewOrigin)) previewOrigin = await ask('   URL that command serves at', 'http://localhost:4173')
  previewOrigin = trimSlash(previewOrigin)
}

// A sitemap is the better page list when there is one, so look before asking.
let foundSitemap = null
if (origin) {
  const probe = `${origin}/sitemap.xml`
  // A 200 is not enough: many sites answer every path with their HTML shell.
  const ok = await peek(probe)
    .then(async (response) => Boolean(response?.ok) && /<(urlset|sitemapindex)[\s>]/i.test(await response.text()))
    .catch(() => false)
  if (ok) foundSitemap = probe
}

/**
 * The answer at `url`, following "moved" only on the same site, at most five times - as the sitemap
 * reader does. fetch alone follows a redirect anywhere, so a site could point this peek at another
 * program on this machine. Null when a redirect leaves the site.
 */
async function peek(url) {
  const site = (value) => new URL(value).hostname.toLowerCase().replace(/^www\./, '')
  let current = url
  for (let hop = 0; hop <= 5; hop++) {
    const response = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
    const location = response.headers.get('location')
    if (response.status < 300 || response.status > 399 || !location) return response
    const next = new URL(location, current)
    if (!/^https?:$/.test(next.protocol) || site(next.href) !== site(url)) return null
    current = next.href
  }
  return null
}

console.log('\n3. Which pages should be measured?')
if (foundSitemap) console.log(`   Found a sitemap at ${foundSitemap}.`)
console.log('   Give a sitemap (a URL or a file in this folder - an index of sitemaps works too),')
console.log('   or a list of paths separated by commas, like  /, /about, /contact')
const pageAnswer = await ask('   Pages', foundSitemap ?? '/')
const looksLikeSitemap = /\.xml(\.gz)?$/i.test(pageAnswer) || isUrl(pageAnswer)
const urls = looksLikeSitemap ? null : pageAnswer.split(',').map((p) => p.trim()).filter(Boolean).map((p) => (p.startsWith('/') ? p : `/${p}`))

console.log('\n4. INP measures how fast a page answers a click. sitesweep clicks one button on every page.')
console.log('   Type the visible text or label of a button that is on every page (a menu, a theme toggle),')
console.log('   or leave it empty to skip clicking - INP is then not measured.')
const clickText = await ask('   Button text', '')
rl.close()

// --- write -------------------------------------------------------------------------

const q = (value) => JSON.stringify(value)
const out = []
out.push('// sitesweep config, written by `sitesweep init`.')
out.push('// Anything left out here uses sitesweep\'s defaults (three devices, Google\'s thresholds, ...).')
out.push('// node_modules/sitesweep/examples/bstore.config.mjs documents every field, with the reasoning.')
out.push('export default {')
out.push(`  brand: { site: ${q(site)}, title: ${q(`${site} - every page, every metric`)}, label: ${q(`${site} sweep`)}${clickText ? `, click: ${q(`${clickText} button`)}` : ''} },`)
out.push('')
if (origin) {
  out.push('  // Measured as it is served: nothing is built or started.')
  out.push(`  site: { origin: ${q(origin)} },`)
} else {
  out.push('  // Built and served fresh by this command on every run, then stopped.')
  out.push(`  site: { previewOrigin: ${q(previewOrigin)}, serve: { preview: ${q(preview)} } },`)
}
out.push('')
if (urls) {
  out.push(`  pages: { source: 'urls', urls: ${q(urls)} },`)
} else {
  out.push(`  pages: { source: 'sitemap', sitemap: ${q(pageAnswer)} },`)
}
out.push('')
if (clickText) {
  out.push('  // Found like a screen reader would: a button whose accessible name matches this pattern.')
  out.push(`  journey: { click: { role: 'button', namePattern: ${q(escapeRegExp(clickText))}, flags: 'i' } },`)
} else {
  out.push('  // No click, so INP is not measured. To add one:')
  out.push("  // journey: { click: { role: 'button', namePattern: 'menu', flags: 'i' } },")
}
out.push('}')
out.push('')
writeFileSync(target, out.join('\n'), 'utf8')

// The results are large (screenshots, Lighthouse reports) and per machine; keep them out of git.
const ignoreLines = ['sitesweep-results/', 'sitesweep-baseline/', 'sitesweep-aeo-check/']
if (existsSync('.gitignore')) {
  const current = readFileSync('.gitignore', 'utf8')
  const missing = ignoreLines.filter((line) => !current.split(/\r?\n/).includes(line))
  if (missing.length) {
    appendFileSync('.gitignore', `${current.endsWith('\n') ? '' : '\n'}\n# sitesweep output\n${missing.join('\n')}\n`)
    console.log(`\nAdded ${missing.join(' and ')} to .gitignore.`)
  }
} else {
  // No .gitignore yet: a first `git add .` would otherwise commit megabytes of screenshots and reports.
  writeFileSync('.gitignore', `# sitesweep output\n${ignoreLines.join('\n')}\n`, 'utf8')
  console.log(`\nCreated .gitignore with ${ignoreLines.join(' and ')}.`)
}

console.log(`\nWrote ${FILE}. Next:`)
console.log('  npx sitesweep --dry-run       # check the plan')
console.log('  npx sitesweep --limit=3       # a quick first run on three pages')
console.log('  npx sitesweep --all           # every page on mobile, tablet and desktop')
