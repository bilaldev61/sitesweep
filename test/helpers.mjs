/**
 * What the tests share. Most of sitesweep reads the site's config the moment it loads, so a test that
 * needs a config builds a throwaway project folder and runs its code in a fresh Node process there -
 * one config per process, exactly as a user's run has.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const ROOT = path.resolve(import.meta.dirname, '..')
export const BIN = path.join(ROOT, 'bin', 'sitesweep.mjs')
const made = []

/** A file URL for a module under src/, for `import()` inside a project script. */
export const srcUrl = (relative) => pathToFileURL(path.join(ROOT, 'src', relative)).href

/** A temporary folder holding `files` ({ 'name': text or Buffer }). Removed by `cleanup()`. */
export function project(files = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sitesweep-test-'))
  made.push(dir)
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  return dir
}

// Best effort: on Windows a virus scanner can still hold a fresh temp folder for a moment.
// A leftover folder in the temp directory is harmless; failing the run over it is not.
export function cleanup() {
  for (const dir of made.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
    } catch {}
  }
}

/** A config file's text from an object - `export default {...}`. */
export const config = (value) => `export default ${JSON.stringify(value, null, 2)}\n`

/**
 * Runs `script` (an ES module body) in `dir` with that folder's sitesweep.config.mjs loaded, and
 * returns the JSON the script printed on its last line.
 */
export function evaluate(dir, script) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, SITESWEEP_CONFIG: path.join(dir, 'sitesweep.config.mjs') },
  })
  if (result.status !== 0) throw new Error(`script failed (exit ${result.status}):\n${result.stderr}`)
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1))
}

/** Runs the `sitesweep` command in `dir`, with `input` piped to it. */
export function cli(dir, args, input = '') {
  const env = { ...process.env }
  delete env.SITESWEEP_CONFIG
  return spawnSync(process.execPath, [BIN, ...args], { cwd: dir, input, encoding: 'utf8', env })
}
