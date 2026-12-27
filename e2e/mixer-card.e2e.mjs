// End-to-end: what a Mixer card can do by itself (the "Keep as they are" part of
// the 2.0 checklist): rename, tags, a long name that scrolls, mute and solo, the
// test shot, the sound group line and the clip lights. Real app, throwaway profile.
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launchApp } from './launch.mjs'

const LONG = 'A very long recording name from the garden at night with crickets and rain'
let app
let page
const settle = (ms = 300) => page.waitForTimeout(ms)
const card = (name) => page.locator('.sound-row', { hasText: name })
const stored = (name) => page.evaluate(async (n) => (await window.noctivago.library.list()).find((e) => e.name === n), name)

// The files live in the throwaway profile, so launch.mjs clears them with it.
// loud = a full-scale square wave, so the clip lights turn red.
function writeTone(name, loud = false) {
  const dir = path.join(process.env.APPDATA, `noctivago-e2e-${process.pid}`)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `tone-${name}.wav`)
  const rate = 22050
  const n = rate * 2
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) buf.writeInt16LE(loud ? (i % 100 < 50 ? 32767 : -32768) : Math.round(Math.sin(i / 20) * 3000), 44 + i * 2)
  fs.writeFileSync(file, buf)
  return file
}

before(async () => {
  const quiet = writeTone('quiet')
  const loud = writeTone('loud', true)
  app = await launchApp()
  page = app.page
  page.setDefaultTimeout(5000)
  await page.evaluate(
    async ({ quiet, loud, LONG }) => {
      const { library, presets } = window.noctivago
      const add = async (p, name) => (await library.addSound({ path: p, name, keepCopy: true })).id
      const alpha = await add(quiet, 'Alpha tone')
      const long = await add(quiet, LONG)
      const shot = await add(quiet, 'Shot tone')
      const hot = await add(loud, 'Loud tone')
      await library.updatePlayMode(shot, 'scatter')
      await library.updateTags(long, ['crickets', 'night'])
      await presets.save({
        name: 'Card preset',
        sounds: [alpha, long, shot, hot].map((soundId) => ({ soundId, volume: 1 })),
        groups: [{ id: 'g1', name: 'Hot group', soundIds: [hot] }]
      })
    },
    { quiet, loud, LONG }
  )
  await page.reload()
  await page.waitForSelector('.mx-item')
  await app.dismissToasts()
  await page.locator('.preset-pill').click()
  await settle()
  await page.getByText('Card preset').first().click()
  await card('Loud tone').waitFor()
  await settle(1500)
})
after(async () => {
  await app?.close()
})

