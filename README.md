# sitesweep

Test every page of your site, on every device, before you deploy - and see the result in one dashboard.

For each page and each device (desktop, mobile, tablet by default) sitesweep:

1. opens the page in your installed Chrome, scrolls it, and makes one real click, recording Core Web
   Vitals (LCP, INP, CLS, FCP, TTFB) from that journey, with what moved and what blocked;
2. runs Lighthouse on it (simulated slow 4G and a 4x slower CPU) for the lab scores and failed checks;
3. writes everything into a single offline `dashboard.html`, and compares it with a pinned "before" run
   so you can see what your fixes changed.

It uses the Chrome you already have (through `puppeteer-core` and `chrome-launcher`), so there is no
browser download. Nothing is uploaded anywhere.

## Requirements

- Node.js 22.18 or newer
- Google Chrome installed (or set `<PREFIX>_CHROME_PATH` to a Chrome or Chromium binary)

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
sitesweep --config=other.mjs   # use another config file
```

sitesweep either measures a site that is already running (`site.origin`), or runs a command that
builds and serves it (`site.serve.preview`), measures that, and stops it afterwards.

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

Early: used on two sites so far.
