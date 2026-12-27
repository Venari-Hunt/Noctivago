// End-to-end: a sound that is still loading when the mix is paused must stay silent. Sounds load
// at two moments: one after the other when a preset opens, and again when the smooth loop made at
// a sound's first play replaces the plain file.
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launchApp } from './launch.mjs'

const COUNT = 5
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

before(async () => {
  app = await launchApp()
  page = app.page
  page.setDefaultTimeout(10000)
  // In the app's throwaway profile, so it goes away with it.
  const wavPath = path.join(process.env.APPDATA, `noctivago-e2e-${process.pid}`, 'tone.wav')
  writeTone(wavPath)
  await page.evaluate(async ({ p, count }) => {
    const { library, presets } = window.noctivago
    const sounds = []
    for (let i = 0; i < count; i++) {
      const sound = await library.addSound({ path: p, name: `E2E tone ${i}`, keepCopy: true })
      sounds.push({ soundId: sound.id, volume: 0.5 })
    }
    await presets.save({ name: 'E2E slow', sounds })
    await presets.save({ name: 'E2E empty', sounds: [] })
  }, { p: wavPath, count: COUNT })
  await page.reload()
  await page.waitForSelector('.mx-item')
  await app.dismissToasts()
  await slowDecoding()
})
after(() => app?.close())

const button = (title) => page.locator(`.btn-play[title="${title}"]`)
const waitForCards = (n) => page.waitForFunction((count) => document.querySelectorAll('.sound-row').length === count, n)

/** Every smooth loop takes 600 ms to decode, like a long file. */
async function slowDecoding() {
  await page.evaluate(() => {
    const decode = BaseAudioContext.prototype.decodeAudioData
    window.decoding = 0
    BaseAudioContext.prototype.decodeAudioData = async function (...args) {
      window.decoding++
      const buffer = await decode.apply(this, args)
      await new Promise((resolve) => setTimeout(resolve, 600))
      window.decoding--
      return buffer
    }
  })
}

async function load(name) {
  await page.locator('.preset-pill').click()
  await page.locator('#presets-modal').getByText(name).first().click()
}

const sleepTimerStops = () => page.evaluate(() => window.dispatchEvent(new CustomEvent('noctivago:stop-all-playback')))

/** Every sound is in the mix, nothing loads any more, and the mix is still paused. */
async function staysPaused() {
  await waitForCards(COUNT)
  await page.waitForTimeout(1500)
  await page.waitForFunction(() => window.decoding === 0)
  await page.waitForTimeout(300)
  assert.equal(await button('Play mix').count(), 1, 'the mix started again by itself')
}

describe('pausing while sounds load', () => {
  test('a sound changing to its smooth loop does not start after a pause', async () => {
    await load('E2E slow')
    await page.waitForFunction(() => window.decoding > 0)
    await sleepTimerStops()
    await staysPaused()
  })

  test('the sounds of a preset that had not started yet stay silent', async () => {
    await load('E2E empty')
    await waitForCards(0)
    await page.reload()
    await page.waitForSelector('.mx-item')
    await app.dismissToasts()
    await slowDecoding()
    await load('E2E slow')
    await button('Pause mix').waitFor()
    await sleepTimerStops()
    await staysPaused()
  })

  test('Play starts the mix again, and Pause stops it', async () => {
    await button('Play mix').click()
    await button('Pause mix').waitFor()
    await page.waitForTimeout(500)
    await button('Pause mix').click()
    await staysPaused()
  })
})
