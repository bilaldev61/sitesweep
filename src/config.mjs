import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import defaults from './defaults.mjs'
// First, so nothing the measured site wrote can reach the terminal as control codes.
import './safe-console.mjs'

/**
 * Finds and loads the site's config. Every other module imports the config from here, never by path.
 *
 * Looked for in this order:
 *   1. `SITESWEEP_CONFIG` - a path, absolute or relative to the working directory. `--config=<file>` on
 *      the command line sets it, so the child processes a run spawns load the same file;
 *   2. `sitesweep.config.mjs` in the working directory;
 *   3. `survey.config.mjs` in the working directory - the name the tool had before it was a package.
 *
 * The folder the config sits in is the project root: the results, the baseline, the page list and the
 * preview command are all relative to it, so a run started from anywhere writes to the same place.
 */

const CANDIDATES = ['sitesweep.config.mjs', 'survey.config.mjs']

function locate() {
  const named = String(process.env.SITESWEEP_CONFIG ?? '').trim()
  if (named !== '') {
    const file = path.resolve(named)
    if (!existsSync(file)) throw new Error(`sitesweep: the config ${file} (from --config / SITESWEEP_CONFIG) does not exist.`)
    return file
  }
  for (const name of CANDIDATES) {
    const file = path.resolve(name)
    if (existsSync(file)) return file
  }
  throw new Error(
    `sitesweep: no config in ${process.cwd()}.\n` +
      `Create sitesweep.config.mjs there (examples/ in the sitesweep repo has two), or pass --config=<file>.`,
  )
}

/** Absolute path of the config file that was loaded. */
export const configFile = locate()

/** The folder every relative path in the config is resolved against. */
export const projectRoot = path.dirname(configFile)

// Pinned for the processes this one spawns, so a child started from another directory loads this file.
process.env.SITESWEEP_CONFIG = configFile

const loaded = await import(pathToFileURL(configFile).href)
if (!loaded.default || typeof loaded.default !== 'object') {
  throw new Error(`sitesweep: ${configFile} has no default export - it should end with \`export default { ... }\`.`)
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Objects merge field by field; arrays and plain values replace the default. */
function merge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) return override === undefined ? base : override
  const out = { ...base }
  for (const [key, value] of Object.entries(override)) out[key] = merge(base[key], value)
  return out
}

/**
 * The config: the site's file over src/defaults.mjs. Typed from the BStore example, which carries every
 * field with its reasoning.
 * @type {typeof import('../examples/bstore.config.mjs').default}
 */
const config = merge(defaults, loaded.default)
export default config

/** The site's file alone, before the defaults: for the few choices that depend on what it set itself. */
export const userConfig = loaded.default

// A typo here would be silently ignored and the comparison would keep the built-in minimum, so say it.
const METRICS = Object.keys(defaults.noise).filter((key) => !['provenance', 'byDevice', 'minChange'].includes(key))
for (const [key, value] of Object.entries(userConfig.noise?.minChange ?? {})) {
  if (!METRICS.includes(key)) {
    throw new Error(`sitesweep: noise.minChange.${key} in ${configFile} is not a metric. Use one of: ${METRICS.join(', ')}.`)
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`sitesweep: noise.minChange.${key} in ${configFile} should be a number of 0 or more (ms for timings, e.g. 20; CLS like 0.005; points for scores), not ${JSON.stringify(value)}.`)
  }
}

if (!config.site.origin && !config.site.serve?.preview) {
  throw new Error(
    `sitesweep: ${configFile} does not say how to reach the site. Set one of:\n` +
      `  site.origin          a URL that is already running, e.g. 'http://localhost:8080'\n` +
      `  site.serve.preview   a command that builds and serves it, e.g. 'npm run build && npm run preview'`,
  )
}

/**
 * The file name to print in errors that tell someone what to edit. A config that switches between
 * profiles itself (BStore's does) exports its own `configSource` naming the profile actually in use.
 * @type {string}
 */
export const configSource = typeof loaded.configSource === 'string' ? loaded.configSource : path.basename(configFile)

/** A path from the config, resolved against the project root. */
export function fromRoot(relative) {
  return path.resolve(projectRoot, String(relative))
}