describe('Mixer card', () => {
  test('the info line shows length and size, and a Random sound says so', async () => {
    assert.match(await card('Alpha tone').locator('.sound-row-meta').innerText(), /0:02 · .*(KB|MB)/)
    assert.match(await card('Shot tone').locator('.sound-row-mode').innerText(), /Random/)
    assert.match(await card('Alpha tone').locator('.sound-row-mode').innerText(), /Loop/)
  })

  test('double-click renames and keeps the sound in the mix; Escape leaves the name alone', async () => {
    await card('Alpha tone').locator('.sound-row-name').dblclick()
    const input = page.locator('.sound-row-name-input')
    await input.fill('Never this')
    await input.press('Escape')
    await settle()
    assert.ok(await stored('Alpha tone'))
    await card('Alpha tone').locator('.sound-row-name').dblclick()
    await input.fill('Owl tone')
    await input.press('Enter')
    await card('Owl tone').waitFor()
    assert.ok(await stored('Owl tone'))
    await settle(800)
    assert.match(await card('Owl tone').getAttribute('class'), /sound-row-on/, 'still in the mix')
  })

  test('+ tag suggests tags the library already has; arrows and Enter pick one', async () => {
    await card('Owl tone').hover()
    await card('Owl tone').locator('.tag-chip-add').click()
    const input = card('Owl tone').locator('.tag-input')
    await input.pressSequentially('cri')
    assert.deepEqual(await card('Owl tone').locator('.tag-autocomplete-option').allInnerTexts(), ['crickets'])
    await input.press('ArrowDown')
    await input.press('Enter')
    assert.match(await input.inputValue(), /^crickets/)
    await input.press('Enter')
    await settle()
    assert.deepEqual((await stored('Owl tone')).tags, ['crickets'])
    await card('Owl tone').locator('.tag-chip-fixed').hover()
    await card('Owl tone').locator('.tag-chip-remove').click()
    await settle()
    assert.deepEqual((await stored('Owl tone')).tags, [])
  })

  test('a name too long for the card scrolls while the mouse is on it', async () => {
    const name = card(LONG).locator('.sound-row-name')
    await name.hover()
    assert.equal(await name.evaluate((el) => el.classList.contains('sound-row-name-marquee')), true)
    assert.notEqual(await name.evaluate((el) => getComputedStyle(el, null).animationName + getComputedStyle(el, '::before').animationName), 'nonenone')
    await card('Owl tone').locator('.sound-row-meta-line').hover()
    assert.equal(await name.evaluate((el) => el.classList.contains('sound-row-name-marquee')), false)
    await card('Owl tone').locator('.sound-row-name').hover()
    assert.equal(await page.locator('.sound-row-name-marquee').count(), 0, 'a name that fits stays still')
  })

  test('mute and solo light up, and solo is one click to undo', async () => {
    const owl = card('Owl tone')
    await owl.getByTitle('Mute', { exact: true }).click()
    assert.match(await owl.getAttribute('class'), /sound-row-muted/)
    await owl.getByTitle('Unmute').click()
    assert.doesNotMatch(await owl.getAttribute('class'), /sound-row-muted/)
    await owl.locator('.sound-row-solo').click()
    assert.equal(await owl.locator('.sound-row-solo').getAttribute('aria-pressed'), 'true')
    await owl.locator('.sound-row-solo').click()
    assert.equal(await owl.locator('.sound-row-solo').getAttribute('aria-pressed'), 'false')
  })

  test('only Random and Scheduled sounds offer a test shot', async () => {
    await card('Shot tone').hover()
    assert.equal(await card('Shot tone').getByLabel('Play one shot now').count(), 1)
    await card('Shot tone').getByLabel('Play one shot now').click()
    assert.equal(await card('Owl tone').getByLabel('Play one shot now').count(), 0)
    assert.equal(await card('Shot tone').locator('.sound-row-error').count(), 0)
  })

  test('a sound that clips turns its own light and its group line red; a click explains', async () => {
    const hot = card('Loud tone')
    assert.match(await hot.locator('.sound-row-group-line').innerText(), /Hot group/)
    await hot.locator('[data-meter-sound].clipped').waitFor({ timeout: 15000 })
    await hot.locator('.sound-row-group-line.clipped').waitFor({ timeout: 15000 })
    assert.equal(await card('Owl tone').locator('.clipped').count(), 0, 'the quiet sound stays unlit')
    await hot.locator('.sound-row-group-line.clipped').click()
    await page.locator('.clip-report').waitFor()
    await page.keyboard.press('Escape')
  })

  test('an open card menu sits above a toast', async () => {
    await card('Owl tone').locator('.sound-row-meta-line').click()
    await page.locator('.notify-close').first().waitFor()
    await card('Shot tone').locator('.sound-row-meta-line').click({ button: 'right' })
    await page.locator('.context-menu').waitFor()
    const layer = (sel) => page.locator(sel).first().evaluate((el) => {
      for (let n = el; n; n = n.parentElement) if (getComputedStyle(n).zIndex !== 'auto') return Number(getComputedStyle(n).zIndex)
      return 0
    })
    assert.ok((await layer('.context-menu')) > (await layer('.notify-close')))
    await page.keyboard.press('Escape')
  })
})
