// The commands a user types, and the config they load - no browser, no site needed.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { BIN, cleanup, cli, config, evaluate, project, srcUrl } from './helpers.mjs'

after(cleanup)

// Nothing answers on port 9, so init's sitemap probe fails fast and asks for a list of pages.
const ORIGIN = 'http://127.0.0.1:9'
const answers = (...lines) => `${lines.join('\n')}\n`

describe('the config', () => {
  const load = (cfg) =>
    evaluate(
      project({ 'sitesweep.config.mjs': config(cfg) }),
      `const { default: c, userConfig } = await import(${JSON.stringify(srcUrl('config.mjs'))})
       console.log(JSON.stringify({ devices: c.devices.map((d) => d.name), brand: c.brand.site, click: c.journey.click, user: userConfig }))`,
    )

  it('fills everything the file leaves out from the defaults', () => {
    const loaded = load({ site: { origin: ORIGIN } })
    assert.deepEqual(loaded.devices, ['mobile', 'tablet', 'desktop'])
    assert.equal(loaded.brand, 'My site')
  })

  it('merges objects field by field, and replaces arrays outright', () => {
    const loaded = load({ site: { origin: ORIGIN }, brand: { site: 'Mine' }, devices: [{ name: 'only', viewport: { width: 1, height: 1 } }] })
    assert.equal(loaded.brand, 'Mine')
    assert.deepEqual(loaded.devices, ['only'])
  })

  it('keeps the file alone as userConfig', () => {
    assert.deepEqual(load({ site: { origin: ORIGIN } }).user, { site: { origin: ORIGIN } })
  })

  it('refuses a config that names neither a site nor a way to serve one', () => {
    const dir = project({ 'sitesweep.config.mjs': config({ brand: { site: 'x' } }) })
    assert.throws(() => evaluate(dir, `await import(${JSON.stringify(srcUrl('config.mjs'))})`), /origin|preview/)
  })
})

describe('sitesweep --help and unknown commands', () => {
  it('prints the commands, noise included', () => {
    const result = cli(project(), ['--help'])
    assert.equal(result.status, 0)
    assert.match(result.stdout, /sitesweep noise/)
  })

  it('refuses a command it does not know', () => {
    const result = cli(project(), ['sweep-everything'])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /unknown command/)
  })
})

describe('sitesweep init', () => {
  it('writes a config from four answers, and a .gitignore when there is none', () => {
    const dir = project()
    const result = cli(dir, ['init'], answers('Test shop', 'a', ORIGIN, '/, /about', 'Menu (open)'))
    assert.equal(result.status, 0, result.stderr)
    const written = readFileSync(path.join(dir, 'sitesweep.config.mjs'), 'utf8')
    assert.match(written, /site: "Test shop"/)
    assert.match(written, new RegExp(`origin: "${ORIGIN.replace(/[.]/g, '\\.')}"`))
    assert.match(written, /urls: \["\/","\/about"\]/)
    assert.match(written, /namePattern: "Menu \\\\\(open\\\\\)"/, 'button text is escaped for a regular expression')
    assert.equal(readFileSync(path.join(dir, '.gitignore'), 'utf8'), '# sitesweep output\nsitesweep-results/\nsitesweep-baseline/\n')
  })

  it('says Enter accepts a suggestion, and suggests the built site for a Vite project', () => {
    const dir = project({ 'package.json': JSON.stringify({ name: 'shop', devDependencies: { vite: '^6' } }) })
    const result = cli(dir, ['init'], answers('', 'a', '', '/', ''))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /press Enter to accept it/)
    assert.match(result.stdout, /not a dev server/)
    assert.match(result.stdout, /npm run build && npm run preview, then use http:\/\/localhost:4173/)
    assert.match(readFileSync(path.join(dir, 'sitesweep.config.mjs'), 'utf8'), /origin: "http:\/\/localhost:4173"/)
  })

  it('writes a config sitesweep can load', () => {
    const dir = project()
    cli(dir, ['init'], answers('Loadable', 'a', ORIGIN, '/', ''))
    const loaded = evaluate(dir, `const { default: c } = await import(${JSON.stringify(srcUrl('config.mjs'))}); console.log(JSON.stringify({ origin: c.site.origin, click: c.journey.click }))`)
    assert.deepEqual(loaded, { origin: ORIGIN, click: null })
  })

  it('adds to an existing .gitignore once, never twice', () => {
    const dir = project({ '.gitignore': 'node_modules/\n' })
    cli(dir, ['init'], answers('A', 'a', ORIGIN, '/', ''))
    cli(dir, ['init', '--force'], answers('A', 'a', ORIGIN, '/', ''))
    const ignore = readFileSync(path.join(dir, '.gitignore'), 'utf8')
    assert.match(ignore, /^node_modules\//)
    assert.equal(ignore.match(/sitesweep-results\//g).length, 1)
  })

  it('will not overwrite a config without --force', () => {
    const dir = project({ 'sitesweep.config.mjs': config({ site: { origin: ORIGIN } }) })
    const result = cli(dir, ['init'], answers('B', 'a', ORIGIN, '/', ''))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /already exists/)
  })
})

describe('commands with nothing measured yet', () => {
  it('sitesweep baseline never pins an empty run', () => {
    const dir = project({ 'sitesweep.config.mjs': config({ site: { origin: ORIGIN } }), 'sitesweep-results/data/vitals/.keep': '' })
    const result = cli(dir, ['baseline'])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr + result.stdout, /never pinned/)
    assert.equal(existsSync(path.join(dir, 'sitesweep-baseline', 'BASELINE.json')), false)
  })

  it('sitesweep dashboard says to run first, instead of failing on a missing folder', () => {
    const dir = project({ 'sitesweep.config.mjs': config({ site: { origin: ORIGIN } }) })
    const result = cli(dir, ['dashboard'])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /run `sitesweep` first/)
  })
})

