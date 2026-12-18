/**
 * The one file that says WHICH SITE this survey measures.
 *
 * Everything a run needs to know about the target lives here: the origin, where the page list comes
 * from, the single interaction INP is measured from, the devices, the server-side rate limit the suite
 * paces itself against, the run-to-run noise floors and the words printed on the dashboard. Nothing in
 * `tests/browser/` or `scripts/` should name a port, a product path, a selector, a viewport, a request
 * budget or the word "BStore" a second time - if it does, that is a hole in this file, not a detail.
 *
 * It is `.mjs` and not `.json` because a noise floor nobody can justify is a noise floor nobody will
 * trust, and the justification is a comment. It is one file and not a folder because the seam is the
 * deliverable: one file to read, one file to edit, and the whole of a site switch fits in a diff.
 *
 * ## Pointing it at another site
 *
 * Change values here. That is the entire procedure - no other file knows the site. The fields that
 * decide the outcome:
 *
 *     site.origin          a full URL to visit. Set it and the tool stops building or serving
 *                          anything, which is what a staging host or a local WordPress is.
 *     pages.source         'sitemap' = read a generated file; 'urls' = the list written here.
 *     pages.probe, catalog the JSON API that inventories content. `null` / absent = no API, and the
 *                          startup probe and the sitemap generator are both skipped.
 *     journey.click        the one interaction every page gets, as a role plus a name pattern.
 *     budgets              the rate limit to pace against. `rateLimitPerMinute: 0` switches pacing
 *                          off, for a host that does not throttle.
 *     devices              the viewports, and which Lighthouse preset each one stands for.
 *     noise                THIS site's spread between runs on THIS machine. Copying BStore's numbers
 *                          onto a new site makes its dashboard claim a precision it does not have -
 *                          run the survey three times, join the rows, and put the p75/p95 here.
 *
 * A WordPress site served on http://localhost:8099 with a dark-mode button and no throttling becomes:
 *
 *     site:    { origin: 'http://localhost:8099' }
 *     pages:   { source: 'urls', urls: ['/', '/shop/', '/about/', '/contact/'], probe: null }
 *     journey: { click: { role: 'button', namePattern: '(dark|light) mode', flags: 'i' },
 *                ready: { gridTypes: [], gridSelector: null, shellSelector: null } }
 *     budgets: { rateLimitPerMinute: 0, apiPathPrefix: null }
 *     devices: leave as-is unless the theme's breakpoints differ
 *
 * What that does not buy you: the collector is injected by the test (addInitScript), so journey
 * metrics work on any page; the lab metrics are Lighthouse's own. What stays BStore-shaped until it is
 * re-measured is every judgement number - the noise floors, the 16 ms event floor's meaning, the trace
 * keep-rule - and anything that needs a signed-in page, which this tool does not do at all.
 */

