/**
 * One measured device, built by run.ts from an entry of `devices` in the config.
 *
 * These are emulated profiles, not physical hardware: the viewport, scale factor, touch surface and
 * user agent are set on the page, and Chrome applies the layout and media-query rules a real device
 * would. Network and CPU throttling are deliberately not part of a profile: the journey should look
 * like the machine it runs on, and realistic conditions belong to the Lighthouse pass (helpers/audit.ts),
 * which simulates slow 4G and a 4x CPU slowdown instead.
 */
export type DeviceProfile = {
  name: string
  label: string
  /** True when the viewport is narrower than the config's `phoneChromeBelow`. */
  phoneLayout: boolean
  /** Lighthouse's preset for this profile. It has two values; tablet is a judgement made in the config. */
  formFactor: 'mobile' | 'desktop'
  use: {
    viewport: { width: number; height: number }
    screen: { width: number; height: number }
    deviceScaleFactor: number
    isMobile: boolean
    hasTouch: boolean
    userAgent: string
    defaultBrowserType: 'chromium'
  }
}
