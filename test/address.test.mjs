// Where the run may connect, decided by the IP address a name resolves to: what each address counts
// as, which a public or a local site may reach, and that a name changing its answer between two
// lookups (DNS rebinding) is caught on the lookup that is used.
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { cleanup, config, evaluate, project, srcUrl } from './helpers.mjs'

after(cleanup)

const dir = () => project({ 'sitesweep.config.mjs': config({ site: { origin: 'http://localhost:1' }, pages: { source: 'urls', urls: ['/'] } }) })

/** Runs `body` with the address module imported as `a`, and returns what it printed as JSON. */
const run = (body) =>
  evaluate(
    dir(),
    `const a = await import(${JSON.stringify(srcUrl('runner/helpers/address.ts'))})
     const result = await (async () => { ${body} })()
     console.log(JSON.stringify(result))`,
  )

describe('what an address counts as', () => {
  const kinds = run(
    `return Object.fromEntries(${JSON.stringify([
      '8.8.8.8',
      '93.184.215.14',
      '127.0.0.1',
      '127.8.9.10',
      '0.0.0.0',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '172.32.0.1',
      '192.168.1.1',
      '100.64.0.1',
      '169.254.169.254',
      '169.254.1.1',
      '100.100.100.200',
      '::1',
      '::',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:8.8.8.8',
      'fe80::1',
      'fd00:ec2::254',
      'fd12:3456::1',
      '2606:4700:4700::1111',
      'not-an-address',
    ])}.map((ip) => [ip, a.kindOf(ip)]))`,
  )

  it('knows public addresses', () => {
    for (const ip of ['8.8.8.8', '93.184.215.14', '172.32.0.1', '::ffff:8.8.8.8', '2606:4700:4700::1111']) assert.equal(kinds[ip], 'public', ip)
  })

  it('knows this computer, including 0.0.0.0 and IPv6 spellings of it', () => {
    for (const ip of ['127.0.0.1', '127.8.9.10', '0.0.0.0', '::1', '::', '::ffff:127.0.0.1']) assert.equal(kinds[ip], 'loopback', ip)
  })

  it('knows private networks', () => {
    for (const ip of ['10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', 'fd12:3456::1']) assert.equal(kinds[ip], 'private', ip)
  })

  it('knows where cloud servers keep their secret settings, in every spelling', () => {
    for (const ip of ['169.254.169.254', '169.254.1.1', '100.100.100.200', '::ffff:169.254.169.254', 'fe80::1', 'fd00:ec2::254']) assert.equal(kinds[ip], 'metadata', ip)
  })

  it('never treats text it cannot read as a public address', () => {
    assert.notEqual(kinds['not-an-address'], 'public')
  })
})

describe('which addresses a site may reach', () => {
  const answers = run(`
    return {
      publicToLoopback: a.refusal('127.0.0.1', 'public'),
      publicToPrivate: a.refusal('192.168.1.1', 'public'),
      publicToPublic: a.refusal('8.8.8.8', 'public'),
      localToLoopback: a.refusal('127.0.0.1', 'local'),
      localToPrivate: a.refusal('192.168.1.1', 'local'),
      localToMetadata: a.refusal('169.254.169.254', 'local'),
      names: Object.fromEntries(['localhost', 'bstore.localhost', 'shop.test', 'printer.local', 'intranet', '127.0.0.1', '192.168.1.50', '[::1]', 'example.com', 'www.bilal.dev', '8.8.8.8'].map((n) => [n, a.reachOfName(n)])),
    }`)

  it('lets a public site reach only public addresses', () => {
    assert.match(answers.publicToLoopback, /this computer itself, while the site you measure is public/)
    assert.match(answers.publicToPrivate, /a private network address/)
    assert.equal(answers.publicToPublic, null)
  })

  it('lets a local site reach local addresses, so measuring localhost keeps working', () => {
    assert.equal(answers.localToLoopback, null)
    assert.equal(answers.localToPrivate, null)
  })

  it('never lets anything reach a cloud-metadata address, even a local site', () => {
    assert.match(answers.localToMetadata, /cloud servers keep their secret settings - never connected to/)
  })

  it('reads a local site from its name', () => {
    for (const name of ['localhost', 'bstore.localhost', 'shop.test', 'printer.local', 'intranet', '127.0.0.1', '192.168.1.50', '[::1]']) assert.equal(answers.names[name], 'local', name)
    for (const name of ['example.com', 'www.bilal.dev', '8.8.8.8']) assert.equal(answers.names[name], 'public', name)
  })
})

describe('the lookup the sitemap reader connects through', () => {
  it('checks every lookup, so a name that changes its answer is caught (DNS rebinding)', async () => {
    const outcome = run(`
      // A name that answers a public address first and this computer the second time.
      const answers = [[{ address: '93.184.215.14', family: 4 }], [{ address: '127.0.0.1', family: 4 }]]
      const resolve = (host, options, done) => done(null, answers.shift())
      const lookup = a.guardedLookup('public', resolve)
      const ask = () => new Promise((settle) => lookup('evil.example', {}, (error, address) => settle(error ? 'refused: ' + error.message : address)))
      return [await ask(), await ask()]`)
    assert.equal(outcome[0], '93.184.215.14')
    assert.match(outcome[1], /^refused: evil\.example points to 127\.0\.0\.1, this computer itself/)
  })

  it('refuses a name that hides a private address behind a public one', () => {
    const outcome = run(`
      const resolve = (host, options, done) => done(null, [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.5', family: 4 }])
      return new Promise((settle) => a.guardedLookup('public', resolve)('mixed.example', { all: true }, (error) => settle(error ? error.message : 'connected')))`)
    assert.match(outcome, /mixed\.example points to 10\.0\.0\.5/)
  })
})

