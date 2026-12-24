// End-to-end: Mixer basics with one generated test sound (a quiet 2 s tone).
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchApp } from './launch.mjs'

let app
let page
let wavPath
const settle = (ms = 300) => page.waitForTimeout(ms)

function writeTone(file) {
  const rate = 22050
  const n = rate * 2
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((i / rate) * 2 * Math.PI * 220) * 3000), 44 + i * 2)
  fs.writeFileSync(file, buf)
}

before(async () => {
  wavPath = path.join(os.tmpdir(), `noctivago-e2e-${process.pid}.wav`)
  writeTone(wavPath)
  app = await launchApp()
  page = app.page
  await page.evaluate((p) => window.noctivago.library.addSound({ path: p, name: 'E2E tone', keepCopy: true }), wavPath)
  await page.reload()
  await page.waitForSelector('#tab-bar .tab-button')
  await page.waitForSelector('.mx-item')
  // The center lists only the mix: put the tone in with the rail row's + button.
  await railRows().first().locator('.mx-sw').click()
  await page.waitForSelector('.sound-row')
})
after(async () => {
  await app?.close()
  fs.rmSync(wavPath, { force: true })
})

const rows = () => page.locator('.sound-row', { hasText: 'E2E tone' })
const railRows = () => page.locator('.mx-item', { hasText: 'E2E tone' })

describe('Mixer', () => {
  test('the added sound is listed once', async () => {
    assert.equal(await rows().count(), 1)
  })

  test('search filters the library rail', async () => {
    await app.dismissToasts?.()
    await page.keyboard.press('Control+f')
    await page.keyboard.type('zzzz-no-match')
    await settle()
    assert.equal(await railRows().count(), 0)
    await page.fill('#mx-rail-search', '')
    await settle()
    assert.equal(await railRows().count(), 1)
  })

  test('clicking a rail row only selects it: the + lights up, the mix does not change', async () => {
    const inMix = await rows().count()
    await railRows().first().locator('.mx-pick').click()
    await settle()
    assert.equal(await rows().count(), inMix)
    assert.match(await railRows().first().getAttribute('class'), /\bsel\b/)
    assert.equal(await railRows().first().locator('.mx-sw').evaluate((el) => getComputedStyle(el).opacity), '1')
  })

  test('the rail preview plays the selected row outside the mix, and stops on leaving the Mixer', async () => {
    const prev = page.locator('#mx-rail-preview')
    const play = prev.locator('.mx-pplay')
    await railRows().first().locator('.mx-pick').click()
    await settle()
    assert.equal(await prev.locator('.mx-now b').textContent(), 'E2E tone')
    assert.match(await prev.locator('.mx-now small').textContent(), /0:02 · Loop/)
    // Chromium logs this when a MediaElementSource is muted for CORS: playing, but silent.
    const silent = []
    const onConsole = (m) => { if (m.text().includes('outputs zeroes')) silent.push(m.text()) }
    page.on('console', onConsole)
    await play.click()
    await page.waitForFunction(() => document.querySelector('#mx-rail-preview .mx-pplay')?.getAttribute('aria-label') === 'Pause preview')
    await page.waitForFunction(() => document.querySelector('#mx-rail-preview .mx-pseek span')?.textContent !== '0:00', null, { timeout: 5000 })
    assert.equal(await prev.locator('.mx-pseek span').last().textContent(), '0:02')
    page.off('console', onConsole)
    assert.deepEqual(silent, [], 'the preview is audible (not muted for CORS)')
    // Previewing changes nothing in the mix.
    assert.equal(await rows().count(), 1)
    await page.locator('#tab-bar .tab-button').nth(1).click()
    await page.waitForFunction(() => document.querySelector('#mx-rail-preview .mx-pplay')?.getAttribute('aria-label') === 'Play preview')
    await page.locator('#tab-bar .tab-button').first().click()
    await settle()
  })

  test('taking a card out leaves it dimmed with an Undo toast; Undo puts it back', async () => {
    await rows().locator('.sound-row-meta-line').click()
    await settle()
    assert.equal(await page.locator('.sound-row-leaving', { hasText: 'E2E tone' }).count(), 1)
    const toast = page.locator('.notify', { hasText: 'Took "E2E tone" out of the mix' })
    // Same 15 s countdown bar as the delete toast.
    assert.equal(await toast.locator('.notify-drain').count(), 1)
    assert.match(await toast.locator('.notify-countdown').innerText(), /^([1-9]|1[0-5]) s$/)
    await toast.getByRole('button', { name: 'Undo' }).click()
    await settle(800)
    assert.equal(await page.locator('.sound-row-leaving').count(), 0)
    assert.match(await page.locator('#mx-meta').innerText(), /^1 sound/)
  })

  test('the arrange tabs regroup the cards', async () => {
    await page.locator('.mx-tab', { hasText: 'By play type' }).click()
    await settle()
    assert.match(await page.locator('.mx-cards .sound-group-header').first().innerText(), /Loop/)
    await page.locator('.mx-tab', { hasText: 'All sounds' }).click()
    await settle()
  })

  test('Delete shows a toast with Undo, and Undo brings the sound back', async () => {
    await rows().locator('.sound-row-remove').click()
    await settle()
    assert.equal(await rows().count(), 0)
    const toast = page.locator('.notify', { hasText: 'Deleted "E2E tone"' })
    assert.equal(await toast.count(), 1)
    await toast.getByRole('button', { name: 'Undo' }).click()
    await settle()
    assert.equal(await railRows().count(), 1)
    if (!(await rows().count())) await railRows().first().locator('.mx-sw').click()
    await page.waitForSelector('.sound-row')
  })

  test('the preview volume slider sets, mutes and is remembered', async () => {
    const vol = page.locator('#mx-rail-preview input[aria-label="Preview volume"]')
    assert.equal(await vol.inputValue(), '0.7')
    await vol.fill('0.3')
    assert.equal(await page.evaluate(() => localStorage.getItem('noctivago.previewVolume')), '0.3')
    await page.click('#mx-rail-preview .mx-pmute')
    assert.equal(await vol.inputValue(), '0')
    await page.click('#mx-rail-preview .mx-pmute')
    assert.equal(await vol.inputValue(), '0.3')
  })

  test('without Undo the sound is gone for good after the toast closes (15 s)', async () => {
    await page.mouse.move(5, 5) // hovering a toast pauses its timer
    await rows().locator('.sound-row-remove').click()
    await page.mouse.move(5, 5)
    const toast = page.locator('.notify', { hasText: 'Deleted "E2E tone"' })
    await toast.waitFor({ state: 'detached', timeout: 20000 })
    const names = await page.evaluate(() => window.noctivago.library.list().then((l) => l.map((e) => e.name)))
    assert.ok(!names.includes('E2E tone'))
    assert.equal(await rows().count(), 0)
    assert.equal(await railRows().count(), 0)
  })
})
