import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import puppeteer, { type Browser, type ElementHandle, type Page } from 'puppeteer-core'
import survey, { projectRoot } from '../config.mjs'
import type { DeviceProfile } from './devices.ts'
import globalSetup from './global-setup.ts'
import { offSite, originGuard } from './helpers/address.ts'
import { auditRoutes, type AuditTarget, type RouteAudit } from './helpers/audit.ts'
import { denyDownloads, findChrome } from './helpers/chrome.ts'
import { checkOrigin, envKey, envValue, lighthouseAudits, resolveBaseUrl, surveyOut, showBrowser, surveyTraces, usesExternalOrigin, workerCount } from './helpers/settings.ts'
import { surveyPages, type PageType, type SurveyPage } from './helpers/sitemap.ts'
import { stemOf } from './helpers/stem.ts'
import { RATE_LIMIT_WINDOW_MS, apiBudget, recordApiCalls, waitForApiHeadroom } from './helpers/throttle.ts'
import { formatTraceSize, startChromeTrace, type CdpSessionLike } from './helpers/trace.ts'
import { COLLECTOR, attributionLines, finishVitals, formatVitals, installVitalCollector, readCollector, type VitalsSnapshot } from './helpers/vitals.ts'

/**
 * The full-site survey: every page on the list, one at a time, both instruments, one dashboard.
 *
 * `sitesweep` runs this file (through survey.mjs). It used to be a Playwright spec;
 * it is now a plain Node script driving the installed Chrome through puppeteer-core, which Lighthouse
 * already depends on - so the survey needs no browser download and no test runner. Playwright stays
 * where it earns its keep: the functional journeys in tests/browser/journeys.
 *
 * The measurement is the one the spec made, step for step: a fresh browser context per page, the Web
 * Vitals collector injected before the first byte, the same waits, the same wheel scroll, the same one
 * click, the same reads, the same thumbnail, the same keep-if-breached trace. Then Lighthouse on every
 * page per device. Rows go to the folders named by `output.results` in the survey config:
 *   data/vitals/<device>__<page>.json   one row per page per device, from the journey
 *   data/audit/<device>__<page>.json    one row per page per device, from Lighthouse
 *   reports/<device>-<page>.html        Lighthouse's own report
 *   shots/<device>__<page>.jpg          the thumbnail
 *   traces/<device>__<page>.json        a Chrome performance trace, only where the journey breached
 *
 * Like the spec, it asserts only that a measurement exists. A page that fails is reported, its row is
 * skipped, the run carries on, and the exit code says the census is incomplete.
 */

const PROJECT = projectRoot
const SURVEY_DIR = path.resolve(PROJECT, surveyOut() || String(survey.output.results))
const VITALS_DIR = path.join(SURVEY_DIR, 'data', 'vitals')
const AUDIT_DIR = path.join(SURVEY_DIR, 'data', 'audit')
const SHOT_DIR = path.join(SURVEY_DIR, 'shots')
const REPORT_DIR = path.join(SURVEY_DIR, 'reports')
const TRACE_DIR = path.join(SURVEY_DIR, 'traces')

const THUMB_HEIGHT = Number(survey.journey.thumb.height)
const THUMB_QUALITY = Number(survey.journey.thumb.quality)
const TRACE_INP_MS = Number(survey.trace.inpMs)
const TRACE_CLS = Number(survey.trace.cls)
const GRID_TYPES = new Set(survey.journey.ready.gridTypes as string[])
const GRID_SELECTOR = (survey.journey.ready.gridSelector as string | null) ?? null
const SHELL_SELECTOR = (survey.journey.ready.shellSelector as string | null) ?? null
const READY_TIMEOUT_MS = Number(survey.journey.ready.idleTimeoutMs)
const SETTLE_MS = Number(survey.journey.settleMs)
const TOP_SETTLE_MS = Number(survey.journey.topSettleMs)
const SCROLL_STEPS = Number(survey.journey.scrollSteps)
/** Null when the config names no click: the journey then only scrolls, and INP is not measured. */
const CLICK = (survey.journey.click ?? null) as { role: string; namePattern: string; flags: string } | null
const VITALS_GLOBAL = String(survey.collector.globalName)
const API_PATH_PREFIX = (survey.budgets.apiPathPrefix as string | null) ?? null
const THROTTLE_TEXT = (survey.budgets.throttleText as string | null) ?? null

