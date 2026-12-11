import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { isIP } from 'node:net'
import survey, { configSource } from '../../config.mjs'

/**
 * Where the run may connect, decided by the IP address a name resolves to - not by the name.
 *
 * Comparing host names is not enough: the owner of a domain decides what IP it resolves to, and can
 * point it at 127.0.0.1 (the machine running sitesweep), 192.168.x.x (its network) or 169.254.169.254
 * (a cloud server's metadata service, which hands out the server's credentials). So the addresses the
 * run connects to are checked themselves:
 *
 * - link-local and cloud-metadata addresses are never connected to - no web site lives there;
 * - when the site under test is public, a sitemap is only read from public addresses: a public
 *   site's sitemap may not lead somewhere more private than the site itself;
 * - when the site under test is local (localhost, a LAN address, a .test name), local addresses are
 *   allowed, since measuring a local build is the point.
 *
 * The sitemap reader checks inside each connection's own DNS lookup (guardedLookup), so the address
 * checked is the address connected to: a name that answers a public IP to one lookup and 127.0.0.1 to
 * the next (DNS rebinding) is caught on the lookup that matters. Chrome resolves names itself, so for
 * it the origin is pinned to the address checked here (originGuard's chromeFlags).
 */

export type AddressKind = 'public' | 'private' | 'loopback' | 'metadata'
/** How private a place the run may reach: 'public' for a public site, 'local' for a local one. */
export type Reach = 'public' | 'local'

/** An IPv4 address as a number, or null when the text is not one. */
function v4Number(address: string): number | null {
  const parts = address.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return null
    value = value * 256 + Number(part)
  }
  return value
}

const inV4 = (value: number, base: string, bits: number) => {
  const start = v4Number(base) as number
  return value >= start && value < start + 2 ** (32 - bits)
}

function kindOfV4(value: number): AddressKind {
  // 169.254/16 is where AWS, Google Cloud, Azure, Oracle and DigitalOcean answer metadata requests;
  // 100.100.100.200 is Alibaba Cloud's.
  if (inV4(value, '169.254.0.0', 16) || value === v4Number('100.100.100.200')) return 'metadata'
  // 0.0.0.0 reaches this machine on Linux and macOS, as 127.0.0.1 does.
  if (inV4(value, '127.0.0.0', 8) || inV4(value, '0.0.0.0', 8)) return 'loopback'
  const ranges: Array<[string, number]> = [
    ['10.0.0.0', 8],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
    ['100.64.0.0', 10], // carrier-grade NAT
    ['198.18.0.0', 15], // benchmarking
    ['192.0.0.0', 24], // protocol assignments
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, and broadcast
  ]
  return ranges.some(([base, bits]) => inV4(value, base, bits)) ? 'private' : 'public'
}