describe('the site under test', () => {
  // `addresses` is one answer for every name, or { name: answer } for a phonebook per name.
  const inspect = (origin, addresses, privateNetwork = false) =>
    run(`
      const book = ${JSON.stringify(addresses)}
      const resolve = async (name) => (Array.isArray(book) ? book : book[name] ?? [])
      try {
        const guard = await a.inspectOrigin(${JSON.stringify(origin)}, { privateNetwork: ${privateNetwork}, resolve })
        return guard
      } catch (error) { return { error: error.message } }`)
  const at = (address) => [{ address, family: address.includes(':') ? 6 : 4 }]

  it('pins a public site and its www twin to the addresses they were checked on', () => {
    const guard = inspect('https://shop.example.com', { 'shop.example.com': at('93.184.215.14'), 'www.shop.example.com': at('93.184.215.15') })
    assert.equal(guard.reach, 'public')
    assert.deepEqual(guard.chromeFlags, ['--host-resolver-rules=MAP shop.example.com 93.184.215.14, MAP www.shop.example.com 93.184.215.15'])
  })

  it('closes the www twin when it points somewhere private, so a redirect to it leads nowhere', () => {
    const guard = inspect('https://evil.example.com', { 'evil.example.com': at('93.184.215.14'), 'www.evil.example.com': at('192.168.1.1') })
    assert.deepEqual(guard.chromeFlags, ['--host-resolver-rules=MAP evil.example.com 93.184.215.14, MAP www.evil.example.com ~NOTFOUND'])
  })

  it('closes the twin of a www origin too, and one that does not exist', () => {
    const guard = inspect('https://www.shop.example.com', { 'www.shop.example.com': at('2606:4700::1') })
    assert.deepEqual(guard.chromeFlags, ['--host-resolver-rules=MAP www.shop.example.com [2606:4700::1], MAP shop.example.com ~NOTFOUND'])
  })

  it('closes a public name that does not resolve yet, so it cannot resolve somewhere private later', () => {
    const guard = inspect('https://not-yet.example.com', {})
    assert.deepEqual(guard.chromeFlags, ['--host-resolver-rules=MAP not-yet.example.com ~NOTFOUND, MAP www.not-yet.example.com ~NOTFOUND'])
  })

  it('stops the run when a public name points into this computer or its network', () => {
    const guard = inspect('https://evil.example.com', [{ address: '127.0.0.1', family: 4 }])
    assert.match(guard.error, /is a public name, but it points to 127\.0\.0\.1 \(this computer itself\)/)
    assert.match(guard.error, /privateNetwork: true/, 'and says how to allow a real private staging host')
  })

  it('allows a private staging host when the config says so', () => {
    const guard = inspect('https://staging.company.com', [{ address: '10.0.0.8', family: 4 }], true)
    assert.equal(guard.reach, 'local')
  })

  it('never starts on a cloud-metadata address, whatever the config says', () => {
    for (const privateNetwork of [false, true]) {
      const guard = inspect('http://metadata.example.com', [{ address: '169.254.169.254', family: 4 }], privateNetwork)
      assert.match(guard.error, /points to 169\.254\.169\.254, a link-local address, where cloud servers keep their secret settings/)
    }
  })

  it('measures localhost as a local site, with nothing pinned', () => {
    const guard = inspect('http://localhost:4173', [{ address: '::1', family: 6 }])
    assert.deepEqual(guard, { reach: 'local', chromeFlags: [] })
  })
})

describe('a page that ends somewhere else', () => {
  const verdicts = run(`
    const base = 'https://shop.example.com'
    return {
      same: a.offSite('https://shop.example.com/products/a', base, 'public'),
      www: a.offSite('https://www.shop.example.com/a', base, 'public'),
      router: a.offSite('http://192.168.1.1/admin', base, 'public'),
      other: a.offSite('https://elsewhere.example.org/', base, 'public'),
      errorPage: a.offSite('chrome-error://chromewebdata/', base, 'public'),
      localRedirect: a.offSite('http://127.0.0.1:9000/', 'http://localhost:4173', 'local'),
      localMetadata: a.offSite('http://169.254.169.254/latest/', 'http://localhost:4173', 'local'),
    }`)

  it('is recorded when it stayed on the site, www or not', () => {
    assert.equal(verdicts.same, null)
    assert.equal(verdicts.www, null)
  })

  it('is not recorded when a public site sent it somewhere else, such as a router page', () => {
    assert.match(verdicts.router, /ended on http:\/\/192\.168\.1\.1\/admin, another site than shop\.example\.com - .*nothing from it is kept/)
    assert.match(verdicts.other, /another site/)
  })

  it('is left alone when it is Chrome\'s own error page', () => {
    assert.equal(verdicts.errorPage, null)
  })

  it('may move around a local site, but never onto a cloud-metadata address', () => {
    assert.equal(verdicts.localRedirect, null)
    assert.match(verdicts.localMetadata, /secret settings - nothing from it is kept/)
  })
})
