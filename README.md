# sitesweep

**Check Core Web Vitals (CWV), accessibility, SEO and errors on every page of your site, in one dashboard - on localhost, dev/staging or live.**

PageSpeed Insights and Lighthouse check one URL at a time, and real-user tools (CrUX, RUM) only
report the visits that happen - before launch, that is just you. sitesweep visits every page in
your sitemap (or a list you give it) on phone, tablet and desktop, in one command:

```sh
npx sitesweep --all
```

The dashboard shows which pages have problems, what is wrong on each one, and which
problems repeat across many pages - so one fix can solve dozens of pages at once.

![The Issues view: each problem listed once, with how many pages it affects](https://raw.githubusercontent.com/bilalraza61/sitesweep/main/docs/dashboard-issues.png)

## What it checks on every page

- **Core Web Vitals (CWV)**: LCP, INP and CLS, plus FCP and TTFB, measured while it scrolls the page and
  clicks a button you choose, as a visitor would - including *what* moved the layout and *what* slowed the click
- **Lighthouse** scores and failed checks for performance, accessibility, SEO and best practices,
  under a simulated slow phone on a 4G connection for phone and tablet, and Lighthouse's own desktop
  settings for desktop
- **Browser errors** - console errors, images and scripts that failed to load, uncaught exceptions
- **Before / after** - pin a run, make your fixes, run again, and see exactly what improved or got
  worse, with the normal run-to-run noise filtered out

![The Overview: Core Web Vitals and Lighthouse scores across every page](https://raw.githubusercontent.com/bilalraza61/sitesweep/main/docs/dashboard-overview.png)

Runs on your own machine with the Chrome you already have. No browser download, no account, and
nothing is uploaded anywhere.

These are lab measurements: they find problems before launch. Once the site is live, keep a
real-user tool (CrUX, RUM) too - sitesweep does not replace it.

## Requirements

- Node.js 22.18 or newer
- Google Chrome installed (or set `SITESWEEP_CHROME_PATH` to a Chrome or Chromium binary)

## Quick start

```sh
npm install --save-dev sitesweep
npx sitesweep init             # four questions -> sitesweep.config.mjs
npx sitesweep --limit=3        # a first run on three pages
```

Then open `sitesweep-results/dashboard.html`.

Measure the built site (for Vite: `npm run build && npm run preview`, then `http://localhost:4173`),
not the dev server: dev mode serves unbundled code and is much slower than what visitors get.

## Usage

```sh
sitesweep init                 # write a starter config by answering four questions
sitesweep                      # measure on the first device in the config (mobile by default)
sitesweep --all                # every device
sitesweep --tablet --limit=3   # one device, first three pages - a quick check
sitesweep --dry-run            # print the plan, measure nothing
sitesweep baseline             # pin the current results as the "before" run (without it, the
                               # first run is kept as the "before" automatically)
sitesweep dashboard            # re-render the dashboard from the data on disk
sitesweep noise                # measure this site's run-to-run noise (see below)
sitesweep aeo-check            # check configured pages for crawler and structured-data signals
sitesweep --config=other.mjs   # use another config file
```

`sitesweep aeo-check` is an opt-in, read-only scan of the configured page list. It checks initial HTML
metadata, page text, robots directives, and JSON-LD without running page JavaScript. Findings are advisory signals,
not a score or prediction of AI search rankings or citations. It writes `report.json` to
`output.aeoCheck` and leaves normal survey runs and their exit behavior unchanged. The configured site
must already be running.

sitesweep either measures a site that is already running (`site.origin`), or runs a command that
builds and serves it (`site.serve.preview`), measures that, and stops it afterwards.

`site.origin` can be a live site. sitesweep only reads pages - it loads each one, scrolls, and clicks
the one button you name; it never submits forms, signs in or buys anything - and it prints how many
page loads a run will make. Ask before you sweep a site that is not yours.

**Exit code:** 0 when every page was measured, 1 when a page could not be (it timed out, or
Lighthouse could not audit it). Problems found *on* pages - script errors, low scores, failed checks -
are findings in the dashboard and never fail the run.

### Noise: is a change real?

Run the same code twice and the numbers still move a little - LCP 1.8 s, then 2.0 s. The
before/after comparison needs to know how much movement is normal, or every wobble looks like a
regression. sitesweep ships default noise floors measured on another site; `sitesweep noise`
measures your own:

```sh
sitesweep noise                            # first device in the config, 10 pages x 3 runs
sitesweep noise --all                      # every device, each with its own floors
sitesweep noise --all --pages=5            # every device, 5 pages
sitesweep noise --all --pages=5 --runs=5   # every device, 5 pages, 5 runs
sitesweep noise --mobile --pages=3         # only mobile, 3 pages
sitesweep noise --all-pages                # every page (slow)
```

- `--pages=N` - how many pages (default 10), picked across page types (home, listing, product...);
  every device uses the same pages.
- `--runs=N` - how many times each page is checked on each device (default 3). More runs give steadier
  numbers; 3 or more are needed to spot an unlucky load.
- Device flags (`--mobile`, `--tablet`, `--desktop`, or any device name in your config) or `--all` -
  which devices. Without one, only the first device in the config is measured.

The cost multiplies: pages x runs x devices checks, and each check is two page loads (sitesweep's
visit and Lighthouse). `--all` on 10 pages with 3 runs is 90 checks, 180 page loads - about an hour on
a typical local site. Fewer pages or devices make it faster.

It writes `sitesweep-noise.json`, and every comparison after that uses it. A metric it could not
measure (INP needs a click) keeps the default. Run it on unchanged code, on the machine you measure on.

**Each device gets its own floors**, never one shared number - a simulated slow phone wobbles far more
than a desktop, so a shared number would raise false alarms on one and hide real regressions on the
other. Devices measured earlier are kept (measure mobile today, desktop tomorrow, and both stay), and a
device with no floors of its own uses the sitesweep default for that kind of device.

**Unlucky loads are left out, and listed.** One slow load can distort the result - a page at 745 ms
twice and 2111 ms once. With 3 or more runs, for each device, page and metric, a value far from the
other runs (which agree with each other) is left out. Each one is printed with its page, run, value and
the other runs' values (the first 10 per device; all of them are saved in `sitesweep-noise.json`):

```
lcp     /products/action-4k run 3: 2111 ms - other runs 744, 745
```

If a metric has such results on more than a fifth of a device's pages, nothing is left out for it:
that metric is genuinely unstable on that device, and the output says so.

**How the comparison reads a change.** Against the floors, every change is one of: **better** or
**worse** (past the p95 floor - a real change), **maybe** (between the p75 and p95 floors - run again
before believing it), or **within noise**. Some changes never count, whatever was measured: 50 ms or
less on any timing, 0.01 or less on CLS, 2 points or less on Perf. A short `sitesweep noise` can find a
metric that did not move at all, and without this minimum a CLS of 0.0004 would read as a regression.
A11y, BP and SEO have no minimum - those scores do not wobble, so a one-point move means a check changed.
To change a minimum, set it in the config - lower on a very fast, steady site, higher on a jumpy one:

```js
noise: { minChange: { lcp: 20, inp: 30 } }   // the others keep their defaults
```

A minimum only ever raises a floor: if `sitesweep noise` measured more movement than that, the measured
floor still decides.

**Band flips** counts pages whose result crossed one of Google's colour lines (good / needs
improvement / poor). That says how good a page is now; whether the change is real is the columns
before it. The Compare tab is the whole site in numbers - the Pages tab's **Change** column ("2 better",
"1 worse") says which pages moved, and a page's panel shows each number before and after. Failed
checks are compared only on pages both runs measured, so a run with more pages than the baseline
does not read as problems spreading.