/** The timeouts the Playwright config gave the spec, kept so a slow page fails the same way it did. */
const PAGE_TIMEOUT_MS = 300_000
const NAVIGATION_TIMEOUT_MS = 30_000
const ACTION_TIMEOUT_MS = 15_000
const SERVER_TIMEOUT_MS = 300_000

/** Chromium recovers from this one by design; everything else the app throws is a failed page. */
const BENIGN_PAGE_ERRORS = /ResizeObserver loop (completed with undelivered notifications|limit exceeded)/

const write = (file: string, payload: unknown) => writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8')
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type VitalsRow = {
  device: string
  pathname: string
  type: PageType
  label: string
  url: string
  title: string | null
  viewport: { width: number; height: number }
  vitals: VitalsSnapshot
  moved: string | null
  scrolledTo: number
  clicked: boolean
  thumb: string
  trace: string | null
  traceBytes: number
  traceCaptured: number
  traceWire: number
  notes: string[]
  /** What the page wrote to the console as an error, and what it threw without catching. */
  errors: BrowserError[]
  measuredAt: string
}

type BrowserError = {
  /** 'exception' = thrown and never caught (the page counts as failed); 'console' = console.error or a failed load. */
  kind: 'exception' | 'console'
  text: string
  /** Script or resource URL, with line when the browser gives one. */
  source: string | null
}

/** Enough to name what broke; a page that logs in a loop must not grow its row without bound. */
const MAX_ERRORS = 20
const MAX_ERROR_TEXT = 300

type AuditRow = RouteAudit & { device: string; type: PageType; pathname: string }

// --- devices --------------------------------------------------------------------

type DeviceSpec = (typeof survey.devices)[number] & { userAgent?: string }

/**
 * A device profile built from the config alone. The Playwright descriptors the journeys use only ever
 * contributed a user agent, so that is rebuilt here from the Chrome actually running: a phone profile
 * gets Android Chrome's string with the configured model, everything else the Windows desktop one.
 * A device that needs a specific string names it as `userAgent` in the config.
 */
function profileOf(spec: DeviceSpec, chromeVersion: string): DeviceProfile {
  const model = spec.base && spec.base !== 'Desktop Chrome' ? spec.base : 'K'
  const userAgent =
    spec.userAgent ??
    (spec.isMobile
      ? `Mozilla/5.0 (Linux; Android 14; ${model}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Mobile Safari/537.36`
      : `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`)
  return {
    name: spec.name,
    label: spec.label,
    phoneLayout: spec.viewport.width < Number(survey.phoneChromeBelow),
    formFactor: spec.formFactor,
    use: {
      viewport: spec.viewport,
      screen: spec.viewport,
      deviceScaleFactor: spec.deviceScaleFactor,
      isMobile: spec.isMobile,
      hasTouch: spec.hasTouch,
      userAgent,
      defaultBrowserType: 'chromium',
    },
  }
}

function requestedDevices(): DeviceSpec[] {
  const all = survey.devices as DeviceSpec[]
  const names = envValue('SURVEY_DEVICES').split(',').map((name) => name.trim()).filter(Boolean)
  if (names.length === 0) return [all[0]]
  const unknown = names.filter((name) => !all.some((device) => device.name === name))
  if (unknown.length) throw new Error(`Unknown device(s) ${unknown.join(', ')} - the config defines ${all.map((d) => d.name).join(', ')}.`)
  return all.filter((device) => names.includes(device.name))
}

// --- the preview server (what Playwright's webServer did) -----------------------

/** Starts the configured preview command and waits until the origin answers. */

/**
 * --show-browser: Chrome opens with an empty window of its own, and brings it back to the front each time
 * a page window closes. Minimising does not survive that, so the window is moved off the screen instead.
 */
