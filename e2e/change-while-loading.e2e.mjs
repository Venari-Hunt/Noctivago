// End-to-end: changing the mix while its sounds still load. Sounds load one after the other, so
// opening another preset, taking a sound out or deleting one can happen in the middle, and the
// load already running must not bring the old sounds back.
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launchApp } from './launch.mjs'

let app
let page

function writeTone(file) {
  const rate = 22050
  const n = rate * 2
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin(i / 20) * 3000), 44 + i * 2)
  fs.writeFileSync(file, buf)
}

const A = ['A0', 'A1', 'A2', 'A3', 'A4']
const B = ['B0', 'B1']

before(async () => {
  app = await launchApp()
  page = app.page
  page.setDefaultTimeout(10000)
  // In the app's throwaway profile, so it goes away with it.
  const wavPath = path.join(process.env.APPDATA, `noctivago-e2e-${process.pid}`, 'tone.wav')
  writeTone(wavPath)
  await page.evaluate(async ({ p, a, b }) => {
    const { library, presets } = window.noctivago
    for (const [name, names] of [['E2E first', a], ['E2E second', b]]) {
      const sounds = []
      for (const n of names) sounds.push({ soundId: (await library.addSound({ path: p, name: n, keepCopy: true })).id, volume: 0.5 })
      await presets.save({ name, sounds })
      // B0 again, at a volume no other sound has.
      if (names === b) await presets.save({ name: 'E2E shared', sounds: [{ soundId: sounds[0].soundId, volume: 0.371 }] })
    }
  }, { p: wavPath, a: A, b: B })
  // Every smooth loop takes 500 ms to decode, like a long file.
  await page.addInitScript(() => {
    const decode = BaseAudioContext.prototype.decodeAudioData
    BaseAudioContext.prototype.decodeAudioData = async function (...args) {
      const buffer = await decode.apply(this, args)
      await new Promise((resolve) => setTimeout(resolve, 500))
      return buffer
    }
    // The dev fixture's start-up toast sits over the preset cards, and waiting for it to go misses the load.
    addEventListener('DOMContentLoaded', () => {
      document.head.append(Object.assign(document.createElement('style'), { textContent: '.notify-stack * { pointer-events: none !important }' }))
    })
  })
  // One full play each, so the smooth loops exist and every later load decodes them.
  await restart()
  for (const [name, count] of [['E2E second', B.length], ['E2E first', A.length]]) {
    await openPreset(name)
    await cards(count)
    await settle()
  }
})
after(() => app?.close())

const settle = () => page.waitForTimeout(5000)
const cards = (n) => page.waitForFunction((count) => document.querySelectorAll('.sound-row').length === count, n)
const card = (name) => page.locator('.sound-row', { hasText: name })

async function restart() {
  await page.reload()
  await page.waitForSelector('.mx-item')
}

async function openPreset(name) {
  await page.locator('.preset-pill').click()
  await page.locator('#presets-modal').getByText(name).first().click()
}

/** The names of the sounds the library says are in the mix. */
const inMix = () => page.evaluate(() => window.noctivago.library.list().then((l) => l.filter((s) => s.included).map((s) => s.name).sort()))

/** The names of the sounds saved in a preset. */
const savedIn = (name) => page.evaluate(async (presetName) => {
  const names = new Map((await window.noctivago.library.list()).map((s) => [s.id, s.name]))
  const preset = (await window.noctivago.presets.list()).find((p) => p.name === presetName)
  return preset.sounds.map((s) => names.get(s.soundId)).sort()
}, name)

/** The sounds on the cards of the mix (not the dimmed ones just taken out). */
const onCards = () => page.locator('.sound-row:not(.sound-row-leaving) .sound-row-name').allInnerTexts()

describe('changing the mix while sounds load', () => {
  test('taking a sound out while the mix starts keeps it out', async () => {
    await restart() // the mix was playing, so it starts again by itself, one sound at a time
    await cards(A.length)
    await card('A4').locator('.sound-row-meta-line').click()
    await settle()
    assert.deepEqual(await inMix(), ['A0', 'A1', 'A2', 'A3'])
    assert.deepEqual(await savedIn('E2E first'), ['A0', 'A1', 'A2', 'A3'])
  })

  test('deleting a sound while the mix starts does not bring it back', async () => {
    await restart()
    await cards(4)
    await card('A3').locator('.sound-row-remove').click()
    await settle()
    // The file stays until the Undo message closes, so the cards and the preset tell.
    assert.deepEqual(await onCards(), ['A0', 'A1', 'A2'])
    assert.deepEqual(await savedIn('E2E first'), ['A0', 'A1', 'A2'])
  })

  test('opening another preset while one loads leaves only the new one', async () => {
    await openPreset('E2E second')
    await cards(B.length)
    await settle()
    await restart() // the Undo message of the delete above is still open: A3 must not join this mix
    await settle()
    assert.deepEqual(await onCards(), B)
    await openPreset('E2E first')
    await card('A0').waitFor()
    await page.locator('#presets-modal').getByText('E2E second').first().click()
    await settle()
    assert.deepEqual(await onCards(), B)
    assert.deepEqual(await inMix(), B)
    assert.deepEqual(await savedIn('E2E second'), B)
    assert.equal((await page.locator('.preset-pill').innerText()).includes('E2E second'), true)
  })

  test('taking a sound out while its preset loads is saved in the preset', async () => {
    await openPreset('E2E first')
    await card('A0').waitFor()
    // The presets panel is still open over the card.
    await card('A0').locator('.sound-row-meta-line').dispatchEvent('click')
    await settle()
    assert.deepEqual(await inMix(), ['A1', 'A2'])
    assert.deepEqual(await savedIn('E2E first'), ['A1', 'A2'])
    await page.click('#mx-undo')
    await settle()
    assert.deepEqual((await onCards()).sort(), ['A0', 'A1', 'A2'])
    assert.deepEqual(await savedIn('E2E first'), ['A0', 'A1', 'A2'])
  })

  test('a muted sound stays silent when the next preset has it too', async () => {
    await openPreset('E2E second')
    await cards(B.length)
    await settle()
    await card('B0').getByRole('button', { name: 'Mute', exact: true }).click()
    await page.evaluate(() => {
      const ramp = AudioParam.prototype.linearRampToValueAtTime
      window.ramps = []
      AudioParam.prototype.linearRampToValueAtTime = function (value, time) {
        window.ramps.push(value)
        return ramp.call(this, value, time)
      }
    })
    await openPreset('E2E shared')
    await cards(1)
    await settle()
    assert.equal(await page.locator('.sound-row-muted').count(), 1)
    assert.equal(await page.evaluate(() => window.ramps.some((v) => Math.abs(v - 0.371) < 0.001)), false, 'the muted sound was turned up')
    // Unmuted, it plays at the new preset's volume (so the check above looks at the right number).
    await card('B0').getByRole('button', { name: 'Unmute', exact: true }).click()
    assert.equal(await page.evaluate(() => window.ramps.some((v) => Math.abs(v - 0.371) < 0.001)), true)
  })
})
