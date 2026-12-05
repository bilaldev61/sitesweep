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

## Usage

Put a `sitesweep.config.mjs` in your project (see [`examples/`](examples/)), then:

```sh
sitesweep                      # measure on the first device in the config
sitesweep --all                # every device
sitesweep --tablet --limit=3   # one device, first three pages - a quick check
sitesweep --dry-run            # print the plan, measure nothing
sitesweep baseline             # pin the current results as the "before" run
sitesweep dashboard            # re-render the dashboard from the data on disk
sitesweep --config=other.mjs   # use another config file
```

By default sitesweep builds your site and serves it locally (`site.serve.preview`), measures that,
and stops the server afterwards. Set `site.origin` to a URL to measure a site that is already running,
such as a staging server.

## Config

One file describes the site: where the page list comes from (a sitemap or a list of URLs), the one
interaction to click on every page, the devices, any API rate limit to stay under, and the
run-to-run noise floors used by the comparison. Every field is commented in
[`examples/bstore.config.mjs`](examples/bstore.config.mjs) (a React storefront with a JSON API);
[`examples/brealstate.config.mjs`](examples/brealstate.config.mjs) is a Laravel site with no API.

## Status

Early. Used on two sites so far. Not yet published to npm.
