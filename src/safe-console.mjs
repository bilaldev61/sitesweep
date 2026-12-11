/**
 * What sitesweep prints, made safe to print.
 *
 * Text from the measured site reaches the terminal - a page's console errors and exceptions, the
 * addresses in its sitemap, the element its layout shift moved - and a terminal obeys control codes
 * hidden in text: a page could retitle the window, clear the screen, recolour lines or plant a link
 * that opens somewhere else. So every string printed has its control characters shown as text
 * (`\x1b`), along with the invisible direction marks that reorder text on screen. Newlines and tabs
 * stay. sitesweep prints no colour codes of its own, so none of its own output changes.
 *
 * Loaded by config.mjs, which every process that prints page text loads first.
 */

const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g

const shown = (char) => {
  const code = char.charCodeAt(0)
  return code < 0x100 ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`
}

/** `text` with every control character and direction mark written out as visible text. */
export const printable = (text) => String(text).replace(UNSAFE, shown)

const MARK = Symbol.for('sitesweep.safeConsole')
if (!console[MARK]) {
  for (const method of ['log', 'error', 'warn', 'info', 'debug']) {
    const original = console[method].bind(console)
    console[method] = (...args) => original(...args.map((arg) => (typeof arg === 'string' ? printable(arg) : arg)))
  }
  console[MARK] = true
}
