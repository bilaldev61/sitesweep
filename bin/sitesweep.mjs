#!/usr/bin/env node
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const HELP = `sitesweep - every page, every device, Core Web Vitals and Lighthouse, one dashboard

Usage:
  sitesweep init [--force]
  sitesweep [run] [--mobile|--tablet|--desktop|--all] [--limit=N] [--dry-run] [--open]
  sitesweep baseline [--force|--status|--backfill-live]
  sitesweep dashboard
  sitesweep noise [--pages=N|--all-pages] [--runs=N] [--mobile|--tablet|--desktop|--all]
  sitesweep aeo-check [--limit=N]

Commands:
  init       answer four questions, get a sitesweep.config.mjs
  run        measure the site (the default)
  baseline   pin the current results as the "before" half of the comparison
  dashboard  re-render dashboard.html from the data on disk
  noise      measure how much this site's numbers wobble between runs, per device, so the
             before/after comparison can tell a real change from noise. Defaults: first device,
             10 pages, 3 runs. Unlucky one-off loads are left out and listed.
               --all / --mobile ...  which devices (each gets its own floors)
               --pages=N             how many pages (same pages on every device)
               --runs=N              checks per page per device (3+ to spot unlucky loads)
             e.g. sitesweep noise --all --pages=5 --runs=5
  aeo-check  check configured pages for crawler, metadata, and structured-data signals
               --limit=N             check only the first N configured pages

Options:
  --config=<file>   the config to use (default: sitesweep.config.mjs, then survey.config.mjs, in this folder)
  -h, --help        this text
`

const COMMANDS = new Set(['init', 'run', 'baseline', 'dashboard', 'noise', 'aeo-check'])
const args = process.argv.slice(2)

if (args.includes('-h') || args.includes('--help')) {
  console.log(HELP)
  process.exit(0)
}

const configArg = args.find((arg) => arg.startsWith('--config='))
if (configArg) process.env.SITESWEEP_CONFIG = path.resolve(configArg.slice('--config='.length))

const command = COMMANDS.has(args[0]) ? args[0] : 'run'
if (args[0] && !args[0].startsWith('-') && !COMMANDS.has(args[0])) {
  console.error(`sitesweep: unknown command "${args[0]}".\n\n${HELP}`)
  process.exit(1)
}

// The command modules read their flags from process.argv, as they did when they were scripts.
const rest = args.filter((arg, index) => !(index === 0 && COMMANDS.has(arg)) && arg !== configArg)
process.argv = [process.argv[0], process.argv[1], ...rest]

// The repo runs its sources (Node strips the types); the published package ships only the compiled dist/.
const code = existsSync(new URL('../src/survey.mjs', import.meta.url)) ? '../src' : '../dist/src'

try {
  if (command === 'init') await import(`${code}/init.mjs`)
  else if (command === 'run') await import(`${code}/survey.mjs`)
  else if (command === 'baseline') await import(`${code}/baseline.mjs`)
  else if (command === 'noise') await import(`${code}/noise.mjs`)
  else if (command === 'aeo-check') await import(`${code}/aeo-check.mjs`)
  else {
    const { rebuildDashboard } = await import(`${code}/dashboard.mjs`)
    process.exitCode = rebuildDashboard()
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
