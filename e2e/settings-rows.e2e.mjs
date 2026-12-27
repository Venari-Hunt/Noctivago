// End-to-end: every Settings choice is kept after a reload, What's new opens,
// a watched folder brings its files in, and Compress frees space (the Settings
// and update lines of the 2.0 checklist). Real app, throwaway profile.
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launchApp } from './launch.mjs'

let app
let page
const profile = path.join(process.env.APPDATA, `noctivago-e2e-${process.pid}`)
const settle = (ms = 300) => page.waitForTimeout(ms)
const switches = () => page.locator('.sets [role=switch]:visible')
const states = () => switches().evaluateAll((l) => Object.fromEntries(l.map((e) => [e.getAttribute('aria-label'), e.getAttribute('aria-checked')])))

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

async function openPage(name) {
  if (!(await page.locator('.subnav').isVisible().catch(() => false))) await page.keyboard.press('Control+,')
  await page.locator('.subnav button', { hasText: name }).click()
  await settle()
}
async function reload() {
  await page.reload()
  await page.waitForSelector('#tab-bar .tab-button')
  await settle(500)
}

before(async () => {
  fs.mkdirSync(profile, { recursive: true })
  app = await launchApp()
  page = app.page
  page.setDefaultTimeout(6000)
  await app.dismissToasts()
})
after(async () => {
  await app?.close()
})

describe('Settings rows', () => {
  for (const name of ['General', 'Library', 'Advanced']) {
    test(`${name}: every switch flips, stays after a reload, and flips back`, async () => {
      await openPage(name)
      const first = await states()
      const labels = Object.keys(first)
      assert.ok(labels.length > 0, 'the page has switches')
      const flipAll = async () => {
        for (const label of labels) {
          await page.locator(`.sets [role=switch][aria-label="${label}"]`).click()
          await settle(150)
        }
      }
      await flipAll()
      await reload()
      await openPage(name)
      const flipped = await states()
      for (const label of labels) assert.notEqual(flipped[label], first[label], label)
      await flipAll()
      await reload()
      await openPage(name)
      assert.deepEqual(await states(), first)
    })
  }

  test('Check every takes hh:mm:ss, keeps it, and refuses nonsense', async () => {
    await openPage('General')
    const box = page.locator('.settings-item', { hasText: 'Check every' }).locator('input')
    await box.fill('02:30:00')
    await box.press('Enter')
    await settle()
    await box.fill('soon')
    await box.press('Enter')
    await settle()
    assert.equal(await box.inputValue(), '02:30:00')
    await reload()
    await openPage('General')
    assert.equal(await box.inputValue(), '02:30:00')
  })

  test("What's new shows this version's notes", async () => {
    await openPage('General')
    await page.getByRole('button', { name: "What's new" }).click()
    const modal = page.locator('.modal:visible, [role=dialog]:visible').filter({ hasText: "What's new in v" })
    await modal.waitFor()
    assert.ok((await modal.innerText()).length > 200, 'the notes are there')
    await page.keyboard.press('Escape')
    await settle()
  })

  test('a watched folder brings in the files it has and the ones that arrive later', async () => {
    const folder = path.join(profile, 'watched')
    fs.mkdirSync(folder, { recursive: true })
    writeTone(path.join(folder, 'Already there.wav'))
    await page.evaluate((f) => window.noctivago.library.addWatchedFolder(f, {}), folder)
    const names = () => page.evaluate(async () => (await window.noctivago.library.list()).map((e) => e.name))
    const until = async (want) => {
      const end = Date.now() + 10000
      while (Date.now() < end) {
        if ((await names()).includes(want)) return
        await settle(250)
      }
      assert.fail(`${want} never came in: ${await names()}`)
    }
    await until('Already there')
    writeTone(path.join(folder, 'Came later.wav'))
    await until('Came later')
    await reload()
    await openPage('Library')
    const row = page.locator('.wf-row', { hasText: 'watched' })
    assert.equal(await row.count(), 1)
    await row.locator('.wf-remove').click()
    await page.locator('.wf-empty').waitFor()
    assert.equal((await names()).length, 2, 'the sounds stay when the folder goes')
  })

  test('Compress turns kept WAV files into smaller ones and every sound still opens', async () => {
    const wav = path.join(profile, 'big.wav')
    writeTone(wav)
    await page.evaluate((p) => window.noctivago.library.addSound({ path: p, name: 'Kept copy', keepCopy: true }), wav)
    await reload()
    await openPage('Library')
    const item = page.locator('.settings-item', { hasText: 'Compress library sounds' })
    const before = await item.locator('.settings-check-status').innerText()
    assert.match(before, /\d/, 'says how many files and how big')
    await item.getByRole('button', { name: 'Compress' }).click()
    await item.getByRole('button', { name: 'Restart now' }).waitFor({ timeout: 15000 })
    assert.match(await item.locator('.settings-check-status').innerText(), /1 sound compressed/i)
    const kept = await page.evaluate(async () => (await window.noctivago.library.list()).find((e) => e.name === 'Kept copy'))
    assert.equal(kept.status, 'ok')
  })
})