const config = {
  /** Printed on the dashboard. The site's name is written nowhere else. */
  brand: {
    site: 'BStore',
    title: 'BStore survey - every page, every metric',
    label: 'BStore survey',
    /**
     * What the one measured click is called in the report. It is a fixture of the storefront, not a
     * shopper's action, and every place INP is explained says so - so the word lives here once.
     */
    click: 'theme toggle',
  },

  /**
   * Every switch the suite reads is named `${envPrefix}_NAME`, resolved by `envKey()` in
   * helpers/settings.ts. A prefix per site means two suites on one machine (this repo's survey and a
   * second site's) cannot override each other's worker count or safety flags by accident.
   */
  envPrefix: 'BSTORE',

  site: {
    /**
     * Set to measure something that is already being served. Null = the target's own origin, i.e. the
     * Vite dev server or a freshly built preview, which is what a code change should be measured on.
     * @type {string | null}
     */
    origin: null,
    devOrigin: 'http://localhost:5173',
    previewOrigin: 'http://localhost:4173',
    /** The JSON API the storefront talks to. Only used by the page inventory and the startup probe. */
    apiOrigin: 'http://localhost:8000/api/v1',
    /** Commands that produce the origin under test. Ignored when `origin` is set. */
    serve: {
      preview: 'npm run build && npm run preview',
      dev: 'npm run dev',
      /** A page list built from the live catalog. Ignored when `pages.source` is not 'sitemap'. */
      sitemap: 'npm run sitemap',
    },
    /** Shown when a run cannot reach the API, because that is the usual reason on this project. */
    startHint: 'cd backend; .\\serve.ps1',
  },

  /** How the survey knows which pages exist. */
  pages: {
    /** 'sitemap' = parse `sitemap`; 'urls' = use `urls` verbatim. */
    source: 'sitemap',
    /** Relative to the frontend root, so it can point at a WordPress sitemap copied down instead. */
    sitemap: 'public/sitemap.xml',
    /** Login-only paths are re-applied from here even though the generator already omits them. */
    robots: 'public/robots.txt',
    /** Only read when source is 'urls'. */
    urls: ['/', '/products', '/about-us', '/contacts'],
    /**
     * Paths measured IN ADDITION to whatever `source` produces.
     *
     * A sitemap is an SEO inventory, and an SEO inventory deliberately omits the pages nobody asked a
     * crawler for - a privacy notice, an archive. A performance census wants those too, so the source
     * cannot be either/or. These go through the same query-string, robots.txt and duplicate filtering as
     * the source list, so a path the sitemap already carries is dropped rather than measured twice, and
     * a typo shows up in the `[survey]` line as an extra that did not land.
     *
     * BStore needs none, because `scripts/build-sitemap.mjs` writes the file from the same config that
     * reads it. A site whose sitemap is written by somebody else is where this earns its keep.
     *
     * @type {string[]}
     */
    extraUrls: [],
    /**
     * How a pathname is grouped in the report. First match wins; anything unmatched is `fallbackType`.
     * These drive the wait strategy too (see `journey.ready.gridTypes`), so a site whose product URLs
     * are `/shop/<slug>/` says so here rather than in a spec file.
     *
     * @type {Array<{ type: string, pattern: string }>}
     */
    types: [
      { type: 'home', pattern: '^/$' },
      { type: 'catalog', pattern: '^/products$' },
      { type: 'product', pattern: '^/products/[^/]+$' },
    ],
    fallbackType: 'static',
    /**
     * The startup probe: one request that proves the site has content before forty minutes of
     * measuring. `null` turns it off, which is what a site without a JSON catalog needs.
     * `totalField` is the dotted path to the content count in that response.
     * @type {{ path: string, totalField: string, minTotal: number } | null}
     */
    probe: { path: '/products?per_page=1', totalField: 'meta.total', minTotal: 1 },
  },

  /**
   * The catalog, for `scripts/build-sitemap.mjs` only. A site with a sitemap of its own ignores this
   * whole block.
   */
  catalog: {
    endpoint: '/products',
    perPage: 100,
    /** Where the rows and the page count live in that response, as dotted paths. */
    rowsField: 'data',
    lastPageField: 'meta.last_page',
    slugField: 'slug',
    /** A falsy value here excludes the row; the field name is the API's, not the tool's. */
    activeField: 'is_active',
    updatedField: 'updated_at',
    /** `<loc>` for a product is pathPrefix + slug. */
    pathPrefix: '/products/',
    /** Pages that exist regardless of the catalog. */
    staticPages: [
      { path: '/', priority: '1.0', changefreq: 'weekly' },
      { path: '/products', priority: '0.9', changefreq: 'daily' },
      { path: '/about-us', priority: '0.5', changefreq: 'monthly' },
      { path: '/contacts', priority: '0.6', changefreq: 'yearly' },
    ],
    /** One file per sitemap; past this the generator has to write an index instead. */
    urlLimit: 45_000,
    env: { site: 'VITE_SITE_URL', api: 'VITE_API_BASE_URL' },
  },

  /** The journey: what happens on a page between navigating to it and reading its numbers. */
  journey: {
    /**
     * How a page is declared ready to measure.
     *
     * `gridTypes` are the page types that carry the catalog grid, where waiting for cards is the only
     * proof the app booted. Every other page gets `shellSelector` when it is set, then a network-idle
     * wait - and a site whose shell has no stable landmark sets it to null and relies on idle.
     */
    ready: {
      gridTypes: ['home', 'catalog'],
      /** @type {string | null} */
      gridSelector: '#products',
      /** A CSS selector for "the chrome is painted", or null. @type {string | null} */
      shellSelector: '[role="search"] input[aria-label="Search products"]',
      idleTimeoutMs: 20_000,
    },
    scrollSteps: 4,
    /** Layout-shift and event entries arrive after the action that caused them. */
    settleMs: 500,
    topSettleMs: 300,
    thumb: { height: 320, quality: 45 },
    /** The one interaction INP is measured from, as a Playwright role + accessible-name pattern. */
    click: { role: 'button', namePattern: 'Switch to (dark|light) mode', flags: 'i' },
  },

  /**
   * The injected collector.
   *
   * `globalName` is the window property the collector writes its numbers to, and it is arbitrary: the
   * collector is installed by `context.addInitScript` (tests/browser/fixture.ts), so no page has to
   * ship anything that knows the name. Verified both ways - the string `__bstoreVitals` appears nowhere
   * under `frontend/src`, so this project's name here is a label, not a dependency.
   * `eventFloorMs` is Event Timing's `durationThreshold`; Chromium clamps it to 16 and quantises
   * durations to 8 ms, so 16 is the smallest interaction that can be reported at all.
   * `legacyEventFloorMs` is what rows written before the field existed were collected at, so an old
   * baseline says the floor it actually met rather than today's.
   */
  collector: { globalName: '__bstoreVitals', eventFloorMs: 16, legacyEventFloorMs: 40 },

  /**
   * Pacing against the server's own request limit.
   *
   * The backend throttles `/api/v1` at 60 requests/minute per IP and every context in a run shares
   * one IP, so the suite waits rather than earning 429s. `headroomFactor` holds a quarter back for the
   * requests a navigation makes before any assertion runs. `rateLimitPerMinute: 0` means "this host
   * does not throttle" and switches the waiting off.
   */
  budgets: {
    rateLimitPerMinute: 60,
    headroomFactor: 0.75,
    minPerWorker: 5,
    windowMs: 60_000,
    /** What one page visit is expected to cost, until a more expensive one is observed. */
    typicalSpend: 14,
    /** Path prefix that identifies an API response when counting a page's requests. Null = count none. @type {string | null} */
    apiPathPrefix: '/api/',
    /** The words a throttled response renders as, matched in the page. Null = never matched. @type {string | null} */
    throttleText: 'too many attempts',
    /** One browser at a time: `php artisan serve` is the single-threaded built-in server. */
    workers: 1,
  },

  /**
   * The viewports a page is measured at. `formFactor` is Lighthouse's preset, which has only two
   * values: tablet goes to 'mobile' on purpose, because the machine it stands for is mobile-class even
   * though an 820 px viewport renders the desktop layout.
   *
   * `base` names the Playwright device descriptor the user agent is taken from; the geometry under it
   * is what the site's own breakpoints say and deliberately overrides the descriptor.
   *
   * @type {Array<{
   *   name: string, label: string, base: string,
   *   viewport: { width: number, height: number },
   *   deviceScaleFactor: number, isMobile: boolean, hasTouch: boolean,
   *   formFactor: 'mobile' | 'desktop'
   * }>}
   */
  devices: [
    {
      name: 'desktop',
      label: 'Desktop 1920x1080',
      base: 'Desktop Chrome',
      viewport: { width: 1920, height: 1080 },
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      formFactor: 'desktop',
    },
    {
      name: 'mobile',
      label: 'Mobile 390x844',
      base: 'Pixel 7',
      viewport: { width: 390, height: 844 },
      // 3x is the scale factor of the 390x844 class of phone (Pixel 7 ships at 2.625).
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      formFactor: 'mobile',
    },
    {
      name: 'tablet',
      label: 'Tablet 820x1180',
      base: 'Desktop Chrome',
      viewport: { width: 820, height: 1180 },
      deviceScaleFactor: 2,
      // isMobile stays false: with a wide viewport the mobile viewport-meta shrink would fight the
      // layout the CSS actually produces on a tablet.
      isMobile: false,
      hasTouch: true,
      formFactor: 'mobile',
    },
  ],
  /** Below this CSS px the site swaps to its phone chrome. Tailwind's `sm` here. */
  phoneChromeBelow: 640,

  /** A trace is kept where the journey was bad enough to be worth opening in DevTools. */
  trace: { inpMs: 200, cls: 0.1 },

  /** What Lighthouse is asked to score, and which of its audits can actually fail. */
  lab: {
    auditCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
    /** Performance is reported through `findings`; these three produce the failed-check list. */
    checkCategories: ['accessibility', 'best-practices', 'seo'],
    /** Scored audits that are not a verdict: nothing was checked, or it is a human's job. */
    unjudgedModes: ['manual', 'notApplicable', 'error', 'informative'],
    /** An audit below this score counts as failed. Lighthouse's own green line. */
    failBelow: 0.9,
  },

  /**
   * Google's published cut-offs: [good ceiling, poor ceiling]. Not opinions - but per metric.
   * @type {Record<string, [number, number]>}
   */
  thresholds: {
    lcp: [2500, 4000],
    fcp: [1800, 3000],
    tbt: [200, 600],
    si: [3400, 5800],
    inp: [200, 500],
    ttfb: [800, 1800],
    cls: [0.1, 0.25],
  },
  /** Lighthouse's own score bands: [good, needs-improvement]. @type {[number, number]} */
  categoryBands: [90, 50],

  /**
   * How far the same page moves between two runs of the same code, as [p75, p95].
   *
   * Measured, not assumed: three census runs of this storefront on this machine were joined per page
   * and per device and the spread of |runA - runB| was sorted.
   *
   *   lab LCP   median 153 ms  p75 259  p95 631  max 1644
   *   lab FCP   median  49 ms  p75 142  p95 518  max 2639
   *   lab TBT   median  35 ms  p75  65  p95 157  max  228
   *   lab SI    median  89 ms  p75 252  p95 1019 max 29082
   *   lab CLS   median .017    p75 .078 p95 .196 max .206
   *   perf      median   3 pts p75   7  p95  14  max   22
   *   a11y / bp / seo  0 on all 147 rows across all three runs.
   *
   * The last line is why the failed-check lists need no floor: a check that disappeared is a fact.
   * `null` means the noise is real but unmeasured - a delta there is labelled, never coloured.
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
    inp: null,
    cls: null,
    ttfb: null,
    provenance: 'three runs of unchanged code on this machine',
  },

  /** Where a run lives, and what the artifacts call themselves. */
  output: {
    results: 'survey-results',
    baseline: 'survey-baseline',
    aeoCheck: 'survey-aeo-check',
    schema: 'bstore-survey/2',
    baselineSchema: 'bstore-survey-baseline/1',
  },
}

export default config
