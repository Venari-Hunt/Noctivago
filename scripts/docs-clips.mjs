// Short clips of the app for the docs site and the store page: the Mixer and Remix, recorded from the
// built app on a throwaway profile, muted, with a drawn mouse pointer. Nothing of the owner's is changed.
//   npm run build && node scripts/docs-clips.mjs <out folder> [--from noctivago-audit-new] [--only mixer|remix]
// The sounds come (copied, renamed) from the library of the profile given by --from.
// Writes <name>.mp4 (small, for a <video> tag) and <name>.gif. Needs ffmpeg and the Remix build in ../noctivago-plugin-repos.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { launchApp } from '../e2e/launch.mjs'

const [out] = process.argv.slice(2)
if (!out || out.startsWith('--')) { console.error('usage: node scripts/docs-clips.mjs <out folder> [--from <profile>] [--only mixer|remix]'); process.exit(1) }
const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : fallback }
const from = path.join(process.env.APPDATA, arg('from', 'noctivago-audit-new'))
const only = arg('only', null)
const SIZE = { width: 1280, height: 800 }
const FPS = 20

// Name in that library -> name on screen, tags, how it plays.
const SOUNDS = [
  ['rain on window', 'Rain on the window', ['rain'], 'loop'],
  ['Lit Fireplace', 'Fireplace', ['cozy'], 'loop'],
  ['thunderstorm indoor', 'Thunderstorm', ['rain'], 'loop'],
  ['wind chimes main', 'Wind chimes', ['wind'], 'scatter'],
  ['wind howls', 'Howling wind', ['wind'], 'loop'],
  ['spring birds', 'Spring birds', ['morning'], 'loop'],
  ['Stream flowing', 'Stream', ['water'], 'loop'],
  ['frog', 'Frogs', ['night'], 'scatter']
]
const IN_MIX = ['Rain on the window', 'Fireplace', 'Thunderstorm', 'Wind chimes']

function soundFile(name) {
  const lib = JSON.parse(fs.readFileSync(path.join(from, 'library.json'), 'utf8'))
  const s = (Array.isArray(lib) ? lib : lib.sounds).find((x) => x.name === name)
  if (!s) throw new Error(`no sound "${name}" in ${from}`)
  return s.storedFileName ? path.join(from, 'sounds', s.storedFileName) : s.originalPath
}

fs.mkdirSync(out, { recursive: true })
const app = await launchApp({ plugins: ['remix'] })
const { page } = app
page.setDefaultTimeout(8000)
const wait = (ms) => page.waitForTimeout(ms)

// Dev-only things (DEV badge, test plugins, "(Dev)" in the title) never appear in the installed app.
async function dress() {
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('#tab-bar .tab-button')) if (/Hello/.test(el.textContent)) el.style.display = 'none'
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let n; (n = walk.nextNode()); ) {
      if (n.textContent.includes(' (Dev)')) n.textContent = n.textContent.replace(' (Dev)', '')
      if (n.textContent.trim() === 'DEV') n.parentElement.style.display = 'none'
    }
    const c = document.createElement('div')
    c.id = 'clip-pointer'
    c.innerHTML = '<svg width="26" height="26" viewBox="0 0 24 24"><path d="M5 2l14 11.5-6.3.6L16 21.4l-2.8 1.3-3.3-7.4L5 19.6z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>'
    c.style.cssText = 'position:fixed;left:0;top:0;z-index:99999;pointer-events:none;transform:translate(640px,420px)'
    document.body.append(c)
    addEventListener('mousemove', (e) => { c.style.transform = `translate(${e.clientX - 5}px,${e.clientY - 2}px)` }, true)
  })
}

let at = { x: 640, y: 420 }
/** Moves the pointer like a hand: eased, about 60 steps a second. */
async function glide(x, y, ms = 650) {
  const start = { ...at }
  const n = Math.max(6, Math.round(ms / 16))
  for (let i = 1; i <= n; i++) {
    const t = i / n
    const e = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2
    await page.mouse.move(start.x + (x - start.x) * e, start.y + (y - start.y) * e)
    await wait(8)
  }
  at = { x, y }
}
const middle = async (loc) => { const b = await loc.boundingBox(); if (!b) throw new Error('not on screen: ' + loc); return [b.x + b.width / 2, b.y + b.height / 2] }
async function click(loc) { await glide(...(await middle(loc))); await wait(120); await page.mouse.down(); await wait(60); await page.mouse.up() }

