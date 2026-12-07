// Which noise floors each device is judged by: measured -> config -> the default for its kind.
import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import defaults from '../src/defaults.mjs'
import { cleanup, config, evaluate, project, srcUrl } from './helpers.mjs'

after(cleanup)

const phone = (name) => ({ name, label: name, viewport: { width: 400, height: 900 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, formFactor: 'mobile' })
const touch = (name) => ({ name, label: name, viewport: { width: 800, height: 1200 }, deviceScaleFactor: 2, isMobile: false, hasTouch: true, formFactor: 'mobile' })
const screen = (name) => ({ name, label: name, viewport: { width: 1366, height: 768 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false, formFactor: 'desktop' })
const BASE = { site: { origin: 'http://localhost:8080' } }
const DEFAULTS = defaults.noise.byDevice

/** The floors and source text for every device of a project whose config and noise file are given. */
function floorsIn(cfg, noiseFile) {
  const dir = project({
    'sitesweep.config.mjs': config(cfg),
    ...(noiseFile ? { 'sitesweep-noise.json': JSON.stringify(noiseFile) } : {}),
  })
  return evaluate(
    dir,
    `const { noiseFor, deviceClass } = await import(${JSON.stringify(srcUrl('dashboard.mjs'))})
     const { default: survey } = await import(${JSON.stringify(srcUrl('config.mjs'))})
     console.log(JSON.stringify(Object.fromEntries(survey.devices.map((d) => [d.name, { ...noiseFor(d.name), kind: deviceClass(d.name) }]))))`,
  )
}

describe('a config that sets no noise of its own', () => {
  const devices = [phone('mobile'), phone('myphone'), touch('kiosk'), screen('laptop')]
  const measured = { schema: 2, byDevice: { laptop: { measuredAt: '2026-12-08T00:00:00Z', runs: 3, pages: 10, noise: { lcp: [11, 22], inp: null } } } }
  const result = floorsIn({ ...BASE, devices }, measured)

  it('judges each default device by the default for that device', () => {
    assert.deepEqual(result.mobile.floors.lcp, DEFAULTS.mobile.lcp)
    assert.deepEqual(result.mobile.floors.inp, DEFAULTS.mobile.inp)
  })

  it('gives a custom device the default of the kind it emulates', () => {
    assert.equal(result.myphone.kind, 'mobile')
    assert.deepEqual(result.myphone.floors, result.mobile.floors)
    assert.equal(result.kiosk.kind, 'tablet')
    assert.deepEqual(result.kiosk.floors.lcp, DEFAULTS.tablet.lcp)
    assert.equal(result.laptop.kind, 'desktop')
  })

  it('uses what `sitesweep noise` measured, metric by metric', () => {
    assert.deepEqual(result.laptop.floors.lcp, [11, 22])
    assert.equal(result.laptop.measured, true)
    assert.match(result.laptop.text, /measured on this site/)
  })

  it('falls back to the default where the measurement had nothing', () => {
    assert.deepEqual(result.laptop.floors.inp, DEFAULTS.desktop.inp)
    assert.deepEqual(result.laptop.floors.fcp, DEFAULTS.desktop.fcp)
  })

  it('never lends one device the floors measured on another', () => {
    assert.notDeepEqual(result.mobile.floors.lcp, [11, 22])
    assert.equal(result.mobile.measured, false)
    assert.match(result.mobile.text, /sitesweep noise --mobile/)
  })
})

describe('a config that writes its own noise', () => {
  it('uses flat floors for every device, and the per-device defaults stand back', () => {
    const result = floorsIn({ ...BASE, devices: [phone('mobile'), screen('desktop')], noise: { lcp: [1, 2] } })
    assert.deepEqual(result.mobile.floors.lcp, [1, 2])
    assert.deepEqual(result.desktop.floors.lcp, [1, 2])
    assert.deepEqual(result.mobile.floors.fcp, defaults.noise.fcp, 'unset metrics keep the flat default')
  })

  it('uses floors set for one device by name', () => {
    const result = floorsIn({ ...BASE, devices: [phone('mobile'), screen('desktop')], noise: { byDevice: { mobile: { lcp: [5, 6] } } } })
    assert.deepEqual(result.mobile.floors.lcp, [5, 6])
    assert.deepEqual(result.mobile.floors.fcp, DEFAULTS.mobile.fcp)
    assert.deepEqual(result.desktop.floors.lcp, DEFAULTS.desktop.lcp)
  })

  it('lets a measurement beat the config', () => {
    const measured = { schema: 2, byDevice: { mobile: { measuredAt: '2026-12-08T00:00:00Z', runs: 3, pages: 10, noise: { lcp: [9, 10] } } } }
    const result = floorsIn({ ...BASE, devices: [phone('mobile')], noise: { lcp: [1, 2] } }, measured)
    assert.deepEqual(result.mobile.floors.lcp, [9, 10])
  })
})

describe('a noise file from 0.2.0', () => {
  it('applies its single set to every device', () => {
    const legacy = { measuredAt: '2026-12-07T00:00:00Z', runs: 3, devices: ['desktop'], pages: ['/'], noise: { lcp: [7, 8] } }
    const result = floorsIn({ ...BASE, devices: [phone('mobile'), screen('desktop')] }, legacy)
    assert.deepEqual(result.mobile.floors.lcp, [7, 8])
    assert.deepEqual(result.desktop.floors.lcp, [7, 8])
    assert.match(result.mobile.text, /used for every device/)
  })
})
