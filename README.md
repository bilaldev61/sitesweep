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

![The Issues view: each problem listed once, with how many pages it affects](https://raw.githubusercontent.com/bilaldev61/sitesweep/main/docs/dashboard-issues.png)

## What it checks on every page

- **Core Web Vitals (CWV)**: LCP, INP and CLS, plus FCP and TTFB, measured while it scrolls the page and
  clicks a button you choose, as a visitor would - including *what* moved the layout and *what* slowed the click
- **Lighthouse** scores and failed checks for performance, accessibility, SEO and best practices,
  under a simulated slow phone on a 4G connection
- **Browser errors** - console errors, images and scripts that failed to load, uncaught exceptions
- **Before / after** - pin a run, make your fixes, run again, and see exactly what improved or got
  worse, with the normal run-to-run noise filtered out

![The Overview: Core Web Vitals and Lighthouse scores across every page](https://raw.githubusercontent.com/bilaldev61/sitesweep/main/docs/dashboard-overview.png)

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

## Usage

```sh
sitesweep init                 # write a starter config by answering four questions
sitesweep                      # measure on the first device in the config (mobile by default)
sitesweep --all                # every device
sitesweep --tablet --limit=3   # one device, first three pages - a quick check
sitesweep --dry-run            # print the plan, measure nothing
sitesweep baseline             # pin the current results as the "before" run
sitesweep dashboard            # re-render the dashboard from the data on disk
sitesweep noise                # measure this site's run-to-run noise (see below)
sitesweep --config=other.mjs   # use another config file
```

### Noise: is a change real?

Run the same code twice and the numbers still move a little - LCP 1.8 s, then 2.0 s. The
before/after comparison needs to know how much movement is normal, or every wobble looks like a
regression. sitesweep ships default noise floors measured on another site; `sitesweep noise`
measures your own:

```sh
sitesweep noise                # 10 pages (spread across page types) x 3 runs
sitesweep noise --pages=5      # fewer pages, faster
sitesweep noise --runs=5       # more runs, steadier numbers
sitesweep noise --all-pages    # every page (slow)
```

It writes `sitesweep-noise.json`, and every comparison after that uses it. A metric it could not
measure (INP needs a click) keeps the default. Run it on unchanged code, on the machine you measure on.

One unlucky load can distort the result - a page at 745 ms twice and 2111 ms once. With three or more
runs, a value far from the other runs of the same page (which agree with each other) is left out, and
named in the output and the file. If a metric has such results on more than a fifth of its pages, they
are all kept: that metric is genuinely unstable on your site.

sitesweep either measures a site that is already running (`site.origin`), or runs a command that
builds and serves it (`site.serve.preview`), measures that, and stops it afterwards.

`site.origin` can be a live site. sitesweep only reads pages - it loads each one, scrolls, and clicks
the one button you name; it never submits forms, signs in or buys anything - and it prints how many
page loads a run will make. Ask before you sweep a site that is not yours.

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
publish). The other fields - devices, an API rate limit to stay under, the run-to-run noise floors the
comparison uses, and more - are commented in
[`examples/bstore.config.mjs`](examples/bstore.config.mjs) (a React storefront with a JSON API);
[`examples/brealstate.config.mjs`](examples/brealstate.config.mjs) is a Laravel site with no API.

## Status

Early: used on three sites so far.
