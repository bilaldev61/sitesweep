import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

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

const REQUIRED = ['brand', 'site', 'pages', 'journey', 'collector', 'budgets', 'devices', 'thresholds', 'noise', 'output']
const missing = REQUIRED.filter((key) => loaded.default?.[key] === undefined)
if (missing.length > 0) {
  throw new Error(`sitesweep: ${configFile} is not a complete config - it has no ${missing.join(', ')}.`)
}

/**
 * The config. Typed from the BStore example, which carries every field with its reasoning.
 * @type {typeof import('../examples/bstore.config.mjs').default}
 */
const config = loaded.default
export default config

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
