import { app, BrowserWindow, shell, protocol, screen, session, dialog } from 'electron'
import './devMode.js' // must stay the first local import - see devMode.js
import { getDataGuardResult, isFirstInstance } from './dataGuard.js' // second: before any store opens - see dataGuard.js
import path from 'node:path'
import fs from 'node:fs'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import log from 'electron-log/main'
import { registerIpcHandlers } from './ipc.js'
import { getPlaybackPathForId, getLoopClipPathForId, listSounds, migrateLoopClipFormat, detectFreesoundSources, applyPendingFlacSwaps, sweepDownloadTmp } from './library.js'
import { ensureDefaultPreset, getSoundOverride } from './presets.js'
import { registerPluginProtocol } from './plugins/protocol.js'
import { startPluginMigration } from './plugins/migration.js'
import { registerFreesoundPreviewProtocol } from './freesound/protocol.js'
import { initAutoUpdate } from './autoUpdate.js'
import { initPluginAutoUpdate } from './plugins/autoUpdate.js'
import { initPluginDevWatch } from './plugins/devWatch.js'
import { getSettings } from './settings.js'
import { isDevToolsShortcut } from '../shared/devToolsShortcut.js'
import { initTray, setTrayEnabled, isAppQuitting, showWindow } from './tray.js'
import { initThumbar } from './thumbar.js'
import { initSleepTimer } from './sleepTimer.js'
import { sweepImportSessions } from './presetPortable.js'
import { sweepCommunityTmp } from './community/bundle.js'
import { sweepExportTempDir } from './ffmpeg/exportMix.js'
import { initWatchFolders, startWatching, stopWatching } from './watchFolders.js'

log.initialize()

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// Same dev/packaged path split as tray.js's ICON_PATH - electron-builder
// embeds this into the .exe for the installer/taskbar automatically, but an
// explicit icon here is what makes the *dev-mode* window/taskbar show the
// app's own icon instead of the bare Electron default.
const APP_ICON_PATH = app.isPackaged
  ? path.join(process.resourcesPath, 'icon.ico')
  : path.join(__dirname, '../../resources/icon.ico')

const MIME_TYPES = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.opus': 'audio/opus'
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'sound',
    privileges: { standard: true, stream: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true }
  },
  {
    scheme: 'plugin',
    privileges: { standard: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true }
  },
  {
    scheme: 'freesound-preview',
    privileges: { standard: true, stream: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true }
  }
])

function registerSoundProtocol() {
  protocol.handle('sound', async (request) => {
    const url = new URL(request.url)
    const id = url.hostname
    const variant = url.searchParams.get('variant')
    // presetId (planned 2026-09-12, "presets as primary context"): resolves
    // loop-clip bake-eligibility against that preset's effective view of the
    // sound - see library.js's getLoopClipPathForId for why this can't just
    // check the sound's raw baseline fields once per-preset overrides exist.
    const presetId = url.searchParams.get('presetId') || null
    // requireFresh: false (BUG FIX v0.1.197, see getLoopClipPathForId's own
    // doc comment) - this URL serves both the Mixer's buffer-mode fetch
    // (already staleness-checked client-side before it ever requests this)
    // and the Remix plugin's "Saved audio" preview (deliberately staleness-
    // tolerant since v0.1.142 - it plays whatever's actually baked on disk,
    // showing a "stale" indicator rather than going dead). The strict,
    // staleness-checked variant stays the default for export's own direct
    // call (ipc.js), which must never silently reuse a stale cached clip.
    const filePath =
      variant === 'clip'
        ? getLoopClipPathForId(id, getSoundOverride(presetId, id), { requireFresh: false })
        : getPlaybackPathForId(id)
    if (!filePath) return new Response('Not found', { status: 404 })

    const stat = await fs.promises.stat(filePath)
    const fileSize = stat.size
    const mimeType = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream'

    let start = 0
    let end = fileSize - 1
    let status = 200
    const headers = new Headers({
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes',
      'Access-Control-Allow-Origin': '*'
    })

    const range = request.headers.get('range')
    if (range) {
      const match = /bytes=(\d*)-(\d*)/.exec(range)
      if (match && (match[1] || match[2])) {
        if (match[1]) start = parseInt(match[1], 10)
        if (match[2]) end = parseInt(match[2], 10)
        end = Math.min(end, fileSize - 1)
        status = 206
        headers.set('Content-Range', `bytes ${start}-${end}/${fileSize}`)
      }
    }

    headers.set('Content-Length', String(end - start + 1))

    if (request.method === 'HEAD') {
      return new Response(null, { status, headers })
    }

    const nodeStream = fs.createReadStream(filePath, { start, end })
    // Readable.toWeb propagates a source stream error into the resulting
    // ReadableStream (erroring it, which surfaces as a network/media error
    // to the <audio> element consuming it) - but without this listener too,
    // an unhandled 'error' event on a Node stream is a much noisier failure
    // mode, and we'd have zero visibility into transient I/O errors on long
    // streaming sessions. Logged, not thrown - toWeb already handles the
    // actual propagation.
    nodeStream.on('error', (err) => {
      log.error(`sound:// stream error for ${id} (${filePath}, bytes ${start}-${end})`, err)
    })
    return new Response(Readable.toWeb(nodeStream), { status, headers })
  })
}