async function hideStartWindow(browser: Browser): Promise<void> {
  for (const page of await browser.pages()) {
    const session = await page.createCDPSession()
    const { windowId } = await session.send('Browser.getWindowForTarget')
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
    await session.send('Browser.setWindowBounds', { windowId, bounds: { left: -32000, top: -32000, width: 200, height: 200 } })
    await session.detach().catch(() => {})
  }
}
/**
 * --show-browser: the emulated screen (1920x1080 for desktop) is usually larger than the window it is
 * shown in, so Chrome would show only its top-left corner. The page keeps its emulated size and is
 * drawn smaller to fit, the way DevTools' device mode does - only the picture on screen is scaled.
 * The window is then narrowed to the scaled page and centred, so no empty strip is left beside it.
 * Returns the scale, which clickTarget needs: mouse input lands on the scaled picture.
 */
async function fitInWindow(page: Page, profile: DeviceProfile, shownIn: { width: number; height: number }): Promise<number> {
  const { width, height } = profile.use.viewport
  const scale = Math.min(1, shownIn.width / width, shownIn.height / height)
  if (scale >= 1) return 1
  const session = await page.createCDPSession()
  await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: profile.use.deviceScaleFactor, mobile: profile.use.isMobile, scale })
  const pictureWidth = Math.ceil(width * scale)
  if (pictureWidth >= shownIn.width - 1) return scale
  const { windowId, bounds } = await session.send('Browser.getWindowForTarget')
  const outer = { left: bounds.left ?? 0, top: bounds.top ?? 0, width: bounds.width ?? shownIn.width, height: bounds.height ?? shownIn.height }
  const narrowed = pictureWidth + (outer.width - shownIn.width)
  await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
  await session.send('Browser.setWindowBounds', {
    windowId,
    bounds: { left: outer.left + Math.round((outer.width - narrowed) / 2), top: outer.top, width: narrowed, height: outer.height },
  })
  return scale
}
async function startServer(baseUrl: string): Promise<ChildProcess> {
  const command = String(survey.site.serve.preview)
  console.log(`[survey] starting the site: ${command}`)
  const child = spawn(command, { cwd: PROJECT, shell: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  const tail: string[] = []
  const keep = (chunk: Buffer) => {
    tail.push(...chunk.toString().split(/\r?\n/).filter(Boolean))
    tail.splice(0, Math.max(0, tail.length - 20))
  }
  child.stdout?.on('data', keep)
  child.stderr?.on('data', keep)

  const deadline = Date.now() + SERVER_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`"${command}" exited with ${child.exitCode} before ${baseUrl} answered:\n${tail.join('\n')}`)
    const up = await fetch(baseUrl, { signal: AbortSignal.timeout(2_000) }).then(() => true, () => false)
    if (up) return child
    await sleep(500)
  }
  stopServer(child)
  throw new Error(`${baseUrl} did not answer within ${SERVER_TIMEOUT_MS / 1000}s of "${command}":\n${tail.join('\n')}`)
}

/** The command is a shell chain (`build && preview`), so the whole process tree has to go. */
function stopServer(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.pid === undefined) return
  try {
    // Synchronous: main() calls process.exit right after, which would otherwise win the race.
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    else process.kill(-child.pid, 'SIGTERM')
  } catch {
    console.warn('[survey] the preview server did not stop cleanly - check that its port is free before the next run.')
  }
}

// --- page helpers (the puppeteer versions of helpers/nav.ts and helpers/throttle.ts) ---

async function isRateLimited(page: Page): Promise<boolean> {
  if (!THROTTLE_TEXT) return false
  return page.evaluate((source) => new RegExp(source, 'i').test(document.body?.innerText ?? ''), THROTTLE_TEXT)
}

async function waitForIdle(page: Page): Promise<string | null> {
  try {
    // Playwright's 'networkidle': no request in flight for 500 ms.
    await page.waitForNetworkIdle({ idleTime: 500, concurrency: 0, timeout: READY_TIMEOUT_MS })
    return null
  } catch {
    return `never went idle within ${Math.round(READY_TIMEOUT_MS / 1000)}s - late requests may not be in these numbers`
  }
}