The baseline is one run, so pin a typical one: if that run had a slow moment, every comparison
against it shows a change that is not there. Run twice and pin the second, with the same apps open and
the charger in as for the runs you will compare it with.

## Config

A config only needs what is particular to your site; everything else has a default. This one is
complete:

```js
export default {
  brand: { site: 'My Shop' },
  site: { origin: 'http://localhost:8080' }, // or: { serve: { preview: 'npm run build && npm run preview' } }
  pages: { source: 'sitemap', sitemap: 'http://localhost:8080/sitemap.xml' }, // or: { source: 'urls', urls: ['/', '/about'] }
  journey: { click: { role: 'button', namePattern: 'menu', flags: 'i' } }, // optional; without it INP is not measured
}
```

A sitemap can be a file or a URL, plain, gzipped, or a sitemap index (as WordPress and Shopify
publish). Only the path of each address is used, on `site.origin`: a sitemap that lists
`https://example.com/about` measures `/about` on your local site, so a sitemap made for production
works as it is. A sitemap index you fetch is only followed to sitemaps on its own site, redirects are
only followed on the same site, and a sitemap may be at most 50 MB (see [Where sitesweep
connects](#where-sitesweep-connects)). The other fields - devices, an API rate limit to stay under,
the run-to-run noise floors the comparison uses, and more - are commented in
[`examples/bstore.config.mjs`](examples/bstore.config.mjs) (a React storefront with a JSON API);
[`examples/brealstate.config.mjs`](examples/brealstate.config.mjs) is a Laravel site with no API.

### Where sitesweep connects

A site's name does not decide where a request goes - the IP address it resolves to does, and a
domain's owner can point it at your own computer or network. So sitesweep checks the real address:

- **A local site** (`localhost`, a LAN address like `192.168.1.50`, a name ending in `.test`,
  `.local` or `.localhost`) may reach local addresses - measuring your own build is the point.
- **A public site** may only have its sitemaps read from public addresses, checked on every
  connection and every redirect, so a name that changes its answer between two lookups (DNS
  rebinding) is caught too. A public name that points to a private address stops the run. If it is
  your own staging server behind a VPN, say so: `site: { origin: '...', privateNetwork: true }`.
- **169.254.x.x**, where cloud servers keep their secret settings, is never connected to.
- **Chrome** is pinned to the address that was checked, and a page that leaves a public site (a
  redirect to another site, or to a router's admin page) is not recorded: no screenshot, no report.

What is not checked: the images, scripts and frames a page loads are fetched by Chrome as in any
browser, under Chrome's own local-network protection. On a cloud server, only measure sites you trust.

### Devices

By default every page is measured on three devices: mobile (390x844), tablet (820x1180) and desktop
(1920x1080). List your own to measure the sizes you care about - your own phone, a laptop. Your list
replaces the default three, so copy in any of those you still want:

```js
devices: [
  { name: 'myphone', label: 'My phone 412x915', viewport: { width: 412, height: 915 },
    deviceScaleFactor: 2.6, isMobile: true, hasTouch: true, formFactor: 'mobile' },
  { name: 'laptop', label: 'Laptop 1366x768', viewport: { width: 1366, height: 768 },
    deviceScaleFactor: 1, isMobile: false, hasTouch: false, formFactor: 'desktop' },
],
```

- `name` becomes the flag: `sitesweep --laptop`, `sitesweep noise --myphone`.
- `viewport` is in CSS pixels - open whatismyviewport.com on the phone to read its size.
- `formFactor` picks Lighthouse's settings: `'mobile'` (simulated slow phone) or `'desktop'`. A
  `'desktop'` device also has FCP, Speed Index and TBT coloured on Lighthouse's stricter desktop
  targets (0.9 / 1.6 s, 1.3 / 2.3 s, 150 / 350 ms - `desktopThresholds` in the config). LCP, CLS, INP
  and TTFB use Google's Core Web Vitals targets on every device.
- This copies the screen size and touch, not the device's speed: the journey runs at your computer's
  speed, and Lighthouse simulates the speed its `formFactor` setting stands for.

## Status

Early: used on three sites so far, all on Windows. macOS and Linux should work, but are untested -
an issue on GitHub is welcome if they do not.

## Documentation

- [Command-line interface](docs/cli.md)
- [Configuration reference](docs/configuration.md)
- [Interfaces and API behavior](docs/api.md)