describe('sitesweep baseline', () => {
  const pinned = (run) =>
    cli(
      project({
        'sitesweep.config.mjs': config({ site: { origin: ORIGIN } }),
        'sitesweep-results/run.json': JSON.stringify(run),
        'sitesweep-results/data/vitals/desktop__a.json': JSON.stringify({ device: 'desktop', pathname: '/a', vitals: { lcp: 1000 } }),
        'sitesweep-results/data/audit/desktop__a.json': JSON.stringify({ device: 'desktop', pathname: '/a', findings: [], checks: [] }),
      }),
      ['baseline'],
    )

  it('suggests the same kind of run that was pinned, with its time', () => {
    const result = pinned({ devices: ['desktop'], limit: 5, durationMs: 4 * 60000 })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /then run npx sitesweep --desktop --limit=5 {3}\(about 4 min, like the pinned run\)/)
  })

  it('says --all only when every device was measured', () => {
    const result = pinned({ devices: ['mobile', 'tablet', 'desktop'], durationMs: 45 * 60000 })
    assert.match(result.stdout, /then run npx sitesweep --all {3}\(about 45 min/)
  })
})

describe('sitesweep --show-browser', () => {
  const plan = (args) => cli(project({ 'sitesweep.config.mjs': config({ site: { origin: ORIGIN }, pages: { source: 'urls', urls: ['/'] } }) }), [...args, '--dry-run'])

  it('is listed in the help', () => {
    assert.match(cli(project(), ['--help']).stdout, /--show-browser +open Chrome's windows/)
  })

  it('says in the plan that the numbers are not reliable', () => {
    const result = plan(['--show-browser'])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /"browser": "page visits in visible windows \(--show-browser\) - for watching a run only: their timings are slower than real and not reliable; Lighthouse still runs hidden"/)
  })

  it('stays headless, and quiet about it, without the flag', () => {
    const result = plan([])
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /"browser":/)
  })
})

describe('a run that measures nothing', () => {
  it('keeps the previous results instead of deleting them', () => {
    // A site the run refuses before it measures anything: a cloud-metadata address.
    const dir = project({
      'sitesweep.config.mjs': config({ site: { origin: 'http://169.254.169.254' }, pages: { source: 'urls', urls: ['/'] } }),
      'sitesweep-results/dashboard.html': 'the previous dashboard',
      'sitesweep-results/data/vitals/mobile__root.json': '{}',
      // A pinned baseline, so the run does not snapshot the folder first.
      'sitesweep-baseline/BASELINE.json': '{}',
    })
    const result = cli(dir, [])
    assert.notEqual(result.status, 0)
    assert.match(result.stdout + result.stderr, /points to 169\.254\.169\.254/)
    assert.match(result.stderr, /The previous results in sitesweep-results\/ were kept/)
    assert.equal(readFileSync(path.join(dir, 'sitesweep-results', 'dashboard.html'), 'utf8'), 'the previous dashboard')
    assert.ok(existsSync(path.join(dir, 'sitesweep-results', 'data', 'vitals', 'mobile__root.json')))
    assert.ok(!existsSync(path.join(dir, 'sitesweep-results', '.previous-run')), 'nothing is left set aside')
    assert.ok(!existsSync(path.join(dir, 'sitesweep-results.moving')), 'nothing is left beside the folder')
  })
})

describe('init looking for a sitemap', () => {
  /**
   * Runs `sitesweep init` while a server inside the same child answers `files` on 127.0.0.1:port, and
   * returns what init printed and the requests the server saw. Each file is text or { redirect }.
   */
  const initAgainst = (files) =>
    evaluate(
      project(),
      `import { createServer } from 'node:http'
       import { spawn } from 'node:child_process'
       const files = ${JSON.stringify(files)}
       const seen = []
       const server = createServer((req, res) => {
         seen.push(req.headers.host + req.url)
         const file = files[req.url]
         if (!file) { res.statusCode = 404; return res.end() }
         if (file.redirect) { res.writeHead(302, { location: file.redirect.replace('PORT', server.address().port) }); return res.end() }
         res.end(file)
       })
       await new Promise((done) => server.listen(0, '127.0.0.1', done))
       const origin = 'http://127.0.0.1:' + server.address().port
       const env = { ...process.env }
       delete env.SITESWEEP_CONFIG
       const child = spawn(process.execPath, [${JSON.stringify(BIN)}, 'init'], { env })
       let printed = ''
       child.stdout.on('data', (chunk) => (printed += chunk))
       child.stdin.end(['A', 'a', origin, '', ''].join('\\n') + '\\n')
       await new Promise((done) => child.on('exit', done))
       server.close()
       console.log(JSON.stringify({ printed, seen }))`,
    )
  const sitemap = '<?xml version="1.0"?><urlset><url><loc>/a</loc></url></urlset>'

  it('follows a redirect on the same site', () => {
    const result = initAgainst({ '/sitemap.xml': { redirect: '/sitemap_index.xml' }, '/sitemap_index.xml': sitemap })
    assert.match(result.printed, /Found a sitemap at/)
  })

  it('does not follow a redirect to another site', () => {
    const result = initAgainst({ '/sitemap.xml': { redirect: 'http://localhost:PORT/secret.xml' }, '/secret.xml': sitemap })
    assert.doesNotMatch(result.printed, /Found a sitemap/)
    assert.ok(!result.seen.some((request) => request.includes('secret')), 'the other site is never asked')
  })
})
