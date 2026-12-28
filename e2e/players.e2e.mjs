// End-to-end: the sound players when things do not go by the book: a quick pause and play, a window
// hidden in the tray, a file that cannot be read, a schedule changed while it waits.
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launchApp } from './launch.mjs'

let app
let page

/** A quiet tone, 8-bit at 8 kHz, so 10 minutes stay under 5 MB. */
function writeTone(file, seconds) {
  const n = seconds * 8000
  const buf = Buffer.alloc(44 + n)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n, 4); buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(8000, 24); buf.writeUInt32LE(8000, 28); buf.writeUInt16LE(1, 32); buf.writeUInt16LE(8, 34)
  buf.write('data', 36); buf.writeUInt32LE(n, 40)
  for (let i = 0; i < n; i++) buf[44 + i] = 128 + Math.round(Math.sin(i / 5) * 20)
  fs.writeFileSync(file, buf)
}

before(async () => {
  app = await launchApp()
  page = app.page
  page.setDefaultTimeout(10000)
  // In the app's throwaway profile, so it goes away with it.
  const dir = path.join(process.env.APPDATA, `noctivago-e2e-${process.pid}`)
  const files = { short: path.join(dir, 'short.wav'), long: path.join(dir, 'long.wav'), broken: path.join(dir, 'broken.wav') }
  writeTone(files.short, 2)
  writeTone(files.long, 605) // over 10 minutes: played from the file, never from memory
  fs.writeFileSync(files.broken, 'not audio')
  await page.evaluate(async (f) => {
    const { library, presets } = window.noctivago
    const add = async (name, p) => ({ soundId: (await library.addSound({ path: p, name, keepCopy: true })).id, volume: 0.5 })
    const short = await add('Short', f.short)
    const long = await add('Long', f.long)
    const chime = await add('Chime', f.short)
    const brokenLoop = await add('Broken loop', f.broken)
    const brokenRandom = await add('Broken random', f.broken)
    await library.updatePlayMode(brokenRandom.soundId, 'scatter')
    await library.updatePlayMode(chime.soundId, 'scheduled')
    await library.updateSchedule(chime.soundId, { type: 'interval', intervalMinutes: 1440 })
    await presets.save({ name: 'E2E short', sounds: [short] })
    await presets.save({ name: 'E2E long', sounds: [long] })
    await presets.save({ name: 'E2E chime', sounds: [chime] })
    await presets.save({ name: 'E2E broken', sounds: [brokenLoop, brokenRandom, short] })
  }, files)
  await page.addInitScript(() => {
    // What is playing: loops from memory, and audio elements.
    window.loops = new Set()
    const { start, stop } = AudioBufferSourceNode.prototype
    AudioBufferSourceNode.prototype.start = function (...args) {
      if (this.loop) window.loops.add(this)
      else window.shots++
      return start.apply(this, args)
    }
    AudioBufferSourceNode.prototype.stop = function (...args) {
      window.loops.delete(this)
      return stop.apply(this, args)
    }
    window.elements = new Set()
    const { play } = HTMLMediaElement.prototype
    HTMLMediaElement.prototype.play = function () {
      window.elements.add(this)
      if (this.duration < 10) window.shots++
      return play.call(this)
    }
    // Shots of the chime, and a clock that can be set.
    window.shots = 0
    window.clockShift = 0
    const RealDate = Date
    window.Date = class extends RealDate {
      constructor(...args) {
        if (args.length) super(...args)
        else super(RealDate.now() + window.clockShift)
      }
      static now() {
        return RealDate.now() + window.clockShift
      }
    }
    addEventListener('DOMContentLoaded', () => {
      document.head.append(Object.assign(document.createElement('style'), { textContent: '.notify-stack * { pointer-events: none !important }' }))
    })
  })
  await page.reload()
  await page.waitForSelector('.mx-item')
})
after(() => app?.close())

const button = (title) => page.locator(`.btn-play[title="${title}"]`)

async function openPreset(name, firstCard) {
  await page.locator('.preset-pill').click()
  await page.locator('#presets-modal').getByText(name).first().click()
  await page.locator('.sound-row', { hasText: firstCard }).waitFor()
}

describe('sound players', () => {
  test('a file that cannot be read does not hold up the rest of the mix', async () => {
    await openPreset('E2E broken', 'Short')
    await page.waitForTimeout(1500)
    assert.equal(await page.locator('.sound-row', { hasText: 'Short' }).count(), 1)
    assert.equal(await page.evaluate(() => window.loops.size), 1)
  })

  test('pause and play in quick succession leaves one loop per sound', async () => {
    await openPreset('E2E short', 'Short')
    await page.waitForTimeout(3000) // the first play makes the smooth loop and changes to it
    assert.equal(await page.evaluate(() => window.loops.size), 1)
    await page.evaluate(() => {
      const press = () => document.querySelector('.btn-play').click()
      press()
      setTimeout(press, 60)
    })
    await page.waitForTimeout(1000)
    assert.equal(await button('Pause mix').count(), 1)
    assert.equal(await page.evaluate(() => window.loops.size), 1, 'the old loop still runs under the new one')
  })

  test('a new schedule counts at once, not after the old wait', async () => {
    await openPreset('E2E chime', 'Chime')
    await page.waitForTimeout(2500) // the first play makes the clip of its shot and changes to it
    await page.evaluate(async () => {
      window.shots = 0
      // 3 seconds before a minute, and that minute becomes the schedule (it was once a day).
      window.clockShift = 57000 - (Date.now() % 60000)
      const at = new Date(Date.now() + 5000)
      const time = [at.getHours(), at.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':')
      const chime = (await window.noctivago.library.list()).find((s) => s.name === 'Chime')
      window.dispatchEvent(new CustomEvent('noctivago:sound-baseline-changed', { detail: { soundId: chime.id, schedule: { type: 'times', times: [time] } } }))
    })
    await page.waitForTimeout(1500)
    assert.equal(await page.evaluate(() => window.shots), 0, 'too early')
    await page.waitForTimeout(3500)
    assert.equal(await page.evaluate(() => window.shots), 1)
  })

  test('a long loop goes on while the window is hidden in the tray', async () => {
    await openPreset('E2E long', 'Long')
    await page.waitForTimeout(1500)
    const playing = () => page.evaluate(() => [...window.elements].filter((el) => !el.paused && !el.ended && el.duration > 600).map((el) => Math.round(el.currentTime)))
    assert.equal((await playing()).length, 1)
    // A window in the tray, or behind another one, gets no frames. Playwright keeps the page
    // "visible" even then, so the frames are taken away here.
    await page.evaluate(() => {
      window.requestAnimationFrame = () => 0
      for (const el of window.elements) if (!el.paused) el.currentTime = 602
    })
    await page.waitForTimeout(8000)
    const now = await playing()
    assert.equal(now.length, 1, 'silence after the end of the file')
    assert.equal(now[0] < 20, true, `at ${now[0]} s`)
  })
})
