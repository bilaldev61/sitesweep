// What a site the run does not control can make it do: where a fetched sitemap index may send it,
// how big a sitemap may be, and that two pages never share one result file.
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { after, describe, it } from 'node:test'
import { cleanup, config, evaluate, project, srcUrl } from './helpers.mjs'

after(cleanup)

const urlset = (...locs) => `<?xml version="1.0"?><urlset>${locs.map((loc) => `<url><loc>${loc}</loc></url>`).join('')}</urlset>`
const index = (...locs) => `<?xml version="1.0"?><sitemapindex>${locs.map((loc) => `<sitemap><loc>${loc}</loc></sitemap>`).join('')}</sitemapindex>`

/** A port nothing is listening on right now. */
const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

/**
 * Serves `files` ({ '/path': text, or { gzipOfMb } for that many MB of spaces, gzipped }) on 127.0.0.1:port inside the test
 * process, points the config's sitemap at `root`, and returns what surveyPages() gave plus the requests
 * the server saw and what the run printed.
 */
function served(port, files, root = '/sitemap.xml') {
  const origin = `http://127.0.0.1:${port}`
  const dir = project({ 'sitesweep.config.mjs': config({ site: { origin }, pages: { source: 'sitemap', sitemap: `${origin}${root}` } }) })
  return evaluate(
    dir,
    `import { createServer } from 'node:http'
     import { gzipSync } from 'node:zlib'
     const files = ${JSON.stringify(files)}
     const seen = []
     const server = createServer((req, res) => {
       seen.push(req.headers.host + req.url)
       const file = files[req.url]
       if (!file) { res.statusCode = 404; return res.end() }
       if (file.redirect) { res.writeHead(302, { location: file.redirect }); return res.end() }
       res.end(typeof file === 'string' ? file : gzipSync(Buffer.alloc(file.gzipOfMb * 1024 * 1024, 0x20)))
     })
     await new Promise((done) => server.listen(${port}, '0.0.0.0', done))
     const lines = []
     const log = console.log
     console.log = (...args) => lines.push(args.join(' '))
     let pages = null, error = null
     try {
       const { surveyPages } = await import(${JSON.stringify(srcUrl('runner/helpers/sitemap.ts'))})
       pages = (await surveyPages()).map((page) => page.pathname)
     } catch (e) { error = e.message }
     server.close()
     log(JSON.stringify({ pages, error, seen, printed: lines.join('\\n') }))
     process.exit(0)`,
  )
}

describe('a fetched sitemap index', () => {
  it('follows children on its own site, www or not, and nothing else', async () => {
    const port = await freePort()
    const result = served(port, {
      '/sitemap.xml': index(`http://127.0.0.1:${port}/mine.xml`, `http://localhost:${port}/elsewhere.xml`, 'file:///etc/passwd'),
      '/mine.xml': urlset('/a', '/b'),
      '/elsewhere.xml': urlset('/secret'),
    })
    assert.equal(result.error, null)
    assert.deepEqual(result.pages, ['/a', '/b'])
    assert.ok(!result.seen.some((request) => request.includes('elsewhere')), 'another host is never asked')
    assert.match(result.printed, /on another site than 127\.0\.0\.1/)
    assert.match(result.printed, /file:\/\/\/etc\/passwd \(not an http\(s\) address/)
  })
})

describe('a redirect from a sitemap', () => {
  it('is followed on the same site', async () => {
    const port = await freePort()
    const result = served(port, {
      '/sitemap.xml': index(`http://127.0.0.1:${port}/old.xml`),
      '/old.xml': { redirect: '/new.xml' },
      '/new.xml': urlset('/a'),
    })
    assert.equal(result.error, null)
    assert.deepEqual(result.pages, ['/a'])
  })

  it('is refused when it leads to another site, and the rest still read', async () => {
    const port = await freePort()
    const result = served(port, {
      '/sitemap.xml': index(`http://127.0.0.1:${port}/ok.xml`, `http://127.0.0.1:${port}/moved.xml`),
      '/ok.xml': urlset('/fine'),
      '/moved.xml': { redirect: `http://localhost:${port}/secret.xml` },
      '/secret.xml': urlset('/secret'),
    })
    assert.equal(result.error, null)
    assert.deepEqual(result.pages, ['/fine'])
    assert.ok(!result.seen.some((request) => request.includes('secret')), 'the other site is never asked')
    assert.match(result.printed, /redirected to http:\/\/localhost:\d+\/secret\.xml, on another site/)
  })

  it('stops the run with the reason when the root sitemap redirects to another site', async () => {
    const port = await freePort()
    const result = served(port, { '/sitemap.xml': { redirect: `http://localhost:${port}/secret.xml` }, '/secret.xml': urlset('/secret') })
    assert.match(result.error, /redirects are only followed on the same site/)
  })

  it('stops after five redirects in a row', async () => {
    const port = await freePort()
    const result = served(port, { '/sitemap.xml': { redirect: '/sitemap.xml' } })
    assert.match(result.error, /redirected more than 5 times/)
  })
})

describe('a sitemap that is too big', () => {
  // 60 MB of spaces zips to about 60 KB - small to send, too big to unzip.
  const bomb = { gzipOfMb: 60 }

  it('is skipped when a child of an index unzips past 50 MB, and the rest still read', async () => {
    const port = await freePort()
    const result = served(port, {
      '/sitemap.xml': index(`http://127.0.0.1:${port}/ok.xml`, `http://127.0.0.1:${port}/bomb.xml.gz`),
      '/ok.xml': urlset('/fine'),
      '/bomb.xml.gz': bomb,
    })
    assert.equal(result.error, null)
    assert.deepEqual(result.pages, ['/fine'])
    assert.match(result.printed, /bomb\.xml\.gz \(.*larger than 50 MB/)
  })

  it('stops the run with a clear message when it is the root sitemap', async () => {
    const port = await freePort()
    const result = served(port, { '/sitemap.xml.gz': bomb }, '/sitemap.xml.gz')
    assert.match(result.error, /larger than 50 MB, the most a sitemap may be/)
  })
})

describe('result file names', () => {
  const stems = (paths) =>
    evaluate(
      project({ 'sitesweep.config.mjs': config({ site: { origin: 'http://localhost:1' }, pages: { source: 'urls', urls: ['/'] } }) }),
      `const { stemOf } = await import(${JSON.stringify(srcUrl('runner/helpers/stem.ts'))})
       console.log(JSON.stringify(${JSON.stringify(paths)}.map(stemOf)))`,
    )

  it('never gives two pages one name, even when they only differ in punctuation or case', () => {
    const [slash, dash, upper, lower] = stems(['/blog/post', '/blog-post', '/About', '/about'])
    assert.notEqual(slash, dash)
    assert.notEqual(upper.toLowerCase(), lower.toLowerCase(), 'Windows ignores case in file names')
  })

  it('stays readable and safe for any file system', () => {
    const [root, odd, long] = stems(['/', '/../../etc/passwd?x=<script>', `/${'a'.repeat(300)}`])
    assert.match(root, /^root-[0-9a-f]{6}$/)
    assert.match(odd, /^etc-passwd-x-script-[0-9a-f]{6}$/)
    assert.ok(long.length <= 87, 'long paths are cut')
    for (const stem of [root, odd, long]) assert.match(stem, /^[A-Za-z0-9-]+$/)
  })
})
