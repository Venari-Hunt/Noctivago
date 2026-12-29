// End-to-end: Settings > Advanced > Troubleshooting. Run: npm run build && npm run test:e2e
import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { launchApp } from './launch.mjs'

let app
let page
const settle = (ms = 400) => page.waitForTimeout(ms)

// What the form would send; nothing reaches the real mailbox from a test.
let sent = null

before(async () => {
  app = await launchApp()
  page = app.page
  await page.route('https://bug-mailbox.noctivago-community.workers.dev/**', (route) => {
    sent = route.request().postDataJSON()
    return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, json: { ok: true } })
  })
  // Playwright's key presses go to the page over CDP, past the shortcut hook in the main process, so the shortcut itself is unit-tested (test/devToolsShortcut.test.js) and left to the owner's hands.
  await page.context().grantPermissions(['clipboard-read'])
  await page.keyboard.press('Control+,')
  await settle()
  await page.locator('.subnav button', { hasText: 'Advanced' }).click()
  await settle()
})
after(() => app?.close())

describe('Settings > Advanced > Troubleshooting', () => {
  test('the page lists the three tools, Developer tools off', async () => {
    const text = await page.locator('.scol').innerText()
    for (const name of ['Developer tools', 'Copy logs', 'Report a problem']) assert.ok(text.includes(name), `lists "${name}"`)
    assert.equal(await page.getByRole('switch', { name: 'Developer tools' }).getAttribute('aria-checked'), 'false')
  })

  test('Copy logs puts the versions and the log on the clipboard', async () => {
    await page.locator('.settings-item', { hasText: 'Copy logs' }).getByRole('button').click()
    await page.locator('.settings-item', { hasText: 'Copy logs' }).getByRole('button', { name: 'Copied' }).waitFor()
    const text = await page.evaluate(() => navigator.clipboard.readText())
    assert.match(text, /^Noctívago \d/)
    assert.ok(text.includes('main.log (last 200 lines):'))
  })

  test('Developer tools switch saves, and the setting survives a read', async () => {
    await page.getByRole('switch', { name: 'Developer tools' }).click()
    await settle()
    assert.equal(await page.getByRole('switch', { name: 'Developer tools' }).getAttribute('aria-checked'), 'true')
    assert.equal((await page.evaluate(() => window.noctivago.settings.get())).developerTools, true)
  })
})

describe('Report a problem', () => {
  const form = () => page.locator('.bug-report')

  test('Settings opens the form with a picture, and typing does not press shortcuts', async () => {
    await page.locator('.settings-item', { hasText: 'Report a problem' }).getByRole('button').click()
    await form().waitFor()
    await form().locator('.pic img[src^="data:image/jpeg"]').waitFor()
    await page.keyboard.type('test 1 2 ?')
    assert.equal(await form().locator('.words').inputValue(), 'test 1 2 ?')
    assert.ok(await page.locator('.scol').isVisible(), 'still on Settings')
  })

  test('Send carries the words, the marked spot, the screen, the version and the plugins', async () => {
    await form().locator('.pic').click()
    await form().getByRole('button', { name: 'Send' }).click()
    await form().getByText('Sent, thank you').waitFor()
    assert.equal(sent.app, 'noctivago')
    assert.equal(sent.words, 'test 1 2 ?')
    assert.equal(sent.place, 'Settings · Advanced')
    assert.match(sent.version, /^\d+\.\d+\.\d+/)
    assert.match(sent.log, /Plugins: /)
    assert.ok(sent.shot.length > 1000 && sent.pin, 'a picture with a mark')
  })

  test('the bug button sits left of the window buttons; Escape closes the form and gives the focus back', async () => {
    await page.keyboard.press('Escape')
    await form().waitFor({ state: 'hidden' })
    const button = page.getByRole('button', { name: 'Report a problem' }).first()
    const box = await button.boundingBox()
    const width = await page.evaluate(() => innerWidth)
    assert.ok(Math.abs(box.x + box.width - (width - 138)) <= 2, `ends at ${box.x + box.width} of ${width}`)
    await button.click()
    await form().waitFor()
    await page.keyboard.press('Escape')
    await form().waitFor({ state: 'hidden' })
    assert.equal(await page.evaluate(() => document.activeElement.className), 'bug-btn')
  })

  test('an error message has a Report button that writes the error in the form', async () => {
    // the dev fixture that fails to start on purpose
    const toast = page.locator('.notify-error').first()
    const title = await toast.locator('.notify-title').innerText()
    await toast.getByRole('button', { name: 'Report', exact: true }).click()
    await form().waitFor()
    const words = await form().locator('.words').inputValue()
    assert.ok(words.startsWith(`${title}: Couldn't start`), words)
    await page.keyboard.press('Escape')
    await form().waitFor({ state: 'hidden' })
  })
})
