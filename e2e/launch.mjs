// Launches the built app (npm run build first) on a throwaway profile so the
// owner's library is never touched, and drives it over the DevTools port
// (the same way scripts/cdp-shot.mjs does). Muted: no sound during tests.
import { chromium } from 'playwright-core'
import { spawn, spawnSync } from 'node:child_process'
import net from 'node:net'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function waitForPort(port, ms = 30000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (r.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('app did not open its DevTools port')
}

// Copies a local plugin build (../noctivago-plugin-repos/noctivago-<id>, built
// with npm run build) into the profile, as scripts/dev-plugin.mjs does.
function installPlugin(profile, id) {
  const src = path.join(root, '..', 'noctivago-plugin-repos', `noctivago-${id}`)
  const manifest = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'))
  const dest = path.join(process.env.APPDATA, profile, 'plugins', id)
  fs.mkdirSync(dest, { recursive: true })
  for (const f of new Set(['manifest.json', manifest.main, manifest.styles].filter(Boolean))) fs.copyFileSync(path.join(src, f), path.join(dest, f))
  fs.writeFileSync(path.join(dest, '.origin.json'), JSON.stringify({ repo: `Venari-Hunt/noctivago-${id}` }))
}

// A free port, so test files running side by side never share one.
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

export async function launchApp({ plugins = [], pickPath = null, communityUrl = null } = {}) {
  // An app from before NOCTIVAGO_PROFILE opens the everyday dev library instead, and the test's sounds land in it
  // (happened 2026-12-30 with a stable checkout).
  const main = path.join(root, 'out', 'main', 'index.js')
  if (!fs.readFileSync(main, 'utf8').includes('NOCTIVAGO_PROFILE')) throw new Error(`${main} ignores NOCTIVAGO_PROFILE: this test would write to a real library`)
  const port = await freePort()
  const profile = `noctivago-e2e-${process.pid}`
  for (const id of plugins) installPlugin(profile, id)
  const electronPath = createRequire(root + '/package.json')('electron')
  const child = spawn(electronPath, [root, `--remote-debugging-port=${port}`, '--mute-audio'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, NOCTIVAGO_PROFILE: profile, ...(pickPath ? { NOCTIVAGO_E2E_FOLDER: pickPath } : {}), ...(communityUrl ? { NOCTIVAGO_COMMUNITY_URL: communityUrl } : {}) },
    stdio: ['ignore', 'inherit', 'inherit']
  })
  await waitForPort(port)
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const page = browser.contexts()[0].pages().find((p) => p.url().includes('index.html')) ?? browser.contexts()[0].pages()[0]
  await page.waitForSelector('#tab-bar .tab-button')
  return {
    page,
    port,
    pid: child.pid,
    // The dev fixture "broken-plugin-example" toasts a start-up error on purpose; it would sit over buttons.
    async dismissToasts() {
      await page.waitForTimeout(1500)
      for (const close of await page.locator('.notify-close').all()) await close.click().catch(() => {})
    },
    async close() {
      await browser.close().catch(() => {})
      // With its children: an ffmpeg the app was just starting stays frozen for good when only the app is stopped, and
      // it holds this run's output, so node --test never ends (seen 2026-12-30).
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
      child.kill()
      await new Promise((r) => setTimeout(r, 1000))
      // The app can hold files a moment after it exits; a leftover scratch folder is harmless.
      try {
        fs.rmSync(path.join(process.env.APPDATA || os.homedir(), profile), { recursive: true, force: true, maxRetries: 5, retryDelay: 400 })
      } catch {}
    }
  }
}

/** Waits until `check`, run in the page, gives something true. For a check that asks the main process:
    page.waitForFunction takes the promise itself as "true" and never waits (seen 2026-12-30). */
export async function waitInPage(page, check, arg = null, timeout = 30000) {
  for (const end = Date.now() + timeout; ; await page.waitForTimeout(100)) {
    if (await page.evaluate(check, arg)) return
    if (Date.now() > end) throw new Error(`Waited ${timeout} ms for ${check}`)
  }
}