/** An IPv6 address as its eight 16-bit groups, or null when the text is not one. */
function v6Groups(address: string): number[] | null {
  let text = address.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
  const tail = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (tail) {
    const v4 = v4Number(tail[1])
    if (v4 === null) return null
    text = `${text.slice(0, -tail[1].length)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const split = (part: string) => (part === '' ? [] : part.split(':'))
  const head = split(halves[0])
  const rest = halves.length === 2 ? split(halves[1]) : []
  const missing = 8 - head.length - rest.length
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest]
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null
  return groups.map((group) => parseInt(group, 16))
}

function kindOfV6(groups: number[]): AddressKind {
  const zeros = (count: number) => groups.slice(0, count).every((group) => group === 0)
  const embedded = groups[6] * 65536 + groups[7]
  if (zeros(8)) return 'loopback' // ::
  if (zeros(7) && groups[7] === 1) return 'loopback' // ::1
  if (zeros(5) && groups[5] === 0xffff) return kindOfV4(embedded) // ::ffff:a.b.c.d
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) return kindOfV4(embedded) // NAT64
  if (zeros(6)) return kindOfV4(embedded) // ::a.b.c.d
  if (groups[0] === 0xfd00 && groups[1] === 0x0ec2 && groups.slice(2, 7).every((group) => group === 0) && groups[7] === 0x254) return 'metadata' // AWS
  if ((groups[0] & 0xffc0) === 0xfe80) return 'metadata' // link-local
  if ((groups[0] & 0xffc0) === 0xfec0 || (groups[0] & 0xfe00) === 0xfc00 || (groups[0] & 0xff00) === 0xff00) return 'private'
  return 'public'
}

/** What kind of place an IP address is. Text that is not an address is never treated as public. */
export function kindOf(address: string): AddressKind {
  const v4 = v4Number(address)
  if (v4 !== null) return kindOfV4(v4)
  const v6 = v6Groups(address)
  return v6 ? kindOfV6(v6) : 'private'
}

const DESCRIBE: Record<Exclude<AddressKind, 'public'>, string> = {
  metadata: 'a link-local address, where cloud servers keep their secret settings',
  loopback: 'this computer itself',
  private: 'a private network address',
}

/** Why the run must not connect to `address`, or null when it may. */
export function refusal(address: string, reach: Reach): string | null {
  const kind = kindOf(address)
  if (kind === 'metadata') return `${DESCRIBE.metadata} - never connected to`
  if (kind !== 'public' && reach === 'public') return `${DESCRIBE[kind]}, while the site you measure is public - a public site's sitemap may not lead somewhere private`
  return null
}

/** The error a refused connection fails with. */
export function blocked(hostname: string, address: string, why: string): Error {
  const error = new Error(hostname === address ? `${address} is ${why}` : `${hostname} points to ${address}, ${why}`)
  return Object.assign(error, { code: 'ESITESWEEPBLOCKED' })
}

/** Names a local site goes by: localhost, a single word, or a suffix reserved for private use. */
const LOCAL_NAME = /(^|\.)(localhost|local|test|internal|lan|home\.arpa)$/i

/** How private a place a site may reach, from the name it was given in the config. */
export function reachOfName(hostname: string): Reach {
  const host = hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) return kindOf(host) === 'public' ? 'public' : 'local'
  return !host.includes('.') || LOCAL_NAME.test(host) ? 'local' : 'public'
}

/** A host without a leading `www.`, so `example.com` and `www.example.com` count as one site. */
export const siteName = (hostname: string) => hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/^www\./, '')

/**
 * Why a page that ended on `finalUrl` must not be recorded, or null when it may.
 *
 * Chrome follows a page's own redirects, and the journey and Lighthouse then screenshot and describe
 * whatever the page ended on - so a public site that redirected to a router's admin page would put
 * that page in the dashboard. When the site is public, a page that left it is not recorded at all.
 * Nothing that is not http(s) is a page to leak (Chrome's own error page, about:blank).
 */
export function offSite(finalUrl: string, baseUrl: string, reach: Reach): string | null {
  let final: URL
  try {
    final = new URL(finalUrl)
  } catch {
    return null
  }
  if (final.protocol !== 'http:' && final.protocol !== 'https:') return null
  const host = final.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && kindOf(host) === 'metadata') return `the page ended on ${final.href}, ${DESCRIBE.metadata} - nothing from it is kept`
  if (reach === 'local') return null
  const measured = new URL(baseUrl).hostname
  if (siteName(host) === siteName(measured)) return null
  return `the page ended on ${final.href}, another site than ${measured} - a page that leaves a public site is not recorded, so nothing from it is kept`
}