// Electron blocks getUserMedia (microphone/camera) by default unless the
// main process explicitly grants it - a real, documented gotcha (see
// library.js's addRecordedSound for the feature this exists for). Grants
// only 'media' (what an audio-only getUserMedia call actually requests) and
// 'clipboard-sanitized-write' (what navigator.clipboard.writeText() requests
// - the Export tab's "Copy log" button, v0.1.187), unconditionally: this is
// trusted first-party renderer code, not arbitrary web content, matching the
// same trust reasoning already applied to autoplayPolicy above. Caught by
// live CDP testing, not by reading the clipboard API docs - writeText()
// resolved to a silently-swallowed rejection with no visible symptom besides
// the button never flipping to "Copied!". Registered on defaultSession
// before the window loads, so it's in place before the renderer could ever
// call either API. Doesn't (and can't) bypass the OS's own privacy toggle -
// if Windows itself has microphone access disabled, getUserMedia still
// rejects; nothing to grant in-app for that case beyond a clear error
// message where the recording is actually started.
function grantMicrophonePermission() {
  const ALLOWED = new Set(['media', 'clipboard-sanitized-write'])
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED.has(permission))
  })
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => ALLOWED.has(permission))
}

// First-open size: the 2.0 desktop layout (library beside the mix), shrunk to
// fit a smaller screen. Read after app ready (screen needs it).
const WINDOW_PREFERRED = { width: 1280, height: 800 }
function windowSize() {
  const area = screen.getPrimaryDisplay().workAreaSize
  return { width: Math.min(WINDOW_PREFERRED.width, area.width), height: Math.min(WINDOW_PREFERRED.height, area.height) }
}

// Dev-only: opens directly on the highest-numbered connected display instead
// of the default (primary, centered) position - the user keeps working
// there (gaming, etc.) while a dev/test session runs, and doesn't want a
// window popping up in the middle of whatever's already on screen there.
// Only applies under `npm run dev` (never a packaged build, where the OS's
// own last-position memory or default centering is exactly what a real user
// expects) and only when more than one display is actually connected - see
// feedback_window_display_placement memory for the full rationale. Computed
// BEFORE window creation (passed as x/y to the BrowserWindow constructor)
// rather than moved after the fact via a separate script, which was the
// prior approach - an after-the-fact move still means the window visibly
// appears on the primary display for a moment first, exactly the
// interruption this exists to avoid, reported directly by the user.
function devWindowPosition() {
  if (app.isPackaged) return {}
  const displays = screen.getAllDisplays()
  if (displays.length < 2) return {}
  const target = displays.reduce((best, d) => (d.bounds.x > best.bounds.x ? d : best))
  const size = windowSize()
  return {
    x: Math.round(target.bounds.x + (target.bounds.width - size.width) / 2),
    y: Math.round(target.bounds.y + (target.bounds.height - size.height) / 2)
  }
}

