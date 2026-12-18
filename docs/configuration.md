# Configuration reference

A configuration is an ES module that exports one object as its default export:

```js
export default {
  brand: { site: 'My site' },
  site: { origin: 'http://localhost:8080' },
  pages: { source: 'urls', urls: ['/', '/about'] },
  journey: {
    click: { role: 'button', namePattern: 'menu', flags: 'i' },
  },
}
```

Site-specific values are merged with the defaults in `src/defaults.mjs`. Objects merge field by field, while arrays and plain values replace their defaults.

The first discovered config is loaded by `config.mjs` in this order:

1. `SITESWEEP_CONFIG`
2. `sitesweep.config.mjs`
3. `survey.config.mjs`

Relative paths in the configuration are resolved against the directory containing the configuration file.

## `brand`

Labels used in generated reports.

| Field | Default | Description |
| --- | --- | --- |
| `site` | `My site` | Site name printed in the dashboard. |
| `title` | `sitesweep - every page, every metric` | Dashboard title. |
| `label` | `sitesweep` | Short dashboard label. |
| `click` | `measured click` | Name assigned to the configured measured interaction. |

## `envPrefix`

Default: `SITESWEEP`.

Environment variables read by the runner use this prefix. For example, `envPrefix: 'BSTORE'` makes worker and browser settings use `BSTORE_*` names.

## `site`

Defines how sitesweep reaches the target.

| Field | Default | Description |
| --- | --- | --- |
| `origin` | `null` | URL of an already-running site. |
| `devOrigin` | `null` | Origin used for development server metadata. |
| `previewOrigin` | `http://localhost:4173` | URL produced by a preview command. |
| `privateNetwork` | `false` | Allows an origin hostname that resolves to a private address. Use only for a trusted staging server. |
| `apiOrigin` | `null` | External JSON API origin used by `pages.probe`. |
| `serve.preview` | `null` | Command that builds and starts a preview server. |
| `serve.dev` | `null` | Development server command. |
| `serve.sitemap` | `null` | Command that regenerates a sitemap. |
| `startHint` | `start the site first` | Message printed when the target cannot start or be reached. |

Set either `site.origin` or `site.serve.preview`. A run can also use `pages.source: 'sitemap'` to discover pages before visiting them.

## `pages`

Controls page discovery and grouping.

| Field | Default | Description |
| --- | --- | --- |
| `source` | `urls` | `urls` uses `urls`; `sitemap` reads `sitemap`. |
| `sitemap` | `sitemap.xml` | Sitemap file or URL. Supports XML, gzip, and sitemap indexes. |
| `robots` | `null` | Optional robots.txt file used to filter paths. |
| `urls` | `/` | Page paths used when `source` is `urls`. |
| `extraUrls` | `[]` | Paths added to a sitemap or URL list. |
| `types` | one `home` pattern | Ordered page-type patterns. The first matching regular expression wins. |
| `fallbackType` | `page` | Page type used when no pattern matches. |
| `probe` | `null` | Optional API startup check. |

An external sitemap or page URL must remain on the target site. Sitemaps are limited to 50 MB, redirects are checked, and public-host names that resolve to private addresses are blocked unless `privateNetwork` is enabled.

A page probe has this shape:

```js
probe: {
  path: '/products?per_page=1',
  totalField: 'meta.total',
  minTotal: 1,
}
```

`path` is relative to `site.apiOrigin`. `totalField` is a dotted path to the content count in the JSON response.

## `journey`

Controls the page-ready wait and one interaction used to measure INP.