type Callback = (error: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void
type Resolver = (hostname: string, options: { all: true }, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void

/**
 * A DNS lookup for node:http's `lookup` option that refuses an address before the connection is made.
 * Every address the name resolves to is checked, so a name cannot hide 127.0.0.1 behind a public one.
 */
export function guardedLookup(reach: Reach, resolve: Resolver = dnsLookup as unknown as Resolver) {
  return (hostname: string, options: { all?: boolean } | Callback, callback?: Callback) => {
    const done = (typeof options === 'function' ? options : callback) as Callback
    const wantsAll = typeof options === 'object' && options?.all === true
    resolve(hostname, { ...(typeof options === 'object' ? options : {}), all: true }, (error, addresses) => {
      if (error) return done(error)
      for (const { address } of addresses) {
        const why = refusal(address, reach)
        if (why) return done(blocked(hostname, address, why))
      }
      if (wantsAll) return done(null, addresses)
      done(null, addresses[0].address, addresses[0].family)
    })
  }
}

export type Guard = {
  reach: Reach
  /** Chrome switches that pin the origin's name to the address checked here, so Chrome cannot be sent elsewhere by a second DNS answer. */
  chromeFlags: string[]
}

type ResolveAll = (hostname: string) => Promise<LookupAddress[]>
const resolveAll: ResolveAll = (hostname) =>
  new Promise((resolve, reject) => dnsLookup(hostname, { all: true }, (error, addresses) => (error ? reject(error) : resolve(addresses))))

/**
 * Checks the origin the run measures, before anything is read from it.
 *
 * A public name that resolves to a private address is exactly how a domain is made to lead into the
 * measuring machine, so it stops the run - unless the config says the site is a server on a private
 * network (`site.privateNetwork`), as a staging host behind a VPN is. No origin may resolve to a
 * link-local or cloud-metadata address. A name that does not resolve is left for the run to report.
 */
export async function inspectOrigin(origin: string, options: { privateNetwork?: boolean; resolve?: ResolveAll } = {}): Promise<Guard> {
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, '')
  const family = isIP(host)
  const addresses: LookupAddress[] = family ? [{ address: host, family }] : await (options.resolve ?? resolveAll)(host).catch(() => [])

  const metadata = addresses.find(({ address }) => kindOf(address) === 'metadata')
  if (metadata) throw new Error(`site.origin ${origin} points to ${metadata.address}, ${DESCRIBE.metadata}. No web site lives there, so the run does not start.`)

  if (reachOfName(host) === 'local' || options.privateNetwork) return { reach: 'local', chromeFlags: [] }

  const inward = addresses.find(({ address }) => kindOf(address) !== 'public')
  if (inward) {
    const kind = kindOf(inward.address) as Exclude<AddressKind, 'public' | 'metadata'>
    throw new Error(
      `site.origin ${origin} is a public name, but it points to ${inward.address} (${DESCRIBE[kind]}).\n` +
        `That is how a domain is made to lead into this computer or its network, so the run does not start.\n` +
        `If ${host} is your own server on a private network (a staging host behind a VPN), say so in ${configSource}:\n\n` +
        `    site: { origin: '${origin}', privateNetwork: true }`,
    )
  }
  if (family) return { reach: 'public', chromeFlags: [] }

  // The www twin counts as the same site (offSite), so a page may redirect to it - which makes it a
  // second way in: pinned too when it resolves to public addresses, closed when it does not, so a
  // redirect to it cannot reach an address that was never checked. The origin itself is closed when it
  // did not resolve at all, so it cannot resolve somewhere private later in the run.
  const twin = host.startsWith('www.') ? host.slice(4) : `www.${host}`
  const twinAddresses = await (options.resolve ?? resolveAll)(twin).catch(() => [] as LookupAddress[])
  const twinPublic = twinAddresses.length > 0 && twinAddresses.every(({ address }) => kindOf(address) === 'public')
  return { reach: 'public', chromeFlags: [`--host-resolver-rules=${pinRule(host, addresses[0])}, ${pinRule(twin, twinPublic ? twinAddresses[0] : undefined)}`] }
}

/** One host-resolver rule: the name to the checked address, or to nothing when there is none. */
const pinRule = (host: string, address: LookupAddress | undefined) =>
  `MAP ${host} ${!address ? '~NOTFOUND' : address.family === 6 ? `[${address.address}]` : address.address}`

let current: Promise<Guard> | null = null

/**
 * The run's one origin check, made once. run.ts calls it with the origin it measures before anything
 * else; the sitemap reader and Lighthouse then get the same answer. Without an argument it checks the
 * configured origin.
 */
export function originGuard(origin?: string): Promise<Guard> {
  current ??= inspectOrigin(origin ?? String(survey.site.origin ?? survey.site.previewOrigin), { privateNetwork: (survey.site as { privateNetwork?: unknown }).privateNetwork === true })
  return current
}