async function gotoShell(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  if (SHELL_SELECTOR) {
    await page.waitForSelector(SHELL_SELECTOR, { visible: true, timeout: ACTION_TIMEOUT_MS })
    return
  }
  await page.waitForNetworkIdle({ idleTime: 500, concurrency: 0, timeout: READY_TIMEOUT_MS }).catch(() => {})
}

/** What the catalog grid is doing: cards, the "Try again" error card, or still loading. */
async function gridState(page: Page): Promise<{ state: 'ready' | 'error' | 'pending'; detail: string }> {
  return page.evaluate((selector) => {
    const grid = document.querySelector(selector)
    if (!grid) return { state: 'pending' as const, detail: '' }
    const retry = Array.from(grid.querySelectorAll('button')).find(
      (button) => (button.textContent ?? '').toLowerCase().includes('try again') && button.checkVisibility(),
    )
    if (retry) {
      const message = retry.parentElement?.querySelector('p')?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
      return { state: 'error' as const, detail: message }
    }
    return { state: grid.querySelectorAll('article').length > 0 ? ('ready' as const) : ('pending' as const), detail: '' }
  }, GRID_SELECTOR!)
}

async function awaitGrid(page: Page, timeout: number) {
  const deadline = Date.now() + timeout
  let state = await gridState(page)
  while (state.state === 'pending' && Date.now() < deadline) {
    await sleep(250)
    state = await gridState(page)
  }
  return state
}

async function gotoReady(page: Page, url: string): Promise<void> {
  if (!GRID_SELECTOR) throw new Error('journey.ready.gridTypes names a page type, but journey.ready.gridSelector is null.')
  await gotoShell(page, url)
  let state = await awaitGrid(page, 30_000)
  if (state.state === 'error' && (await isRateLimited(page))) {
    // One limiter window, then look again - the same wait helpers/throttle.ts makes for the journeys.
    await sleep(RATE_LIMIT_WINDOW_MS)
    await page.reload({ waitUntil: 'domcontentloaded' })
    state = await awaitGrid(page, 30_000)
  }
  if (state.state === 'ready') return
  throw new Error(
    `The catalog never rendered on ${page.url()}` +
      (state.state === 'error' && state.detail ? ` - the page says: "${state.detail}"` : ' - no cards and no error card appeared before the timeout'),
  )
}

/** Real wheel input, not scrollTo, because an interaction is what INP samples. */
async function scrollThrough(page: Page, steps: number): Promise<void> {
  const bottom = await page.evaluate(() => document.body.scrollHeight - window.innerHeight)
  for (let step = 1; step <= steps; step += 1) {
    await page.mouse.wheel({ deltaY: Math.max(240, Math.round(bottom / steps)) })
    await sleep(120)
  }
}

/**
 * The first visible element with the configured role whose accessible name matches the pattern - what
 * Playwright's `getByRole(role, { name: /pattern/ }).first()` found. Computed in the page and handed
 * back as a handle, so the DOM is never marked or changed to find it.
 */
function findByRole(spec: { role: string; namePattern: string; flags: string }): Element | null {
  const implicit: Record<string, string> = {
    button: 'button, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"]',
    link: 'a[href], area[href]',
    checkbox: 'input[type="checkbox"]',
    tab: '',
    menuitem: '',
  }
  const selector = [`[role="${spec.role}"]`, implicit[spec.role] ?? ''].filter(Boolean).join(', ')
  const pattern = new RegExp(spec.namePattern, spec.flags)
  const textOf = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? ''
    if (!(node instanceof Element)) return ''
    if (node.getAttribute('aria-hidden') === 'true') return ''
    if (node instanceof HTMLElement && !node.checkVisibility()) return ''
    const label = node.getAttribute('aria-label')
    if (label && label.trim()) return ` ${label} `
    if (node instanceof HTMLImageElement) return ` ${node.alt} `
    return Array.from(node.childNodes).map(textOf).join('')
  }
  const nameOf = (element: Element): string => {
    const labelledBy = element.getAttribute('aria-labelledby')
    if (labelledBy) return labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ')
    const label = element.getAttribute('aria-label')
    if (label && label.trim()) return label
    if (element instanceof HTMLInputElement) return element.value || element.alt || ''
    return Array.from(element.childNodes).map(textOf).join('') || element.getAttribute('title') || ''
  }
  for (const element of Array.from(document.querySelectorAll(selector))) {
    const box = element.getBoundingClientRect()
    if (box.width === 0 || box.height === 0 || !element.checkVisibility({ visibilityProperty: true })) continue
    if (pattern.test(nameOf(element).replace(/\s+/g, ' ').trim())) return element
  }
  return null
}

