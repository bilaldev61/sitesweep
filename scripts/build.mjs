// Compiles src/ into dist/ - the JavaScript the published package runs.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { rmSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const root = path.resolve(import.meta.dirname, '..')
rmSync(path.join(root, 'dist'), { recursive: true, force: true })

const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' })
if (result.status !== 0) process.exit(result.status ?? 1)

// Emitted only because src/config.mjs names the example in a JSDoc type; nothing imports it at runtime.
rmSync(path.join(root, 'dist', 'examples'), { recursive: true, force: true })
console.log('build: dist/ written')
