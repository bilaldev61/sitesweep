import { existsSync } from 'node:fs'
import { Launcher } from 'chrome-launcher'
import { envKey, envValue } from './settings.ts'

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