/**
 * Polls like Playwright's `toBeVisible()` did, then clicks with a real mouse at the element's centre.
 * `scale` is fitInWindow's: below 1 (--show-browser) the mouse moves over the scaled picture, so the
 * element's page position is scaled the same way, or the click would land beside it.
 */
async function clickTarget(page: Page, url: string, scale: number): Promise<void> {
  const deadline = Date.now() + ACTION_TIMEOUT_MS
  let target: ElementHandle<Element> | null = null
  while (!target && Date.now() < deadline) {
    const handle = await page.evaluateHandle(findByRole, CLICK!)
    target = handle.asElement() as ElementHandle<Element> | null
    if (!target) {
      await handle.dispose()
      await sleep(200)
    }
  }
  if (!target) throw new Error(`${url} has no ${survey.brand.click} - the page did not render its controls`)
  if (scale < 1) {
    await target.scrollIntoView()
    const box = await target.boundingBox()
    if (!box) throw new Error(`${url}: ${survey.brand.click} has no box to click`)
    await page.mouse.click((box.x + box.width / 2) * scale, (box.y + box.height / 2) * scale)
  } else {
    await target.click()
  }
  await target.dispose()
}

// --- phase 1: the vitals journey ------------------------------------------------

async function journey(browser: Browser, profile: DeviceProfile, baseUrl: string, item: SurveyPage, traceMode: 'off' | 'breach' | 'all'): Promise<string[]> {
  const url = `${baseUrl}${item.pathname}`
  const notes: string[] = []
  const stem = stemOf(item.pathname)
  const pageErrors: string[] = []
  const errors: BrowserError[] = []
  const keepError = (error: BrowserError) => {
    const text = error.text.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_TEXT)
    if (!text || errors.length >= MAX_ERRORS) return
    if (errors.some((seen) => seen.kind === error.kind && seen.text === text && seen.source === error.source)) return
    errors.push({ ...error, text })
  }
  const api = { calls: 0 }

  // A fresh context per page is what Playwright gave every test: no cookie, storage or cache carries over.
  const context = await browser.createBrowserContext()
  try {
    await denyDownloads(browser, context.id)
    const page = await context.newPage()
    page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS)
    page.setDefaultTimeout(ACTION_TIMEOUT_MS)
    const { width, height } = profile.use.viewport
    const shownIn = showBrowser() ? await page.evaluate(() => ({ width: innerWidth, height: innerHeight })) : null
    await page.setViewport({ width, height, deviceScaleFactor: profile.use.deviceScaleFactor, isMobile: profile.use.isMobile, hasTouch: profile.use.hasTouch })
    const shownScale = shownIn ? await fitInWindow(page, profile, shownIn) : 1
    await page.setUserAgent(profile.use.userAgent)
    // Installed before any document exists, exactly as the fixture's addInitScript did.
    await page.evaluateOnNewDocument(installVitalCollector, COLLECTOR)
    page.on('pageerror', (error) => {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      if (BENIGN_PAGE_ERRORS.test(message)) return
      pageErrors.push(message)
      const frame = error instanceof Error ? error.stack?.split('\n').find((line) => /^\s+at /.test(line)) : undefined
      keepError({ kind: 'exception', text: message, source: frame?.replace(/^\s+at\s+/, '') ?? null })
    })
    page.on('console', (message) => {
      if (message.type() !== 'error') return
      const { url, lineNumber } = message.location()
      keepError({ kind: 'console', text: message.text(), source: url ? (lineNumber !== undefined ? `${url}:${lineNumber + 1}` : url) : null })
    })
    page.on('response', (response) => {
      if (API_PATH_PREFIX !== null && new URL(response.url()).pathname.startsWith(API_PATH_PREFIX)) api.calls += 1
    })

    await waitForApiHeadroom(apiBudget(workerCount()))

    const trace = traceMode === 'off' ? null : await startChromeTrace(async () => (await page.createCDPSession()) as unknown as CdpSessionLike)

    if (GRID_TYPES.has(item.type)) {
      await gotoReady(page, url)
    } else {
      await gotoShell(page, url)
      const idle = await waitForIdle(page)
      if (idle) notes.push(idle)
    }

    // A page that left a public site is not scrolled, clicked or screenshotted (see offSite).
    const { reach } = await originGuard()
    const leftOnLoad = offSite(page.url(), baseUrl, reach)
    if (leftOnLoad) throw new Error(leftOnLoad)

    await scrollThrough(page, SCROLL_STEPS)
    if (CLICK) await clickTarget(page, url, shownScale)
    await sleep(SETTLE_MS)

    // The click may have navigated somewhere too.
    const leftOnClick = offSite(page.url(), baseUrl, reach)
    if (leftOnClick) throw new Error(leftOnClick)

    const vitals = finishVitals(await page.evaluate(readCollector, VITALS_GLOBAL))
    if (!vitals) throw new Error(`the collector never installed on ${url} - window.${VITALS_GLOBAL} is missing`)
    if (await isRateLimited(page)) throw new Error(`${url} was served the API rate-limit page, so its vitals describe an error card`)

    const title = await page
      .$eval('h1', (h1) => (h1 as HTMLElement).innerText.replace(/\s+/g, ' ').trim().slice(0, 90))
      .catch(() => null)

    await page.evaluate(() => window.scrollTo(0, 0))
    await sleep(TOP_SETTLE_MS)

    const thumb = `shots/${profile.name}__${stem}.jpg`
    await page.screenshot({
      path: path.join(SHOT_DIR, path.basename(thumb)) as `${string}.jpeg`,
      type: 'jpeg',
      quality: THUMB_QUALITY,
      captureBeyondViewport: false,
      // CSS pixels, so a 3x phone does not write a 1170 px wide JPEG into the dashboard.
      clip: { x: 0, y: 0, width, height: Math.min(height, THUMB_HEIGHT), scale: 1 / profile.use.deviceScaleFactor },
    })

    const row: VitalsRow = {
      device: profile.name,
      pathname: item.pathname,
      type: item.type,
      label: item.label,
      url,
      title,
      viewport: { width, height },
      vitals: finishVitals(await page.evaluate(readCollector, VITALS_GLOBAL)) ?? vitals,
      moved: vitals.clsShifts[0]?.moved ?? null,
      scrolledTo: await page.evaluate(() => Math.round(window.scrollY)),
      clicked: CLICK !== null,
      thumb,
      notes,
      errors,
      trace: null,
      traceBytes: 0,
      traceCaptured: 0,
      traceWire: 0,
      measuredAt: new Date().toISOString(),
    }

    if (trace) {
      const breached = (row.vitals.inp ?? 0) > TRACE_INP_MS || row.vitals.cls > TRACE_CLS
      const keep = traceMode === 'all' || breached
      const outcome = await trace.finish(keep ? path.join(TRACE_DIR, `${row.device}__${stem}.json`) : null)
      row.traceBytes = outcome.bytes
      row.traceCaptured = outcome.captured
      row.traceWire = outcome.wire
      if (outcome.error) notes.push(`trace: ${outcome.error}`)
      if (keep && outcome.bytes) row.trace = `traces/${row.device}__${stem}.json`
    }

    write(path.join(VITALS_DIR, `${row.device}__${stem}.json`), row)
    console.log(`  [vitals:${row.device}] ${item.pathname.padEnd(34)} ${formatVitals(row.vitals)}`)
    for (const line of attributionLines(row.vitals)) console.log(`      ${line}`)
    for (const error of errors.slice(0, 3)) {
      // "Failed to load resource" says nothing on its own; the URL is the whole finding.
      const where = error.source && /^Failed to load resource/.test(error.text) ? ` -> ${error.source}` : ''
      console.log(`      ${error.kind === 'exception' ? 'uncaught' : 'console error'}: ${error.text.slice(0, 140)}${where}`)
    }
    if (errors.length > 3) console.log(`      ... and ${errors.length - 3} more browser error(s), listed in the dashboard`)
    if (row.trace) {
      console.log(`      trace kept ${formatTraceSize(row.traceBytes)} (${formatTraceSize(row.traceWire)} read back) -> ${row.trace} (open in Chrome DevTools > Performance)`)
    } else if (row.traceCaptured) {
      console.log(`      trace discarded: ${formatTraceSize(row.traceCaptured)} recorded, ${formatTraceSize(row.traceWire)} read back, INP and CLS inside the budget`)
    }
    return pageErrors
  } finally {
    recordApiCalls(api.calls)
    await context.close().catch(() => {})
    await waitForApiHeadroom(apiBudget(workerCount()))
  }
}