/** Films `play()` with the DevTools screencast and writes mp4 + gif. */
async function film(name, play) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `noctivago-clip-${name}-`))
  const cdp = await page.context().newCDPSession(page)
  const frames = []
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const file = path.join(dir, `${String(frames.length).padStart(5, '0')}.png`)
    fs.writeFileSync(file, Buffer.from(data, 'base64'))
    frames.push({ file, t: metadata.timestamp })
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'png', maxWidth: SIZE.width, maxHeight: SIZE.height, everyNthFrame: 1 })
  await play()
  await cdp.send('Page.stopScreencast')
  const list = path.join(dir, 'frames.txt')
  fs.writeFileSync(list, frames.map((f, i) => `file '${f.file.replaceAll('\\', '/')}'\nduration ${Math.max(0.001, (frames[i + 1]?.t ?? f.t + 0.6) - f.t).toFixed(4)}`).join('\n') + `\nfile '${frames.at(-1).file.replaceAll('\\', '/')}'\n`)
  const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, ...a])
  ff('-vf', `fps=30,format=yuv420p`, '-c:v', 'libx264', '-crf', '23', '-preset', 'slow', '-movflags', '+faststart', path.join(out, `${name}.mp4`))
  ff('-filter_complex', `fps=${FPS},scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`, path.join(out, `${name}.gif`))
  await page.screenshot({ path: path.join(out, `${name}-last.png`) })
  const kb = (e) => Math.round(fs.statSync(path.join(out, `${name}.${e}`)).size / 1024)
  console.log(`${name}: ${frames.length} frames, ${(frames.at(-1).t - frames[0].t).toFixed(1)} s, mp4 ${kb('mp4')} KB, gif ${kb('gif')} KB`)
}

try {
  await page.setViewportSize(SIZE)
  await page.evaluate(async ({ sounds, inMix }) => {
    const { library, presets } = window.noctivago
    const ids = {}
    for (const [file, name, tags, mode] of sounds) {
      ids[name] = (await library.addSound({ path: file, name, keepCopy: true })).id
      await library.updateTags(ids[name], tags)
      if (mode !== 'loop') await library.updatePlayMode(ids[name], mode)
    }
    const volume = [0.45, 0.6, 0.35, 0.5]
    await presets.save({ name: 'Rainy cabin', sounds: inMix.map((n, i) => ({ soundId: ids[n], volume: volume[i] })), groups: [] })
  }, { sounds: SOUNDS.map(([lib, ...rest]) => [soundFile(lib), ...rest]), inMix: IN_MIX })
  await page.reload()
  await page.waitForSelector('.mx-item')
  await app.dismissToasts()
  await page.locator('.preset-pill').click()
  await wait(300)
  await page.getByText('Rainy cabin').first().click()
  await page.locator('.sound-row', { hasText: 'Wind chimes' }).waitFor()
  await page.getByRole('button', { name: 'Not now' }).click()
  await wait(1200)
  // Opening a preset plays it once its sounds are loaded; the clip starts from silence.
  await page.locator('.btn-play[title="Pause mix"]').waitFor()
  await wait(500)
  await page.locator('.btn-play').click()
  await page.locator('.btn-play[title="Play mix"]').waitFor()
  await wait(1500)
  await page.locator('.mx-item').first().hover()
  await dress()

  if (only !== 'remix') {
    await film('mixer', async () => {
      await wait(500)
      await click(page.locator('.btn-play[title="Play mix"]'))
      await wait(900)
      const ring = page.locator('.sound-row', { hasText: 'Rain on the window' }).locator('.knob')
      // An invisible range input lies over the ring: grab it where its value is, then drag right.
      const box = await ring.boundingBox()
      const part = await ring.locator('input').evaluate((i) => (i.value - i.min) / (i.max - i.min))
      const y = box.y + box.height / 2
      await glide(box.x + box.width * part, y)
      await page.mouse.down()
      await glide(box.x + box.width * Math.min(0.95, part + 0.25), y, 1000)
      await wait(150)
      await page.mouse.up()
      await wait(500)
      const wind = page.locator('.mx-item', { hasText: 'Howling wind' })
      await click(wind.locator('button').last()) // the +, shown on hover
      await wait(1300)
      await glide(760, 560, 500)
      await wait(900)
    })
  }
  if (only !== 'mixer') {
    await page.locator('#tab-bar .tab-button', { hasText: 'Remix' }).click()
    await wait(800)
    await film('remix', async () => {
      await wait(400)
      await click(page.locator('.tab-panel:not(.hidden)').getByText('Fireplace').first())
      await wait(1800)
      const c = await page.locator('#editor-canvas').boundingBox()
      await glide(c.x + 3, c.y + c.height / 2, 500)
      await page.mouse.down()
      await glide(c.x + c.width * 0.22, c.y + c.height / 2, 900)
      await page.mouse.up()
      await wait(400)
      await click(page.locator('#editor-play-pause'))
      await wait(2600)
    })
  }
} finally {
  await app.close()
}
