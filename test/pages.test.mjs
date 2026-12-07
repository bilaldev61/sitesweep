// The page list: sitemaps (plain, gzipped, indexes), robots.txt, and the sample `noise` takes.
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { after, describe, it } from 'node:test'
import { cleanup, config, evaluate, project, srcUrl } from './helpers.mjs'

after(cleanup)

const urlset = (...locs) => `<?xml version="1.0"?><urlset>${locs.map((loc) => `<url><loc>${loc}</loc></url>`).join('')}</urlset>`
const TYPES = [
  { type: 'home', pattern: '^/$' },
  { type: 'product', pattern: '^/p/' },
]

/** The pages `surveyPages()` returns for a project, with `env` set for the run. */
function pagesIn(files, pages, env = {}) {
  const dir = project({ ...files, 'sitesweep.config.mjs': config({ site: { origin: 'http://localhost:8080' }, pages: { types: TYPES, ...pages } }) })
  return evaluate(
    dir,
    `Object.assign(process.env, ${JSON.stringify(env)})
     const { surveyPages } = await import(${JSON.stringify(srcUrl('runner/helpers/sitemap.ts'))})
     console.log(JSON.stringify(await surveyPages()))`,
  )
}

describe('reading a sitemap', () => {
  const index = `<?xml version="1.0"?><sitemapindex>
    <sitemap><loc>http://localhost:8080/pages.xml</loc></sitemap>
    <sitemap><loc>http://localhost:8080/products.xml.gz</loc></sitemap>
  </sitemapindex>`
  const pages = pagesIn(
    {
      'sitemap.xml': index,
      'pages.xml': urlset('http://localhost:8080/', 'http://localhost:8080/about/', 'http://localhost:8080/account/orders', 'http://localhost:8080/about'),
      'products.xml.gz': gzipSync(urlset('<![CDATA[http://localhost:8080/p/one]]>', 'http://localhost:8080/p/two?colour=red&amp;size=m', 'http://localhost:8080/p/three')),
      'robots.txt': 'User-agent: *\nDisallow: /account\n',
    },
    { source: 'sitemap', sitemap: 'sitemap.xml', robots: 'robots.txt', extraUrls: ['/contact'] },
  )
  const paths = pages.map((page) => page.pathname)

  it('follows an index into a plain and a gzipped child', () => {
    assert.ok(paths.includes('/about'))
    assert.ok(paths.includes('/p/one'), 'CDATA in a gzipped child')
    assert.ok(paths.includes('/p/three'))
  })

  it('drops query-string variants, robots.txt Disallow paths and duplicates', () => {
    assert.ok(!paths.some((p) => p.startsWith('/p/two')), 'a query string is the same document')
    assert.ok(!paths.includes('/account/orders'), 'robots.txt says Disallow')
    assert.equal(paths.filter((p) => p === '/about').length, 1, '/about/ and /about are one page')
  })

  it('adds extraUrls the sitemap leaves out', () => {
    assert.ok(paths.includes('/contact'))
  })

  it('types each page by the first matching pattern', () => {
    assert.equal(pages.find((p) => p.pathname === '/').type, 'home')
    assert.equal(pages.find((p) => p.pathname === '/p/one').type, 'product')
    assert.equal(pages.find((p) => p.pathname === '/about').type, 'page', 'unmatched pages get the fallback type')
  })
})

describe('a list of pages in the config', () => {
  it('is used as written, normalised', () => {
    const pages = pagesIn({}, { source: 'urls', urls: ['/', 'about', '/p/x/'] })
    assert.deepEqual(pages.map((p) => p.pathname), ['/', '/about', '/p/x'])
  })

  it('--limit takes the first pages', () => {
    const pages = pagesIn({}, { source: 'urls', urls: ['/', '/a', '/b', '/c'] }, { SITESWEEP_SURVEY_LIMIT: '2' })
    assert.deepEqual(pages.map((p) => p.pathname), ['/', '/a'])
  })
})

describe('the sample `sitesweep noise` takes', () => {
  const urls = ['/', '/p/1', '/p/2', '/p/3', '/p/4', '/about', '/faq']
  const sample = (env) => pagesIn({}, { source: 'urls', urls }, env).map((p) => p.pathname)

  it('takes pages in turn from each type, not the first N', () => {
    assert.deepEqual(sample({ SITESWEEP_SURVEY_SAMPLE: '4' }), ['/', '/p/1', '/about', '/p/2'])
  })

  it('is the same on every run', () => {
    assert.deepEqual(sample({ SITESWEEP_SURVEY_SAMPLE: '5' }), sample({ SITESWEEP_SURVEY_SAMPLE: '5' }))
  })

  it('stops at the pages there are', () => {
    assert.equal(sample({ SITESWEEP_SURVEY_SAMPLE: '50' }).length, urls.length)
  })
})
