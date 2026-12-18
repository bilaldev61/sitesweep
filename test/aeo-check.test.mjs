import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { BIN, cleanup, project } from './helpers.mjs'

after(cleanup)

describe('sitesweep aeo-check', () => {
  it('checks configured pages, respects robots exclusions, and writes a separate report', async () => {
    const dir = project()
    const seen = []
    const server = createServer((request, response) => {
      seen.push({ path: request.url, agent: request.headers['user-agent'] })
      if (request.url === '/robots.txt') {
        response.end('User-agent: *\nDisallow: /private\nAllow: /private/public\n')
      } else if (request.url === '/') {
        response.end(
          '<!doctype html><html lang="en"><head><title>Home &amp; welcome</title>' +
            '<meta name="description" content="A useful description">' +
            '<link href="/" rel="canonical"></head><body><h1>Home</h1>' +
            '<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite"}</script></body></html>',
        )
      } else if (request.url === '/private') {
        response.end('<title>Must not be requested</title>')
      } else if (request.url === '/public') {
        response.setHeader('X-Robots-Tag', 'noindex')
        response.end('<meta name="robots" content="noindex"><script type="application/ld+json">{bad}</script>')
      } else {
        response.statusCode = 404
        response.end('not found')
      }
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    writeFileSync(
      path.join(dir, 'sitesweep.config.mjs'),
      `export default ${JSON.stringify({
        site: { origin },
        pages: { source: 'urls', urls: ['/', '/private', '/public'] },
        output: { aeoCheck: 'custom-aeo-results' },
      })}\n`,
    )

    const child = spawn(process.execPath, [BIN, 'aeo-check'], {
      cwd: dir,
      env: { ...process.env, SITESWEEP_CONFIG: path.join(dir, 'sitesweep.config.mjs') },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text))
    const status = await new Promise((resolve) => child.on('close', resolve))
    await new Promise((resolve) => server.close(resolve))

    assert.equal(status, 0, stderr)
    assert.match(stdout, /checked 2 of 3 pages; 1 skipped/)
    assert.deepEqual(seen.map((request) => request.path), ['/robots.txt', '/', '/public'])
    assert.ok(seen.every((request) => request.agent === 'sitesweep (aeo-check)'))

    const report = JSON.parse(readFileSync(path.join(dir, 'custom-aeo-results', 'report.json'), 'utf8'))
    assert.equal(report.schema, 'sitesweep-aeo-check/1')
    assert.deepEqual(report.summary, { pages: 3, scanned: 2, skipped: 1, findings: 9, incomplete: false })
    assert.ok(report.pages[0].findings.length === 0, 'complete HTML signals produce no findings')
    assert.deepEqual(report.pages[1].findings.map(({ id }) => id), ['robots-disallowed'])
    assert.deepEqual(report.pages[2].findings.map(({ id }) => id), [
      'title-missing',
      'description-missing',
      'meta-noindex',
      'header-noindex',
      'canonical-missing',
      'h1-missing',
      'page-text-missing',
      'jsonld-invalid',
    ])
  })

  it('rejects invalid limits before attempting a network request', () => {
    const dir = project({
      'sitesweep.config.mjs': `export default ${JSON.stringify({ site: { origin: 'http://127.0.0.1:9' } })}\n`,
    })
    const result = spawnSync(process.execPath, [BIN, 'aeo-check', '--limit=0'], { cwd: dir, encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /--limit wants a positive integer/)
  })

  it('does not request pages when robots.txt cannot be checked', async () => {
    const dir = project()
    const seen = []
    const server = createServer((request, response) => {
      seen.push(request.url)
      response.statusCode = request.url === '/robots.txt' ? 503 : 200
      response.end(request.url === '/robots.txt' ? 'temporarily unavailable' : '<title>Page</title>')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    writeFileSync(
      path.join(dir, 'sitesweep.config.mjs'),
      `export default ${JSON.stringify({ site: { origin }, pages: { source: 'urls', urls: ['/'] } })}\n`,
    )
    const child = spawn(process.execPath, [BIN, 'aeo-check'], {
      cwd: dir,
      env: { ...process.env, SITESWEEP_CONFIG: path.join(dir, 'sitesweep.config.mjs') },
    })
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text))
    const status = await new Promise((resolve) => child.on('close', resolve))
    await new Promise((resolve) => server.close(resolve))

    assert.equal(status, 1)
    assert.match(stderr, /page checks will not run/)
    assert.deepEqual(seen, ['/robots.txt'])
    const report = JSON.parse(readFileSync(path.join(dir, 'sitesweep-aeo-check', 'report.json'), 'utf8'))
    assert.deepEqual(report.pages[0].findings.map(({ id }) => id), ['robots-unavailable'])
    assert.equal(report.summary.incomplete, true)
  })

  /** Serves `handler`, runs aeo-check against `urls`, and returns what happened. */
  async function scan(handler, urls) {
    const dir = project()
    const seen = []
    const server = createServer((request, response) => {
      seen.push(request.url)
      handler(request, response)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    writeFileSync(
      path.join(dir, 'sitesweep.config.mjs'),
      `export default ${JSON.stringify({ site: { origin }, pages: { source: 'urls', urls } })}\n`,
    )
    const child = spawn(process.execPath, [BIN, 'aeo-check'], {
      cwd: dir,
      env: { ...process.env, SITESWEEP_CONFIG: path.join(dir, 'sitesweep.config.mjs') },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (text) => (stdout += text))
    child.stderr.setEncoding('utf8').on('data', (text) => (stderr += text))
    const timer = setTimeout(() => child.kill(), 30_000)
    const status = await new Promise((resolve) => child.on('close', resolve))
    clearTimeout(timer)
    await new Promise((resolve) => server.close(resolve))
    const report = JSON.parse(readFileSync(path.join(dir, 'sitesweep-aeo-check', 'report.json'), 'utf8'))
    return { status, stdout, stderr, seen, report }
  }

  it('checks every page of a single-page app that answers /robots.txt with its index.html', async () => {
    const indexHtml = '<!doctype html><html><head><title>Shop</title></head><body><div id="root"></div></body></html>'
    const { status, stdout, stderr, seen, report } = await scan((request, response) => {
      response.setHeader('content-type', 'text/html')
      response.end(indexHtml)
    }, ['/', '/products'])
    assert.equal(status, 0, stderr)
    assert.deepEqual(seen, ['/robots.txt', '/', '/products'])
    assert.match(stdout, /checked 2 of 2 pages/)
    assert.match(report.robots.note, /HTML page, so the site has none/)
    assert.equal(report.robots.error, null)
    assert.ok(report.pages.every((page) => page.findings.some(({ id }) => id === 'page-text-missing')))
  })

  it('checks every page when robots.txt answers 403', async () => {
    const { status, stderr, seen } = await scan((request, response) => {
      response.statusCode = request.url === '/robots.txt' ? 403 : 200
      response.end('<title>Page</title><h1>Page</h1>')
    }, ['/'])
    assert.equal(status, 0, stderr)
    assert.deepEqual(seen, ['/robots.txt', '/'])
  })

  it('reads a hostile robots.txt quickly and still applies its rules', async () => {
    const robots = [
      'User-agent: *',
      'Disallow: /*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b',
      'Disallow: /*.pdf$',
      // Enough matching rules to overflow the stack if they were spread into Math.max.
      ...Array.from({ length: 200_000 }, () => 'Disallow: /a'),
      'Allow: /aa',
    ].join('\n')
    const longPath = `/${'a'.repeat(60)}`
    const started = Date.now()
    const { status, stderr, seen, report } = await scan((request, response) => {
      response.end(request.url === '/robots.txt' ? robots : '<title>Page</title><h1>Page</h1><p>Text</p>')
    }, [longPath, '/doc.pdf', '/doc.pdf/page', '/ab'])
    assert.equal(status, 0, stderr)
    assert.ok(Date.now() - started < 20_000, 'the wildcard rule did not stall the scan')
    // longPath: /aa (Allow, 3 chars) beats /a (Disallow, 2 chars); the long wildcard rule needs a "b".
    assert.deepEqual(seen, ['/robots.txt', longPath, '/doc.pdf/page'])
    assert.deepEqual(
      report.pages.map((page) => page.skipped),
      [false, true, false, true],
    )
  })
})
