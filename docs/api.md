# Interfaces and API behavior

This repository exposes a command-line interface. It does not provide a standalone HTTP server or a documented Node.js library API.

## Command-line interface

The package manifest exposes the `sitesweep` executable through `bin/sitesweep.mjs`. In a project that declares sitesweep as a development dependency, run it with:

```sh
npx sitesweep --help
```

The executable dispatches `init`, `run`, `baseline`, `dashboard`, `noise`, and `aeo-check`. CLI arguments and exit codes are documented in [docs/cli.md](cli.md).

## Programmatic module interface

The package does not declare a `main` or `exports` entry point and does not publish type declarations. Its source modules are implementation details and should not be imported as public APIs.

Configuration uses an ES module with a default export:

```js
export default {
  site: { origin: 'https://example.com' },
}
```

The configuration loader does not publish an application-programming interface over HTTP or JavaScript modules.

## External APIs used by sitesweep

Some configurations name external services that sitesweep calls while preparing or measuring a site. These are target-site integrations, not endpoints implemented by sitesweep.

### Sitemap and page discovery

`pages.source: 'sitemap'` reads `pages.sitemap` from a local file or HTTP URL. When reading an HTTP sitemap index or sitemap, sitesweep restricts redirects and sitemap links to the same public or local site and validates resolved addresses against private-network rules.

### Startup API probe

`pages.probe` makes one HTTP request to `site.apiOrigin + probe.path`. The response must be valid JSON and contain `probe.totalField` at or above `probe.minTotal`.

Example:

```js
site: {
  apiOrigin: 'http://localhost:8000/api/v1',
},
pages: {
  probe: {
    path: '/products?per_page=1',
    totalField: 'meta.total',
    minTotal: 1,
  },
},
```

This request proves that configured content is available before a run starts. Set `pages.probe` to `null` when no startup check is needed.

### Target request and network behavior

Chrome measures the target pages and loads the resources those pages request. Sitesweep does not submit forms, sign in, or complete purchases. Browser behavior and network protections are described in [the README](../README.md#where-sitesweep-connects).

`sitesweep aeo-check` makes guarded HTTP GET requests to the configured site’s `robots.txt` and each
allowed configured page. Redirects stay on the same site, and requests are checked against the same
public/private address rules as sitemap reads. It parses the returned HTML without executing page
JavaScript and writes results locally.

## Generated data

The dashboard reads local run data. A normal run writes to `output.results`, while a baseline is copied to `output.baseline` and measured noise floors are written to `output.noise`. `sitesweep aeo-check` writes its independent JSON report to `output.aeoCheck/report.json`; it does not alter survey or baseline data.

No endpoint is provided for reading or mutating these files. Generate and inspect them only through the CLI or by reading the files with a separate application.
