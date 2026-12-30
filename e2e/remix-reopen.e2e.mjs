// End-to-end: what was edited in Remix is there when the sound is opened again, however the
// editor was left: after the sound list was read again, after Cancel, and when another sound is
// picked before the 3 s autosave. Needs the Remix build in ../noctivago-plugin-repos/noctivago-remix.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchApp, waitInPage } from './launch.mjs'

const RATE = 22050
let app
let page
let panel
const files = []

const makeWav = (name, div) => {
  const file = path.join(os.tmpdir(), `noct-reopen-${name}-${process.pid}.wav`)
  const n = RATE * 12
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(RATE, 24); buf.writeUInt32LE(RATE * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin(i / div) * 6000), 44 + i * 2)
  fs.writeFileSync(file, buf)
  files.push(file)
  return file
}
const end = () => page.locator('#editor-end-input').inputValue()
const setEnd = async (text) => {
  await page.locator('#editor-end-input').fill(text)
  await page.locator('#editor-end-input').dispatchEvent('change')
}
const pickSound = async (name) => {
  await panel.locator('.rx-item', { hasText: name }).first().click()
  await waitInPage(page, (n) => document.querySelector('#editor-sound-name')?.textContent === n, name, 5000)
  await page.waitForTimeout(700)
}
const openTab = async (name) => {
  await page.locator('#tab-bar .tab-button', { hasText: name }).click()
  await page.waitForTimeout(700)
}
const storedEnd = (name) => page.evaluate((n) => window.noctivago.library.list().then((l) => l.find((e) => e.name === n).loopEnd), name)
const waitStored = (name, value) => waitInPage(page, ([n, v]) => window.noctivago.library.list().then((l) => l.find((e) => e.name === n).loopEnd === v), [name, value], 8000)

before(async () => {
  const a = makeWav('a', 9)
  const b = makeWav('b', 21)
  app = await launchApp({ plugins: ['remix'] })
  page = app.page
  await page.evaluate(async ([fa, fb]) => {
    await window.noctivago.library.addSound({ path: fa, name: 'Again Alpha', keepCopy: true })
    await window.noctivago.library.addSound({ path: fb, name: 'Again Beta', keepCopy: true })
    await window.noctivago.library.addSound({ path: fb, name: 'Again Gamma', keepCopy: true })
  }, [a, b])
  await page.reload()
  await page.waitForSelector('.mx-item')
  await app.dismissToasts()
  await openTab('Remix')
  panel = page.locator('.tab-panel:not(.hidden)')
  await pickSound('Again Alpha')
  // Coming back to the tab reads the sound list again.
  await openTab('Mixer')
  await openTab('Remix')
})

after(async () => {
  await app?.close()
  for (const f of files) fs.rmSync(f, { force: true })
})

test('a saved change is there when the sound is opened again', async () => {
  await setEnd('0:05')
  await page.locator('#editor-save').click()
  await waitStored('Again Alpha', 5)
  await page.waitForTimeout(1500)
  await pickSound('Again Beta')
  await pickSound('Again Alpha')
  assert.equal(await end(), '0:05')
})

test('Cancel goes back to the last save, not further', async () => {
  await openTab('Mixer')
  await openTab('Remix')
  await setEnd('0:06')
  await page.locator('#editor-save').click()
  await waitStored('Again Alpha', 6)
  await page.waitForTimeout(1500)
  await setEnd('0:09')
  await page.locator('#editor-cancel').click()
  await page.waitForTimeout(1000)
  assert.equal(await end(), '0:06')
  assert.equal(await storedEnd('Again Alpha'), 6)
})

test('picking another sound right after a change keeps the change', async () => {
  await setEnd('0:07')
  await pickSound('Again Beta')
  await waitStored('Again Alpha', 7)
  assert.equal(await end(), '0:12', 'the change went into the sound picked next')
  await pickSound('Again Alpha')
  assert.equal(await end(), '0:07')
})

test('a change made while the last one is still being saved is kept too', async () => {
  await setEnd('0:08')
  await page.locator('#editor-save').click()
  await setEnd('0:10')
  await pickSound('Again Beta')
  await waitStored('Again Alpha', 10)
  await page.waitForTimeout(1500)
  await pickSound('Again Alpha')
  assert.equal(await end(), '0:10')
})

