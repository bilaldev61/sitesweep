import { existsSync } from 'node:fs'
import { Launcher } from 'chrome-launcher'
import puppeteer, { type Browser } from 'puppeteer-core'
import { envKey, envValue } from './settings.ts'

/**
 * A page can start a download by itself - a script clicking a download link - and Chrome would save
 * it to the Downloads folder of whoever runs sitesweep. Measuring a page never needs a file saved, so
 * every Chrome the run drives refuses downloads: each context the journey opens, and Lighthouse's.
 */
export async function denyDownloads(browser: Browser, browserContextId?: string): Promise<void> {
  const session = await browser.target().createCDPSession()
  try {
    await session.send('Browser.setDownloadBehavior', { behavior: 'deny', ...(browserContextId ? { browserContextId } : {}) })
  } finally {
    await session.detach().catch(() => {})
  }
}

/**
 * The same for a Chrome something else launched (Lighthouse's), reached on its debugging port.
 * Chrome drops the setting when the connection that made it closes, so the connection is held
 * open until the returned function is called: call it only once the audits are over.
 */
export async function denyDownloadsOnPort(port: number): Promise<() => Promise<void>> {
  const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${port}` })
  try {
    const session = await browser.target().createCDPSession()
    await session.send('Browser.setDownloadBehavior', { behavior: 'deny' })
  } catch (error) {
    await browser.disconnect().catch(() => {})
    throw error
  }
  return async () => {
    await browser.disconnect().catch(() => {})
  }
}

/**
 * The Chrome the survey drives: the one already installed on this machine.
 *
 * The survey used to borrow Playwright's own Chromium, which meant a ~2 GB browser download before a
 * single page could be measured. Lighthouse already depends on `chrome-launcher` (to find a Chrome) and
 * `puppeteer-core` (to drive one), so pointing both at the installed browser costs no new dependency
 * and no download - which is what makes the survey installable as a package on its own.
 *
 * `${prefix}_CHROME_PATH` wins when it is set, for a machine with several Chromes or a portable one;
 * otherwise chrome-launcher's own search (CHROME_PATH, then the standard install locations) decides.
 */
export function findChrome(): string {
  const override = envValue('CHROME_PATH')
  if (override) {
    if (!existsSync(override)) throw new Error(`${envKey('CHROME_PATH')} points at ${override}, which does not exist.`)
    return override
  }
  const [found] = Launcher.getInstallations()
  if (!found) {
    throw new Error(
      'No installed Google Chrome was found. Install Chrome, or point the survey at one with\n' +
        `${envKey('CHROME_PATH')}=<path to chrome.exe / Google Chrome / chromium>.`,
    )
  }
  return found
}