/**
 * One page, bounded like a Playwright test: a hung page fails on its own instead of stalling the census.
 *
 * `failure` is the run's problem - the page could not be measured. `pageErrors` are the page's own
 * uncaught exceptions: the row is written and they are in it, so they are findings about the site, and
 * they do not fail the run (a site with a script error is exactly what a sweep is for finding).
 */
async function measure(run: () => Promise<string[]>, label: string): Promise<{ failure: string | null; pageErrors: string[] }> {
  let timer: NodeJS.Timeout | undefined
  try {
    const pageErrors = await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${PAGE_TIMEOUT_MS / 1000}s`)), PAGE_TIMEOUT_MS)
      }),
    ])
    return { failure: null, pageErrors }
  } catch (error) {
    return { failure: `${label}: ${error instanceof Error ? error.message : String(error)}`, pageErrors: [] }
  } finally {
    clearTimeout(timer)
  }
}

// --- phase 2: Lighthouse --------------------------------------------------------

async function lighthousePass(profile: DeviceProfile, baseUrl: string, pages: SurveyPage[], chromePath: string): Promise<string | null> {
  const targets: AuditTarget[] = pages.map((item) => ({ key: item.pathname, label: item.label, pathname: item.pathname }))
  let reported = 0
  const persist = (audit: RouteAudit) => {
    const match = pages.find((item) => item.pathname === audit.key)
    const row: AuditRow = { ...audit, device: profile.name, type: match?.type ?? String(survey.pages.fallbackType), pathname: audit.key }
    reported += 1
    write(path.join(AUDIT_DIR, `${row.device}__${stemOf(audit.key)}.json`), row)
    const m = audit.metrics
    const scoreOf = (id: string) => audit.otherScores.find((entry) => entry.label === id)?.score ?? null
    const pct = (score: number | null) => (score === null ? ' ? ' : String(Math.round(score * 100)).padStart(3, ' '))
    console.log(
      `  [lighthouse:${row.device}] ${audit.key.padEnd(34)} perf ${pct(audit.performanceScore)} ` +
        `a11y ${pct(scoreOf('accessibility'))} bp ${pct(scoreOf('best-practices'))} seo ${pct(scoreOf('seo'))} ` +
        `| LCP ${m.lcp}ms CLS ${m.cls} TBT ${m.tbt}ms FCP ${m.fcp}ms SI ${m.speedIndex}ms ` +
        `| failed checks ${audit.checks.length || 'none'}`,
    )
  }

  let failure: string | null = null
  try {
    await auditRoutes({ profile, baseUrl, routes: targets, outDir: REPORT_DIR, chromePath, onAudit: persist })
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  }
  console.log(`  [lighthouse:${profile.name}] ${reported} of ${targets.length} routes reported`)
  if (failure) return `Lighthouse (${profile.name}) stopped early: ${failure}`
  if (reported !== targets.length) return `Lighthouse (${profile.name}): only ${reported} of ${targets.length} pages produced a report - the [audit] lines above name the ones skipped`
  return null
}

// --- main -----------------------------------------------------------------------

async function main(): Promise<number> {
  // What the old playwright.survey.config.ts set before anything ran: a production preview, and Lighthouse on.
  process.env[envKey('TARGET')] = 'preview'
  process.env[envKey('LIGHTHOUSE')] = '1'
  for (const dir of [VITALS_DIR, AUDIT_DIR, SHOT_DIR, REPORT_DIR, TRACE_DIR]) mkdirSync(dir, { recursive: true })

  const baseUrl = resolveBaseUrl().replace(/\/$/, '')
  // Before anything is read from the site, the API probe included: where its name really points
  // decides where the run may go.
  const guard = await originGuard(baseUrl)
  await globalSetup()
  const pages = await surveyPages()
  const devices = requestedDevices()
  const traceMode = surveyTraces()
  const chromePath = findChrome()

  if (checkOrigin().live) {
    // One visit for the journey, one for Lighthouse, per page per device.
    const loads = pages.length * devices.length * (lighthouseAudits() ? 2 : 1)
    console.log(`[survey] measuring a live site: ${baseUrl} - read-only visits (load, scroll, one click), about ${loads} page loads`)
  }

  const server = usesExternalOrigin() ? null : await startServer(baseUrl)
  const failures: string[] = []
  const withPageErrors: string[] = []
  let browser: Browser | null = null
  const stop = () => {
    stopServer(server)
    process.exit(130)
  }
  process.once('SIGINT', stop)

  try {
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless: !showBrowser(),
      // --show-browser: one maximised window per page; fitInWindow scales the emulated screen into it.
      ...(showBrowser() ? { defaultViewport: null } : {}),
      args: ['--disable-gpu', ...(showBrowser() ? ['--start-maximized'] : []), ...guard.chromeFlags],
    })
    if (showBrowser()) await hideStartWindow(browser).catch(() => {})
    const chromeVersion = (await browser.version()).replace(/^[^/]*\//, '')
    console.log(`[survey] driving ${chromePath} (Chrome ${chromeVersion}) - ${pages.length} pages x ${devices.map((d) => d.name).join(', ')}`)

    for (const spec of devices) {
      const profile = profileOf(spec, chromeVersion)
      console.log(`\n[survey] ${profile.label}: phase 1, the vitals journey`)
      for (const item of pages) {
        const label = `${item.pathname} (${profile.name})`
        const { failure, pageErrors } = await measure(() => journey(browser!, profile, baseUrl, item, traceMode), label)
        if (failure) {
          failures.push(failure)
          console.log(`  [vitals:${profile.name}] FAILED ${failure}`)
        }
        if (pageErrors.length) {
          withPageErrors.push(label)
          console.log(`  [vitals:${profile.name}] ${pageErrors.length} uncaught script error(s) on this page - recorded as a finding:\n    ${pageErrors.join('\n    ')}`)
        }
      }
      if (lighthouseAudits()) {
        console.log(`\n[survey] ${profile.label}: phase 2, Lighthouse`)
        const failure = await lighthousePass(profile, baseUrl, pages, chromePath)
        if (failure) failures.push(failure)
      }
    }
  } finally {
    await browser?.close().catch(() => {})
    stopServer(server)
    process.off('SIGINT', stop)
  }

  if (withPageErrors.length) {
    console.log(`\n[survey] uncaught script errors on ${withPageErrors.length} page(s) - findings about the site, listed in the dashboard; the run itself is complete`)
  }
  if (failures.length) {
    console.log(`\n[survey] ${failures.length} failure(s) - the census is incomplete:`)
    for (const failure of failures) console.log(`  - ${failure}`)
    return 1
  }
  return 0
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`\n[survey] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  },
)