test('clicking quickly through the list changes no sound', async () => {
  // Settings of its own, so that a half-opened next sound differs from it.
  await page.evaluate(() => window.noctivago.library.list().then((l) => window.noctivago.library.updateCrossfade(l.find((s) => s.name === 'Again Alpha').id, 1.5)))
  await openTab('Mixer')
  await openTab('Remix')
  await pickSound('Again Gamma') // the first opening writes down its length
  await pickSound('Again Alpha')
  const before = await page.evaluate(() => window.noctivago.library.list())
  for (let i = 0; i < 8; i++) {
    // No time for a sound to open before the next one is picked.
    await page.evaluate((names) => { for (const n of names) ((n) => [...document.querySelectorAll('.tab-panel:not(.hidden) .rx-item')].find((i) => i.textContent.includes(n)).click())(n) }, ['Again Alpha', 'Again Beta', 'Again Gamma'])
    await page.waitForTimeout([0, 5, 15, 30, 60, 100, 200, 400][i])
  }
  await page.waitForTimeout(4000) // past the autosave
  const after = await page.evaluate(() => window.noctivago.library.list())
  const settings = (l) => l.map((s) => [s.name, s.loopStart, s.loopEnd, s.crossfadeSeconds, s.filters])
  assert.deepEqual(settings(after), settings(before))
})

test('a drift change is there when the sound is opened again', async () => {
  await pickSound('Again Alpha')
  await openTab('Mixer')
  await openTab('Remix')
  const drift = () => page.evaluate(() => document.querySelector('#editor-fluc-vol-enabled').checked)
  assert.equal(await drift(), false)
  await page.evaluate(() => { const box = document.querySelector('#editor-fluc-vol-enabled'); box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })) })
  await waitInPage(page, () => window.noctivago.library.list().then((l) => l.find((e) => e.name === 'Again Alpha').fluctuation?.volume?.enabled === true), null, 8000)
  await page.waitForTimeout(500)
  await pickSound('Again Beta')
  assert.equal(await drift(), false)
  await pickSound('Again Alpha')
  assert.equal(await drift(), true)
})

test('a start typed past the end still leaves a loop', async () => {
  await pickSound('Again Gamma')
  await page.evaluate(() => { const i = document.querySelector('#editor-start-input'); i.value = '0:30'; i.dispatchEvent(new Event('change', { bubbles: true })) })
  await page.evaluate(() => document.querySelector('#editor-save').click())
  await page.waitForTimeout(3000)
  const s = await page.evaluate(() => window.noctivago.library.list().then((l) => l.find((e) => e.name === 'Again Gamma')))
  assert.ok(s.loopStart > 11, 'the start was not taken: ' + s.loopStart)
  assert.ok(s.loopEnd - s.loopStart > 0.04, 'the loop is ' + (s.loopEnd - s.loopStart) + ' s long')
})

test('Ctrl+Z in Repair never brings another sound\'s area', async () => {
  const canvas = page.locator('#editor-spectral-canvas')
  const areas = (name) => page.evaluate((n) => window.noctivago.library.list().then((l) => l.find((e) => e.name === n).filters?.spectralRepairs?.length ?? 0), name)
  await pickSound('Again Alpha')
  await page.locator('#editor-mode-panel-sound [data-rx-view="spec"]').click()
  await page.waitForTimeout(1500)
  await canvas.scrollIntoViewIfNeeded()
  const box = await canvas.boundingBox()
  const at = (x, y) => [box.x + box.width * x, box.y + box.height * y]
  await page.mouse.move(...at(0.3, 0.5))
  await page.mouse.down()
  await page.mouse.move(...at(0.6, 0.5), { steps: 8 })
  // Undo while the stroke is still being painted does nothing, and breaks nothing.
  await page.keyboard.press('Control+z')
  await page.mouse.up()
  await waitInPage(page, () => window.noctivago.library.list().then((l) => l.find((e) => e.name === 'Again Alpha').filters?.spectralRepairs?.length === 1), null, 8000)
  await canvas.press('Delete')
  await waitInPage(page, () => window.noctivago.library.list().then((l) => !l.find((e) => e.name === 'Again Alpha').filters?.spectralRepairs?.length), null, 8000)
  await pickSound('Again Beta')
  await canvas.press('Control+z')
  await page.waitForTimeout(4500) // past the autosave
  assert.equal(await areas('Again Beta'), 0, 'the area painted on Alpha is now on Beta')
})
