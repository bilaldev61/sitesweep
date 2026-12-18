/**
 * What a config gets for every field it leaves out.
 *
 * A site's config only has to say what is particular to it - its name, how to reach it, where its page
 * list comes from, the one thing to click. Everything here is generic: Google's published thresholds,
 * three common viewports, and the collector's mechanics. examples/bstore.config.mjs spells out every
 * field with the reasoning behind it, for when a default needs changing.
 *
 * Objects are merged field by field (so `journey: { click: ... }` keeps the default scroll settings);
 * arrays and plain values replace the default outright.
 */
export default {
  brand: {
    site: 'My site',
    title: 'sitesweep - every page, every metric',
    label: 'sitesweep',
    /** What the one measured click is called in the report. */
    click: 'measured click',
  },

  /** Prefix of the environment switches: SITESWEEP_WORKERS, SITESWEEP_CHROME_PATH, ... */
  envPrefix: 'SITESWEEP',

  site: {
    /** A running site to measure. When set, nothing is built or served. */
    origin: null,
    devOrigin: null,
    /** Where `serve.preview` answers when origin is null. */
    previewOrigin: 'http://localhost:4173',
    /**
     * Set true when `origin` is a public-looking name for your own server on a private network (a
     * staging host behind a VPN). Without it, a public name that resolves to a private address stops
     * the run, since that is how a domain is made to lead into the measuring machine.
     */
    privateNetwork: false,
    /** A JSON API, only used by `pages.probe`. */
    apiOrigin: null,
    serve: { preview: null, dev: null, sitemap: null },
    /** Printed when something the run needs is not running. */
    startHint: 'start the site first',
  },

  pages: {
    /** 'urls' = the list below; 'sitemap' = read `sitemap` (a file or a URL, plain or an index). */
    source: 'urls',
    sitemap: 'sitemap.xml',
    robots: null,
    urls: ['/'],
    extraUrls: [],
    /** First matching pattern names a page's type; the dashboard groups by it. */
    types: [{ type: 'home', pattern: '^/$' }],
    fallbackType: 'page',
    /** An API request that must return content before a run starts. Null = no check. */
    probe: null,
  },

  journey: {
    ready: {
      /** Page types that render a grid of cards after load, and the grid's selector. */
      gridTypes: [],
      gridSelector: null,
      /** An element every page shows once the app has rendered; null = wait for the network to go quiet. */
      shellSelector: null,
      idleTimeoutMs: 20000,
    },
    scrollSteps: 4,
    settleMs: 500,
    topSettleMs: 300,
    thumb: { height: 320, quality: 45 },
    /**
     * The one interaction INP is measured from, found like a screen reader would: a role and a pattern
     * matched against the accessible name. Null = no click, and INP is not measured.
     * @type {{ role: string, namePattern: string, flags: string } | null}
     */
    click: null,
  },

  collector: { globalName: '__sitesweepVitals', eventFloorMs: 16, legacyEventFloorMs: 40 },

  /** API rate limiting to stay under. 0 = the site does not throttle; no pacing. */
  budgets: {
    rateLimitPerMinute: 0,
    headroomFactor: 0.75,
    minPerWorker: 5,
    windowMs: 60000,
    typicalSpend: 14,
    apiPathPrefix: null,
    throttleText: null,
    workers: 1,
  },

  /** The first device is the one measured when no device flag is given. */
  devices: [
    { name: 'mobile', label: 'Mobile 390x844', base: 'Pixel 7', viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, formFactor: 'mobile' },
    { name: 'tablet', label: 'Tablet 820x1180', base: 'Desktop Chrome', viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, isMobile: false, hasTouch: true, formFactor: 'mobile' },
    { name: 'desktop', label: 'Desktop 1920x1080', base: 'Desktop Chrome', viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false, formFactor: 'desktop' },
  ],

  /** Below this CSS width a site usually shows its phone layout. */
  phoneChromeBelow: 640,

  /** A journey over either limit keeps its Chrome performance trace. */
  trace: { inpMs: 200, cls: 0.1 },

  lab: {
    auditCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
    checkCategories: ['accessibility', 'best-practices', 'seo'],
    unjudgedModes: ['manual', 'notApplicable', 'error', 'informative'],
    failBelow: 0.9,
  },

  /** Google's good / poor cut-offs. */
  thresholds: { lcp: [2500, 4000], fcp: [1800, 3000], tbt: [200, 600], si: [3400, 5800], inp: [200, 500], ttfb: [800, 1800], cls: [0.1, 0.25] },
  /**
   * Lighthouse grades its lab numbers more strictly on a desktop run (its `formFactor: 'desktop'`
   * scoring curves): these replace `thresholds` for FCP, Speed Index and TBT on any device measured
   * with that preset. LCP, CLS, INP and TTFB keep one target everywhere - Google's Core Web Vitals
   * use the same cut-offs on every device.
   */
  desktopThresholds: { fcp: [934, 1600], si: [1311, 2300], tbt: [150, 350] },
  categoryBands: [90, 50],

  /**
   * How far a number moves between two runs of unchanged code ([typical, large]). A change inside it
   * is reported as noise, not as a fix or a regression. These were measured on one site and machine:
   * run `sitesweep noise` to measure your own. Its file (output.noise) replaces these numbers; these
   * stay as the fallback for any metric it could not measure.
   *
   * Each device is judged by its own: `byDevice` holds a set per kind of device, measured with
   * `sitesweep noise --all` on BStore (10 pages x 3 runs, served on localhost, one-off unlucky loads
   * left out). A custom device uses the set of the kind it emulates. The flat numbers above `byDevice`
   * are the older single set; they only matter to a config that writes its own flat `noise`.
   */
  noise: {
    lcp: [259, 631],
    fcp: [142, 518],
    tbt: [65, 157],
    si: [252, 1019],
    clsLab: [0.078, 0.196],
    perf: [7, 14],
    a11y: [0, 0],
    bp: [0, 0],
    seo: [0, 0],
    // The journey three, added from `sitesweep noise` on the same site (10 pages x 3 runs, desktop,
    // served on localhost - so the TTFB floor knows nothing of a network; a remote site needs its own).
    inp: [8, 24],
    cls: [0.002, 0.02],
    ttfb: [2, 16],
    provenance: 'sitesweep defaults - measured on another site; re-measure for yours with `sitesweep noise`',
    // TTFB here is localhost: on desktop and tablet it was unstable (a few slow first bytes on 3-4 of 10
    // pages, all kept), and a site behind a network wobbles more still.
    byDevice: {
      mobile: { lcp: [90, 132], fcp: [8, 61], tbt: [41, 109], si: [10, 116], clsLab: [0, 0], perf: [1, 3], a11y: [0, 0], bp: [0, 0], seo: [0, 0], inp: [8, 32], cls: [0, 0.078], ttfb: [2, 39] },
      tablet: { lcp: [58, 242], fcp: [8, 29], tbt: [22, 30], si: [18, 229], clsLab: [0.097, 0.196], perf: [3, 10], a11y: [0, 0], bp: [0, 0], seo: [0, 0], inp: [16, 40], cls: [0.003, 0.013], ttfb: [57, 303] },
      desktop: { lcp: [36, 83], fcp: [15, 58], tbt: [0, 6], si: [54, 150], clsLab: [0, 0.017], perf: [0, 1], a11y: [0, 0], bp: [0, 0], seo: [0, 0], inp: [16, 32], cls: [0, 0.017], ttfb: [10, 285] },
    },
    /**
     * The smallest change the before/after comparison can count, whatever the floors say: a floor is
     * never below it. A short `sitesweep noise` can measure a floor of 0, and against 0 a CLS of 0.0004
     * would read as a regression. Set any of them in the config to change it - lower on a very fast,
     * steady site, higher on a jumpy one: `noise: { minChange: { lcp: 20 } }`. A11y, BP and SEO have
     * none, because those scores do not wobble; set one to ignore one-point moves there too.
     */
    minChange: { lcp: 50, fcp: 50, si: 50, tbt: 50, ttfb: 50, inp: 50, cls: 0.01, clsLab: 0.01, perf: 2 },
  },

  output: {
    results: 'sitesweep-results',
    baseline: 'sitesweep-baseline',
    aeoCheck: 'sitesweep-aeo-check',
    /** Written by `sitesweep noise`: this site's own noise floors, used instead of `noise` above. */
    noise: 'sitesweep-noise.json',
    schema: 'sitesweep/2',
    baselineSchema: 'sitesweep-baseline/1',
  },
}
