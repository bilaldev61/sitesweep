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
 * Serves `files` ({ '/path': text, { gzipOfMb } for that many MB of spaces gzipped, { redirect }, or
 * { encoded, as } for text sent with Content-Encoding `as`) on 127.0.0.1:port inside the test process,
 * points the config's sitemap at `root`, and returns what surveyPages() gave plus the requests the
 * server saw and what the run printed. `site` is the origin under test (default: the server itself).
 */
function served(port, files, root = '/sitemap.xml', site = null) {
  const origin = `http://127.0.0.1:${port}`
  const dir = project({ 'sitesweep.config.mjs': config({ site: { origin: site ?? origin }, pages: { source: 'sitemap', sitemap: `${origin}${root}` } }) })
  return evaluate(
    dir,
    `import { createServer } from 'node:http'
     import { brotliCompressSync, gzipSync } from 'node:zlib'
     const files = ${JSON.stringify(files)}
     const seen = []
     const server = createServer((req, res) => {
       seen.push(req.headers.host + req.url)
       const file = files[req.url]
       if (!file) { res.statusCode = 404; return res.end() }
       if (file.redirect) { res.writeHead(302, { location: file.redirect }); return res.end() }
       if (file.encoded) {
         res.setHeader('content-encoding', file.as)
         return res.end(file.as === 'br' ? brotliCompressSync(file.encoded) : gzipSync(file.encoded))
       }
       if (file.trap) return res.end(file.trap + '<loc>' + ' '.repeat(file.spaces) + 'x')
       if (file.many) {
         const locs = []
         for (let i = 0; i < file.many; i++) locs.push('<url><loc>/p' + (i % 50) + '</loc></url>')
         return res.end('<urlset>' + locs.join('') + '</urlset>')
       }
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

describe('the address a sitemap is read from', () => {
  // 93.184.215.14 is a public address: written as a number, the site needs no DNS to be public.
  const publicSite = 'http://93.184.215.14'

  it('is refused when a public site\'s sitemap sits on this computer, before anything is sent', async () => {
    const port = await freePort()
    const result = served(port, { '/sitemap.xml': urlset('/secret') }, '/sitemap.xml', publicSite)
    assert.match(result.error, /127\.0\.0\.1 is this computer itself, while the site you measure is public/)
    assert.deepEqual(result.seen, [], 'this computer is never asked')
  })

  it('is allowed on this computer when the site under test is local', async () => {
    const port = await freePort()
    const result = served(port, { '/sitemap.xml': urlset('/a') })
    assert.equal(result.error, null)
    assert.deepEqual(result.pages, ['/a'])
  })

  it('stops everything when the site under test is a cloud-metadata address', async () => {
    const port = await freePort()
    const result = served(port, { '/sitemap.xml': urlset('/a') }, '/sitemap.xml', 'http://169.254.169.254')
    assert.match(result.error, /site\.origin http:\/\/169\.254\.169\.254 points to 169\.254\.169\.254, a link-local address/)
    assert.deepEqual(result.seen, [])
  })
})

describe('a sitemap built to be slow to read', () => {
  it('is read in a moment: a long run of spaces after <loc> costs one pass, not its square', async () => {
    const port = await freePort()
    // 2 million spaces: the old pattern needed hours for this; one pass needs milliseconds.
    const before = Date.now()
    const result = served(port, { '/sitemap.xml': { trap: urlset('/a', '/b').replace('</urlset>', ''), spaces: 2_000_000 } })
    assert.equal(result.error, null)
    assert.deepEqual(result.pages, ['/a', '/b'])
    assert.ok(Date.now() - before < 10_000, `took ${Date.now() - before} ms`)
  })

  it('survives a sitemap with a million addresses, keeping the first 50,000 as the protocol allows', async () => {
    const port = await freePort()
    // 1,000,000 <loc>s over 50 distinct paths: 25 MB, inside the size limit. Spreading them into one
    // push() used to overflow the call stack.
    const result = served(port, { '/sitemap.xml': { many: 1_000_000 } })
    assert.equal(result.error, null)
    assert.equal(result.pages.length, 50)
    assert.match(result.printed, /lists 1000000 pages; only the first 50000 were read - a sitemap may list at most 50000/)
  })

  it('decodes an address once, so &amp;lt; stays &lt;', async () => {
    const port = await freePort()
    const result = served(port, { '/sitemap.xml': urlset('/a&amp;lt;b', '/c&amp;d', '<![CDATA[ /e ]]>') })
    assert.deepEqual(result.pages, ['/a&lt;b', '/c&d', '/e'])
  })
})

describe('a sitemap index with a broken line', () => {
  it('skips the line and reads the rest, instead of stopping the run', async () => {
    const port = await freePort()
    const result = served(port, {
      '/sitemap.xml': index(`http://127.0.0.1:${port}/ok.xml`, 'http://google.com.127.0.0.1/x.xml', 'http://[broken/x.xml'),
      '/ok.xml': urlset('/a', 'http://[bad/page', '/b'),
    })
    assert.equal(result.error, null)
    assert.deepEqual(result.pages, ['/a', '/b'])
    assert.match(result.printed, /google\.com\.127\.0\.0\.1\/x\.xml \(not a valid address\)/)
  })
})

describe('a sitemap sent compressed', () => {
  it('is read whether the server gzips it or uses brotli', async () => {
    const port = await freePort()
    const result = served(port, {
      '/sitemap.xml': index(`http://127.0.0.1:${port}/gz.xml`, `http://127.0.0.1:${port}/br.xml`),
      '/gz.xml': { encoded: urlset('/from-gzip'), as: 'gzip' },
      '/br.xml': { encoded: urlset('/from-brotli'), as: 'br' },
    })
    assert.equal(result.error, null)
    assert.deepEqual(result.pages, ['/from-gzip', '/from-brotli'])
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