| Field | Default | Description |
| --- | --- | --- |
| `ready.gridTypes` | `[]` | Page types that show a grid. |
| `ready.gridSelector` | `null` | Element selector used to wait for a configured grid type. |
| `ready.shellSelector` | `null` | Element selector proving that the page shell rendered. |
| `ready.idleTimeoutMs` | `20000` | Maximum network-idle wait in milliseconds. |
| `scrollSteps` | `4` | Number of scroll steps used while collecting page metrics. |
| `settleMs` | `500` | Wait after interactions for layout and event entries. |
| `topSettleMs` | `300` | Wait after returning to the top of the page. |
| `thumb.height` | `320` | Thumbnail crop height. |
| `thumb.quality` | `45` | Thumbnail quality. |
| `click` | `null` | Role, accessible-name pattern, and regular-expression flags for the measured click. |

Example:

```js
journey: {
  click: { role: 'button', namePattern: 'Switch to (dark|light) mode', flags: 'i' },
}
```

Set `click` to `null` to omit the interaction and INP measurement.

## `collector`

Configures the in-browser metrics collector.

| Field | Default | Description |
| --- | --- | --- |
| `globalName` | `__sitesweepVitals` | Window property that receives collected values. |
| `eventFloorMs` | `16` | Event Timing duration threshold. |
| `legacyEventFloorMs` | `40` | Threshold used when reading older result sets. |

## `budgets`

Controls pacing against a target that applies rate limits.

| Field | Default | Description |
| --- | --- | --- |
| `rateLimitPerMinute` | `0` | Requests allowed per minute per measured origin; `0` disables pacing. |
| `headroomFactor` | `0.75` | Fraction of the configured rate retained as usable capacity. |
| `minPerWorker` | `5` | Minimum page budget assigned to a worker. |
| `windowMs` | `60000` | Rate-limit window in milliseconds. |
| `typicalSpend` | `14` | Estimated API requests per page visit. |
| `apiPathPrefix` | `null` | URL path prefix counted as an API request. |
| `throttleText` | `null` | Page text identifying a throttle response. |
| `workers` | `1` | Maximum concurrent browser contexts. |

## `devices`

Each entry replaces the default device if it is included in a custom array.

```js
devices: [
  {
    name: 'laptop',
    label: 'Laptop 1366x768',
    base: 'Desktop Chrome',
    viewport: { width: 1366, height: 768 },
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    formFactor: 'desktop',
  },
]
```

`name` becomes a command-line device flag, and `formFactor` must be `mobile` or `desktop`.

## `lab`, `thresholds`, and `desktopThresholds`

`lab.auditCategories` lists Lighthouse categories to collect. `lab.checkCategories` lists categories that produce failed-check findings. `lab.failBelow` is the score below which an audit fails.

`thresholds` maps metrics to `[good, poor]` cutoffs. `desktopThresholds` overrides selected FCP, Speed Index, and Total Blocking Time cutoffs for desktop Lighthouse runs.

`categoryBands` contains `[good, needs improvement]` Lighthouse score cutoffs. The default is `[90, 50]`.

## `noise`

Controls noise comparison floors and minimum-change thresholds.

```js
noise: {
  minChange: {
    lcp: 20,
    inp: 30,
  },
}
```

`minChange` values are in milliseconds for timing metrics, points for Lighthouse scores, and a CLS unit for layout-shift values. Missing or measured minimums are never lower than the configured value.

Run `sitesweep noise` to create device-specific measured floors. The output is stored in `output.noise`.

## `trace`

Controls when Chrome performance traces are retained.

| Field | Default |
| --- | --- |
| `trace.inpMs` | `200` |
| `trace.cls` | `0.1` |

## `output`

Defines result paths and schema names.

| Field | Default | Description |
| --- | --- | --- |
| `results` | `sitesweep-results` | Current run data and dashboard output. |
| `baseline` | `sitesweep-baseline` | Pinned comparison baseline. |
| `aeoCheck` | `sitesweep-aeo-check` | JSON report written by `sitesweep aeo-check`. |
| `noise` | `sitesweep-noise.json` | Measured noise-floor file. |
| `schema` | `sitesweep/2` | Current run schema name. |
| `baselineSchema` | `sitesweep-baseline/1` | Baseline schema name. |

Relative output paths are resolved from the configuration file directory.
