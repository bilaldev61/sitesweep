/**
 * A second site: BRealState (a separate Laravel project, beside this one), measured by the tool that lives in this repo.
 *
 * This file exists to answer one question - is `survey.config.mjs` a real seam or a decorative one -
 * so it is written from BRealState's own source, and every value below says where it came from. Nothing
 * here was inferred from BStore.
 *
 * Run it with `sitesweep --config=brealstate.config.mjs`. A config is complete on its own - nothing is
 * merged in from another site's config. That is why every block is present even when it repeats
 * BStore's numbers: a merged profile that stayed silent about `noise` would print BStore's measured
 * spread under BRealState's name.
 *
 * BRealState is a Laravel 13 Blade site with Vue islands mounted over server-rendered markup, not a
 * React SPA. It has no JSON storefront API, no theme toggle, and no global request throttle.
 */

const brealstate = {
  /** Printed on the dashboard. */
  brand: {
    site: 'BRealState',
    title: 'BRealState survey - every page, every metric',
    label: 'BRealState survey',
    /**
     * The chat-bubble launcher (`resources/js/components/PropertyAssistant.vue`). BRealState has no
     * theme toggle, so INP here is the response to opening the assistant rather than to switching
     * colours. The dashboard prints this phrase everywhere INP is explained, so it has to name the
     * real interaction or the report lies.
     */
    click: 'assistant bubble',
  },

  /**
   * Every switch becomes `BRS_NAME` (helpers/settings.ts `envKey()`), so a BRealState run cannot
   * inherit BStore's worker count, limit or trace mode from the same shell.
   */
  envPrefix: 'BRS',

  site: {
    /**
     * THE seam under test. A named origin means "somebody else serves this": `config.ts` drops the
     * webServer block, `survey.mjs` skips the build, the port check and the sitemap generation, and
     * `global-setup.ts` prints "measuring site.origin ... as served".
     *
     * Served by BRealState's own `php artisan serve` on its own APP_URL, so the site's absolute
     * `route()` links, its redirects and the assistant endpoint all agree with the visited origin.
     * @type {string | null}
     */
    origin: 'http://localhost:8000',
    /** Inert once `origin` is set - read only for the target=dev/preview messages and the webServer block. */
    devOrigin: 'http://localhost:5173',
    previewOrigin: 'http://localhost:8000',
    /** There is no JSON API. Inert: `pages.probe` is null and `budgets.apiPathPrefix` is null. */
    apiOrigin: null,
    /**
     * Inert for the run (nothing is started), kept because `pages.sitemap`'s missing-file error prints
     * `serve.sitemap` as the fix. It therefore has to be the command that actually re-creates this
     * site's page list, which is a fetch, not a generator.
     */
    serve: {
      preview: 'cd ../brealstate; php artisan serve --host=localhost --port=8000',
      dev: 'cd ../brealstate; php artisan serve --host=localhost --port=8000',
      // `powershell`, not `pwsh`: Windows PowerShell 5.1 is what is installed here - `Get-Command pwsh`
      // returns nothing, so a profile that named the PS 7 verb would print a fix that cannot run.
      sitemap: 'powershell -NoProfile -ExecutionPolicy Bypass -File survey-brealstate/fetch-pages.ps1',
    },
    /** Printed when the startup probe fails. The probe is off, so this is the "how do I serve it" note. */
    startHint: 'cd ../brealstate; $env:DB_CONNECTION = \'sqlite\'; $env:DB_DATABASE = (Resolve-Path database/database.sqlite); php artisan serve --host=localhost --port=8000',
  },

  /**
   * BRealState generates its sitemap at runtime - `routes/web.php` -> `SitemapController@index` renders
   * `resources/views/sitemap.blade.php`. There is no static file to read, and the tool reads page lists
   * from disk because Playwright collects tests synchronously. So the file below is a captured copy of
   * the live route, refreshed by `serve.sitemap`.
   */
  pages: {
    source: 'sitemap',
    /** Relative to THIS frontend root - the second site's artifacts stay out of BStore's folders. */
    sitemap: 'survey-brealstate/sitemap.xml',
    /** Also a route (`SitemapController@robots`), captured beside the sitemap. Gives `Disallow: /admin`. */
    robots: 'survey-brealstate/robots.txt',
    /** Read only when source is 'urls'; kept as the hand-written fallback for a run with no server. */
    urls: [
      '/', '/about', '/buying', '/selling', '/rentals', '/property-management', '/testimonials',
      '/contact', '/privacy', '/blog', '/for-sale', '/for-rent', '/recently-sold',
    ],
    /**
     * The 7 public pages BRealState's own sitemap leaves out, so the census is 40 pages and not 33.
     *
     * `SitemapController@index` lists 12 static routes and every published property, but `/privacy` is
     * not among the 12 and no `/blog/{slug}` is emitted at all. Both are real public pages: `post.blade.php`
     * and `privacy.blade.php` extend `layouts/app`, and the assistant links to `route('privacy')`.
     *
     * The slugs are copied from `app/Support/Blog.php`, which is a static PHP array rather than a table
     * - there is no `blog_posts` in the database to enumerate.
     */
    extraUrls: [
      '/privacy',
      '/blog/dubai-2026-mortgage-rates-and-your-budget',
      '/blog/title-deed-noc-oqood-dubai-paperwork',
      '/blog/pricing-a-home-from-dld-transfers',
      '/blog/first-time-buyer-checklist-jvc-business-bay',
      '/blog/renting-dubai-ejari-what-to-expect',
      '/blog/selling-dubai-hills-first-two-weeks',
    ],
    /**
     * BRealState's own route shapes (routes/web.php). `/blog/{slug}` has to be tested before `/blog` or
     * the list page would win, since first match wins in helpers/sitemap.ts.
     *
     * `/properties/{property}` is keyed by slug, not id: `sitemap.blade.php` writes
     * `route('properties.show', $property->slug)`.
     *
     * @type {Array<{ type: string, pattern: string }>}
     */
    types: [
      { type: 'home', pattern: '^/$' },
      { type: 'property', pattern: '^/properties/[^/]+$' },
      { type: 'post', pattern: '^/blog/[^/]+$' },
      { type: 'listing', pattern: '^/(for-sale|for-rent|recently-sold)$' },
      { type: 'blog', pattern: '^/blog$' },
    ],
    fallbackType: 'page',
    /**
     * Off. BRealState has no catalog endpoint to ask "do you have content?" - the honest equivalent is
     * the published-property count, which lives in the database behind a Blade render, not in JSON.
     * global-setup.ts steps aside cleanly on null and prints `api=none (pages.probe is off)`.
     * @type {{ path: string, totalField: string, minTotal: number } | null}
     */
    probe: null,
  },

  /**
   * The journey. `gridTypes` is empty because no page type carries a client-fetched catalog grid:
   * every property card is Blade-rendered into the HTML, so waiting for `article` elements would poll
   * for markup that arrived in the first response.
   *
   * `shellSelector: 'header'` is the weakest honest landmark - `<header class="sticky top-0 ...">` is
   * server-rendered by `partials/header.blade.php` on every page using `layouts/app.blade.php`, which is
   * every public page. The richer candidates are unusable: the desktop `<nav aria-label="Main">` is
   * `hidden xl:block`, so it is absent at 390 and 820 px.
   */
  journey: {
    ready: {
      gridTypes: [],
      /** @type {string | null} */
      gridSelector: null,
      /** @type {string | null} */
      shellSelector: 'header',
      idleTimeoutMs: 20_000,
    },
    scrollSteps: 4,
    /** A listing page paints a long gallery; shifts arrive after the action that caused them. */
    settleMs: 500,
    topSettleMs: 300,
    thumb: { height: 320, quality: 45 },
    /**
     * THE click, and the one choice here that needed reading the component rather than the route list.
     *
     * `PropertyAssistant.vue` lines 124-139: a `type="button"` launcher, `fixed right-4 bottom-...`,
     * labelled `Ask our assistant` (or `Ask about this home` on a property page, where the Blade passes
     * a `property` prop). It is the only control that satisfies all four constraints:
     *
     *   1. on every public page - `layouts/app.blade.php:49` includes `partials/assistant` and there is
     *      one layout for the whole site;
     *   2. visible at all three viewports - its classes carry no `hidden`/`xl:hidden`; the `max-sm:hidden`
     *      is bound to `open`, so it applies only after the click;
     *   3. it navigates nowhere and writes nothing the page shows - `toggle()` flips a ref, then
     *      `AssistantController::show` reads a conversation by session token. The row-creating
     *      `ChatConversation::create()` lives in `start()`, which is the POST path;
     *   4. `GET /assistant` carries no `throttle:` middleware, so the run cannot provoke a 429 page.
     *
     * Rejected alternatives, all from the same grep of resources/views:
     *   - `<details>/<summary>` FAQ accordions (buying/selling/rentals/management) are the only
     *     JS-free non-navigating control, but exist on 4 of ~40 pages - the spec asserts the click is
     *     visible on every page, so 36 would fail outright;
     *   - `partials/floating-actions.blade.php` is on every page but every control is an `<a>` to
     *     wa.me / tel: / /selling#appraisal - a click navigates;
     *   - the mobile menu is `<a aria-label="Menu">` in Blade and the Vue button sits in
     *     `<div class="xl:hidden">` - navigates, and absent at desktop.
     *
     * Where this click is worse than BStore's theme toggle, and the dashboard should be read knowing it:
     * the first open calls `restore()`, so this INP includes a network round-trip. It is a floor for
     * "chat opens", not for "shell repaints".
     */
    click: { role: 'button', namePattern: '(ask our assistant|ask about this home)', flags: 'i' },
  },

  /**
   * `globalName` is free-form: `fixture.ts` installs the collector with `context.addInitScript`, so the
   * page never needs to ship anything. Verified against BStore too - `window.__bstoreVitals` appears
   * nowhere under `frontend/src`, so the name was never the storefront's, whatever the comment in
   * survey.config.mjs claims. Renamed here to prove it, and to keep a BRealState snapshot from being
   * mistaken for a BStore one if both are ever open in one profile.
   */
  collector: { globalName: '__brsVitals', eventFloorMs: 16, legacyEventFloorMs: 40 },

  /**
   * BRealState has no global throttle. `bootstrap/app.php` registers no rate limiter, and route-level
   * `throttle:` middleware exists on exactly two routes a survey never touches:
   * `POST /enquiries` (10/min) and `POST /assistant`. `GET /assistant`, which the click does fire, is
   * unthrottled.
   *
   * So pacing switches off (`rateLimitPerMinute: 0` -> `apiBudget()` returns Infinity ->
   * `waitForApiHeadroom()` returns immediately), no response is classified as an API call
   * (`apiPathPrefix: null`), and no page text is searched for a throttle notice (`throttleText: null`).
   */
  budgets: {
    rateLimitPerMinute: 0,
    headroomFactor: 0.75,
    minPerWorker: 5,
    windowMs: 60_000,
    typicalSpend: 0,
    /** @type {string | null} */
    apiPathPrefix: null,
    /** @type {string | null} */
    throttleText: null,
    // Still 1, and for the same physical reason as BStore: `php artisan serve` is the single-threaded
    // built-in server, so a second browser would only measure queueing.
    workers: 1,
  },

  /**
   * The same three viewports as BStore - the brief asked for it, and BRealState's Tailwind breakpoints
   * (`sm` 640, `xl` 1280) put 390 in phone chrome, 820 in tablet/desktop layout and 1920 in desktop.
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
      isMobile: false,
      hasTouch: true,
      formFactor: 'mobile',
    },
  ],
  /** Tailwind's `sm`, the same utility BRealState's own header uses (`hidden ... xl:block` aside). */
  phoneChromeBelow: 640,

  /** A trace is kept where the journey was bad enough to be worth opening in DevTools. */
  trace: { inpMs: 200, cls: 0.1 },

  /** Lighthouse's own vocabulary - these are facts about Lighthouse, not about either site. */
  lab: {
    auditCategories: ['performance', 'accessibility', 'best-practices', 'seo'],
    checkCategories: ['accessibility', 'best-practices', 'seo'],
    unjudgedModes: ['manual', 'notApplicable', 'error', 'informative'],
    failBelow: 0.9,
  },

  /** Google's published cut-offs: [good ceiling, poor ceiling]. Not site-specific. */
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
   * NOT MEASURED. Every value is null on purpose.
   *
   * BStore's floors came from three census runs of unchanged BStore code on this machine. Reusing them
   * here would make this dashboard claim a precision nobody has, and would silently file a real
   * BRealState regression under "within noise". `deltaOf()` maps a missing band to level `unknown`, so
   * the comparison section labels every delta instead of colouring it.
   *
   * To fill this in: run the survey three times against unchanged code, join the rows per page per
   * device, and put the p75/p95 of |runA - runB| here. See the run-time note in the plan.
   */
  noise: {
    lcp: null,
    fcp: null,
    tbt: null,
    si: null,
    clsLab: null,
    perf: null,
    a11y: null,
    bp: null,
    seo: null,
    inp: null,
    cls: null,
    ttfb: null,
    provenance: 'not measured - no repeated run of unchanged BRealState code exists yet',
  },

  /**
   * A separate tree so a BRealState run cannot wipe BStore's census: `survey.mjs` does
   * `rmSync(output.results)` before every run, and BStore's 147-row baseline lives in
   * `survey-baseline/`. Everything generated for this site sits under `survey-brealstate/`, and
   * `frontend/.gitignore` lists those generated paths by name - which is itself one of the findings:
   * the output paths are configurable, the ignore file is not, so a third site means a third hand edit
   * in a file the profile cannot reach. Ignoring the whole folder instead was tried and is wrong, because
   * this profile names three runnable scripts that live inside it.
   */
  output: {
    results: 'survey-brealstate/results',
    baseline: 'survey-brealstate/baseline',
    aeoCheck: 'survey-brealstate/aeo-check',
    schema: 'brealstate-survey/1',
    baselineSchema: 'brealstate-survey-baseline/1',
  },
}

export default brealstate