function createWindow() {
  const win = new BrowserWindow({
    ...windowSize(),
    ...devWindowPosition(),
    // The smallest size every screen is laid out for (owner, 2026-11-16):
    // below it layouts broke. Mixer and Remix go to one column near it.
    minWidth: 560,
    minHeight: 560,
    // Visually distinct from an installed build at a glance - the window
    // title bar is the one thing always visible regardless of what's on
    // screen, and it was too easy to lose track of which instance (a dev
    // session vs. the real installed app) was actually being looked at.
    title: app.isPackaged ? 'Noctívago' : 'Noctívago (Dev)',
    icon: APP_ICON_PATH,
    autoHideMenuBar: true,
    // Our own title bar (owner, 2026-10-01: the Windows default didn't fit
    // the theme). The page draws the icon, name and drag area (.title-bar in
    // main.css); Windows still draws min/max/close over it in our colors, so
    // snap layouts and the system menu keep working. Height must match
    // --title-bar-h in main.css.
    titleBarStyle: 'hidden',
    // Colors = main.css tokens --bg (the title bar) and --text-dim (its text);
    // main can't read CSS, so change them together (owner, 2026-11-17: the
    // old #121212 left the buttons on a darker block than the bar).
    titleBarOverlay: { color: '#19191d', symbolColor: '#a3a09a', height: 48 },
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Lets the Mixer resume playback on launch (see resume-on-open in
      // tabs/mixer/index.js) without Chromium's usual "AudioContext.resume()
      // needs a prior user gesture" autoplay restriction blocking it - this
      // is a trusted first-party app the user explicitly asked to auto-
      // resume, not arbitrary embedded web content.
      autoplayPolicy: 'no-user-gesture-required'
    }
  })

  // Renderer errors (the app and its plugins) go to main.log too: the installed
  // build has no DevTools, so this is the only way to read them afterwards.
  win.webContents.on('console-message', (event) => {
    if (event.level !== 'error') return
    // electron-log echoes main-log lines into the renderer console ("10:16:29.790 › ..."); logging those again would loop.
    if (/^\d\d:\d\d:\d\d\.\d{3} › /.test(event.message)) return
    log.error(`renderer: ${event.message} (${event.sourceId}:${event.lineNumber})`)
  })

  // Settings > Advanced > Troubleshooting: the installed build has no menu, so DevTools opens by this shortcut once the owner turns it on.
  win.webContents.on('before-input-event', (event, input) => {
    if (!isDevToolsShortcut(input) || !getSettings().developerTools) return
    event.preventDefault()
    win.webContents.toggleDevTools()
  })

  // The window only ever shows the app itself: a link that would replace it is stopped.
  win.webContents.on('will-navigate', (event, url) => {
    if (url.split('#')[0] !== win.webContents.getURL().split('#')[0]) event.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    // Only web links and mail: a page from outside (a plugin's README) must not start a program or open a file.
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  // Only intercepts the close when the user has opted into "keep playing in
  // the background" via Settings - otherwise this is a no-op and the window
  // closes/quits exactly like before this feature existed. isAppQuitting()
  // distinguishes a real quit (tray's Quit item, app.quit() from anywhere)
  // from just clicking the window's X button, so there's still a real way
  // to fully exit while the setting is on.
  win.on('close', (event) => {
    if (!isAppQuitting() && getSettings().minimizeToTrayEnabled) {
      event.preventDefault()
      win.hide()
    }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  return win
}

// "Always a preset loaded" (planned 2026-09-12, "presets as primary
// context"): force-creates a "Default" preset if the user has none yet -
// a fresh install, or an existing install upgrading from before presets
// could hold per-sound overrides. Seeds it from whatever's currently
// `included` (pre-migration, that flag lived only on the library entry
// itself, independent of any preset - see library.js) so an existing
// user's in-progress mix becomes the seed of a real preset instead of
// being silently orphaned the moment this invariant starts being enforced.
// A no-op once any preset exists, so this is cheap to call unconditionally
// on every single startup rather than needing a one-time migration flag.
function bootstrapDefaultPreset() {
  const fallbackSounds = listSounds()
    .filter((s) => s.included && s.status !== 'missing')
    .map((s) => ({ soundId: s.id, volume: s.volume, overrides: null }))
  ensureDefaultPreset(fallbackSounds)
}

// Only one copy of the app runs at a time. Launching it again (e.g. the
// pinned taskbar icon while the window sits in the tray) brings the open
// window back instead of starting a second instance.
// isFirstInstance comes from dataGuard.js, which takes the lock before any store opens.
if (!isFirstInstance) app.quit()
else app.on('second-instance', showWindow)

if (isFirstInstance) app.whenReady().then(() => {
  registerSoundProtocol()
  registerPluginProtocol()
  registerFreesoundPreviewProtocol()
  grantMicrophonePermission()
  registerIpcHandlers()
  // Before initAutoUpdate, which overwrites lastRunVersion.
  startPluginMigration()
  migrateLoopClipFormat()
  // Before the window: no sound can be streaming its old WAV yet.
  applyPendingFlacSwaps()
  detectFreesoundSources()
  bootstrapDefaultPreset()
  const win = createWindow()
  reportDataGuard(win)
  initAutoUpdate(win)
  initPluginAutoUpdate(win)
  initPluginDevWatch(win)
  initTray(win)
  initThumbar(win)
  initSleepTimer(win)
  sweepImportSessions()
  sweepCommunityTmp()
  sweepDownloadTmp()
  sweepExportTempDir()
  setTrayEnabled(getSettings().minimizeToTrayEnabled)
  initWatchFolders(win)
  startWatching()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('before-quit', stopWatching)

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// The data guard ran before anything else (dataGuard.js); log what it did
// and, when it had to restore older data or set newer data aside, say so
// once, with the folder that holds the newer copy.
function reportDataGuard(win) {
  const r = getDataGuardResult()
  if (!r) return
  if (r.action === 'error') {
    log.error('Data guard failed', r.error)
    return
  }
  log.info(`Data guard: ${r.action}${r.from ? ` (data last written by ${r.from.version}, schema ${r.from.schema})` : ''}`)
  if (r.action !== 'restore' && r.action !== 'block') return
  const restored = r.action === 'restore'
  dialog
    .showMessageBox(win, {
      type: 'info',
      title: 'Your library was restored',
      // A snapshot of data from before the guard existed has no real version.
      message: !restored
        ? 'Started with an empty library.'
        : r.snapshot.meta.version === '0.0.0'
          ? 'Restored your library as it was before the update.'
          : `Restored your library as it was in version ${r.snapshot.meta.version}.`,
      detail:
        `Version ${r.from.version} saves its data in a way this version can't read. ` +
        (restored ? 'Changes made in that version are not shown here. ' : '') +
        'Nothing was deleted: the newer data is kept in a folder.',
      buttons: ['OK', 'Show folder'],
      defaultId: 0,
      noLink: true
    })
    .then(({ response }) => {
      if (response === 1) shell.openPath(r.asideDir)
    })
    .catch(() => {})
}
