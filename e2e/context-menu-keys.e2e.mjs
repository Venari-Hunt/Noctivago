// End-to-end: the Mixer's right-click menu follows the design system: shortcut hints on the right,
// a red Remove row, arrow keys between rows, Right/Left for the Presets submenu, and a gray face
// (only the icon colored) on the morph button's done and fail states.
// Run: npm run build && node --test e2e/context-menu-keys.e2e.mjs
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchApp } from './launch.mjs'

let app
let page
let wavPath
const settle = (ms = 250) => page.waitForTimeout(ms)
const focusedLabel = () => page.evaluate(() => document.activeElement?.querySelector('.context-menu-label')?.textContent ?? null)

function writeTone(file) {
  const rate = 22050
  const n = rate
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34)
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin(i / 20) * 3000), 44 + i * 2)
  fs.writeFileSync(file, buf)
}

before(async () => {
  wavPath = path.join(os.tmpdir(), `noctivago-e2e-ctxmenu-${process.pid}.wav`)
  writeTone(wavPath)
  app = await launchApp()
  page = app.page
  await page.evaluate(async (p) => {
    const a = await window.noctivago.library.addSound({ path: p, name: 'Rain tone', keepCopy: true })
    await window.noctivago.presets.save({ name: 'E2E preset', sounds: [{ soundId: a.id, volume: 0.5 }] })
  }, wavPath)
  await page.reload()
  await page.waitForSelector('.mx-item')
  await app.dismissToasts()
  await page.locator('.preset-pill').click()
  await settle()
  await page.getByText('E2E preset').first().click()
  await settle(1500)
})
after(async () => {
  await app?.close()
  fs.rmSync(wavPath, { force: true })
})

describe('Mixer context menu', () => {
  test('Remove is a red row with a Del hint', async () => {
    await page.locator('.sound-row').first().click({ button: 'right' })
    const remove = page.locator('.context-menu-item.danger')
    assert.equal(await remove.count(), 1)
    assert.match(await remove.innerText(), /Remove from library/)
    assert.equal(await remove.locator('.kbd').innerText(), 'Del')
    const red = await remove.evaluate((el) => getComputedStyle(el).color)
    const text = await page.locator('.context-menu-item:not(.danger)').first().evaluate((el) => getComputedStyle(el).color)
    assert.notEqual(red, text)
  })

  test('arrow keys move between rows, Right opens the submenu, Left and Escape close it', async () => {
    await page.keyboard.press('ArrowDown')
    const first = await focusedLabel()
    assert.ok(first)
    await page.keyboard.press('ArrowDown')
    assert.notEqual(await focusedLabel(), first)
    await page.keyboard.press('ArrowUp')
    assert.equal(await focusedLabel(), first)
    // Walk to Presets, open it with Right.
    for (let i = 0; i < 20 && (await focusedLabel()) !== 'Presets'; i++) await page.keyboard.press('ArrowDown')
    assert.equal(await focusedLabel(), 'Presets')
    await page.keyboard.press('ArrowRight')
    await settle()
    assert.equal(await page.locator('.context-menu').count(), 2)
    assert.equal(await page.locator('.context-menu:last-of-type .context-menu-item:focus').count(), 1)
    await page.keyboard.press('ArrowLeft')
    await settle()
    assert.equal(await page.locator('.context-menu').count(), 1)
    assert.equal(await focusedLabel(), 'Presets')
    await page.keyboard.press('Escape')
    await settle()
    assert.equal(await page.locator('.context-menu').count(), 0)
  })
})

describe('Morph button done and fail faces', () => {
  test('gray face, not tinted', async () => {
    const faces = await page.evaluate(() => {
      const out = {}
      for (const c of ['done', 'fail']) {
        const b = document.createElement('button')
        b.className = 'morph ' + c
        document.body.appendChild(b)
        out[c] = getComputedStyle(b).backgroundColor
        b.remove()
      }
      const s = document.createElement('div')
      s.className = 'preset-pill done'
      document.body.appendChild(s)
      out.pill = getComputedStyle(s).backgroundColor
      s.remove()
      return out
    })
    assert.equal(faces.done, faces.fail)
    assert.equal(faces.done, faces.pill)
  })
})

describe('Title bar and preset pill', () => {
  test('preset pill is a button whose aria-expanded follows Presets', async () => {
    const pill = page.locator('button.preset-pill')
    assert.equal(await pill.count(), 1)
    assert.equal(await pill.getAttribute('aria-expanded'), 'false')
    await pill.click()
    await settle()
    assert.equal(await pill.getAttribute('aria-expanded'), 'true')
    await page.keyboard.press('Escape')
    await settle()
    assert.equal(await pill.getAttribute('aria-expanded'), 'false')
  })

  test('DEV tag is outlined and the window-buttons column is at least 138 px', async () => {
    const r = await page.evaluate(() => {
      const d = document.createElement('span')
      d.className = 'dev-badge'
      document.body.appendChild(d)
      const s = getComputedStyle(d)
      const out = { bg: s.backgroundColor, border: s.borderTopWidth }
      d.remove()
      const cols = getComputedStyle(document.querySelector('.title-bar')).gridTemplateColumns.split(' ')
      out.last = parseFloat(cols[cols.length - 1])
      return out
    })
    assert.equal(r.bg, 'rgba(0, 0, 0, 0)')
    assert.equal(r.border, '1px')
    assert.ok(r.last >= 138)
  })
})
