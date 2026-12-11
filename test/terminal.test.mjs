// Text from the measured site reaches the terminal (console errors, sitemap addresses). A terminal obeys
// control codes hidden in text, so nothing printed may carry them.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { after, describe, it } from 'node:test'
import { cleanup, config, project, srcUrl } from './helpers.mjs'

after(cleanup)

const ESC = '\x1b'
const BEL = '\x07'
// Retitle the window, clear the screen, colour a line, plant a link that opens somewhere else.
const attack = `${ESC}]0;HACKED${BEL}${ESC}[2J${ESC}[31mRED${ESC}[0m ${ESC}]8;;https://evil.example${BEL}click-me${ESC}]8;;${BEL}`

describe('what sitesweep prints', () => {
  it('shows control codes from a page as text instead of letting the terminal obey them', () => {
    const dir = project({ 'sitesweep.config.mjs': config({ site: { origin: 'http://localhost:1' }, pages: { source: 'urls', urls: ['/'] } }) })
    // Any process that loads the config prints safely; the message is what a page's console error would be.
    const script = `await import(${JSON.stringify(srcUrl('config.mjs'))})
      const text = ${JSON.stringify(attack)}
      console.log('console error: ' + text)
      console.error('uncaught: ' + text)
      console.log('two\\nlines\\tand a tab')`
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, SITESWEEP_CONFIG: `${dir}/sitesweep.config.mjs` },
    })
    const printed = result.stdout + result.stderr
    assert.ok(!printed.includes(ESC), 'no escape character reaches the terminal')
    assert.ok(!printed.includes(BEL), 'no bell character reaches the terminal')
    assert.match(printed, /console error: \\x1b\]0;HACKED\\x07/, 'the codes are shown, so the message stays readable')
    assert.match(printed, /two\nlines\tand a tab/, 'newlines and tabs are kept')
  })

  it('also shows the invisible marks that reorder text on screen', () => {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `const { printable } = await import(${JSON.stringify(srcUrl('safe-console.mjs'))}); console.log(JSON.stringify(printable('safe\\u202Egpj.exe')))`],
      { encoding: 'utf8' },
    )
    assert.equal(JSON.parse(result.stdout), 'safe\\u202egpj.exe')
  })
})
