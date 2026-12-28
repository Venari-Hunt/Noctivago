import { app } from 'electron'
import { autoUpdater, CancellationToken } from 'electron-updater'
import log from 'electron-log/main'
import {
  getSettings,
  setLastRunVersion,
  setUpdateRestart,
  setAutoUpdateEnabled as persistAutoUpdateEnabled,
  setUpdateChannel as persistUpdateChannel,
  setAutoUpdateIntervalSeconds as persistAutoUpdateIntervalSeconds
} from './settings.js'
import { changelogTextBetween } from './changelog.js'
import { isExportInProgress, whenExportIdle } from './exportState.js'
import { isAutoStartPending } from './sleepTimer.js'
import { runCheck as checkPluginUpdates } from './plugins/autoUpdate.js'
import { createUpdateFlow, recheckIntervalMs } from './updateFlow.js'

// __UPDATE_TOKEN__ is a build-time constant (see electron.vite.config.js) -
// empty outside the CI release build. electron-updater's GitHub provider
// reads GH_TOKEN from the environment to authenticate against this private
// repo; there's no config field for it, so it has to be set this way before
// the first check.
if (__UPDATE_TOKEN__) process.env.GH_TOKEN = __UPDATE_TOKEN__

// A packaged app has no visible console, so a failed check used to be
// completely invisible - electron-log writes everything electron-updater
// does (including the raw GitHub request/response) to a file on disk, at
// app.getPath('logs') (main.log) - %APPDATA%\noctivago\logs\main.log on
// Windows (lowercase "noctivago", matching package.json's name field,
// confirmed against where library.js already stores things like loop
// clips - app.name is never overridden to the accented productName
// anywhere in this codebase). `transports.file.level` covers info/warn/
// error; debug would be noisy for normal runs.
log.transports.file.level = 'info'
autoUpdater.logger = log

// Never downloads without asking first - but once the user has said yes to
// that one prompt, the actual install-and-restart happens on its own with
// no second confirmation, per an explicit user request that this shouldn't
// need two separate "are you sure"s.
autoUpdater.autoDownload = false
autoUpdater.autoInstallOnAppQuit = false

// Stable or Nightly. Nightly builds are GitHub pre-releases versioned as the
// next patch with a nightly tag (2.0.1-nightly.20261111.4), published by
// .github/workflows/nightly.yml; Stable builds are normal releases.
// - Nightly: allowPrerelease lets the GitHub provider pick pre-releases.
// - Stable: only /releases/latest (GitHub leaves pre-releases out). While a
//   nightly is installed, allowDowngrade lets that older stable install over
//   it, so choosing Stable really goes back (electron-updater's documented
//   use of allowDowngrade). The saved data is protected by dataGuard.js.
export function isPrereleaseVersion(version) {
  return /-/.test(String(version))
}

function applyUpdateChannel() {
  const nightly = getSettings().updateChannel === 'nightly'
  autoUpdater.allowPrerelease = nightly
  autoUpdater.allowDowngrade = !nightly && isPrereleaseVersion(app.getVersion())
}

// Ambient-sound apps tend to get left running for hours or days at a
// stretch - the original startup-only check meant anyone who doesn't
// happen to restart for some other reason could sit on an old version
// indefinitely without ever learning a new one shipped. Re-checking
// periodically closes that gap without being excessive. Was a hardcoded
// 4-hour constant; now reads getSettings().autoUpdateIntervalSeconds
// (still defaulting to 4 hours - see settings.js) so the Settings menu's
// hh:mm:ss field can actually change it.
let recheckIntervalId = null

// The renderer's Update modal (src/renderer/core/UpdateModal.js) is driven
// entirely by these - it holds no state of its own beyond what the last
// event told it. `mainWindow` is set once in initAutoUpdate; guarded on
// every send since the window can be destroyed on quit.
let mainWindow = null

// Set once at init if the app's version changed since its last run (i.e. an
// update just installed and relaunched us) - the renderer pulls this via
// getWhatsNew() when its Update modal wires up and shows a "What's new"
// screen. null on a normal launch or a first-ever launch.
let whatsNew = null

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

// Found, countdown, download, install: updateFlow.js.
const flow = createUpdateFlow({
  updater: autoUpdater,
  currentVersion: app.getVersion(),
  send,
  log,
  autoInstall: () => getSettings().autoInstallUpdates,
  isExportInProgress,
  whenExportIdle,
  newCancelToken: () => new CancellationToken(),
  // The relaunch continues this session (sleepTimerLaunch.js).
  beforeInstall: () => setUpdateRestart({ autoStartPending: isAutoStartPending() })
})

function startPeriodicChecks() {
  if (recheckIntervalId) return
  recheckIntervalId = setInterval(flow.check, recheckIntervalMs(getSettings().autoUpdateIntervalSeconds))
}

function stopPeriodicChecks() {
  if (!recheckIntervalId) return
  clearInterval(recheckIntervalId)
  recheckIntervalId = null
}

// Compares the running version against the one persisted last run. Only
// treats a change as "just updated" for a packaged build (a dev build's
// version comes from package.json and changes whenever it's bumped for a
// release, which isn't an update the user did). Always persists the current
// version so the next launch has an accurate baseline.
function detectWhatsNew() {
  const previousVersion = getSettings().lastRunVersion
  const currentVersion = app.getVersion()
  setLastRunVersion(currentVersion)
  if (!app.isPackaged) return
  if (!previousVersion || previousVersion === currentVersion) return

  const notes = changelogTextBetween(previousVersion, currentVersion)
  whatsNew = { version: currentVersion, previousVersion, notes: notes || null }
  log.info(`Auto-update: detected update ${previousVersion} -> ${currentVersion}, showing What's new`)
}

export function initAutoUpdate(win) {
  mainWindow = win
  detectWhatsNew()
  applyUpdateChannel()

  // electron-updater only makes sense for an installed, packaged app - it
  // has no meaningful feed to check against a dev build, and would just
  // error on every `npm run dev` startup otherwise. The Update modal still
  // opens in dev (from Settings) - checkForUpdatesNow() below returns
  // { packaged: false } and the modal shows a "only in the installed app"
  // message rather than spinning forever.
  if (!app.isPackaged) return

  log.info(`Auto-update: on, token present: ${Boolean(__UPDATE_TOKEN__)}`)
  if (getSettings().autoUpdateEnabled) {
    flow.check()
    startPeriodicChecks()
  }
}

// Settings menu's "Check for updates" button - runs regardless of the
// autoUpdateEnabled setting, since clicking a button asking to check is
// explicit consent by itself, separate from the standing on/off preference.
// Returns { packaged } so the modal can show the right thing in a dev build
// (where no real check ever runs).
export function checkForUpdatesNow() {
  if (!app.isPackaged) return { packaged: false }
  flow.checkNow()
  return { packaged: true }
}

// Current known update state, for the modal when it's opened directly from
// Settings after a background check already found (or ruled out) an update -
// so it can render that immediately instead of waiting for a fresh check to
// re-emit.
export function getUpdateState() {
  return { ...flow.state(), packaged: app.isPackaged }
}

// The renderer's Update modal calls this once on startup - a non-null result
// means an update just installed and it should show the What's-new screen.
// Consume-once: a renderer reload (only really a thing in dev) shouldn't
// pop the screen again.
export function getWhatsNew() {
  const wn = whatsNew
  whatsNew = null
  return wn
}

// On-demand version of the above, for the Settings menu's "What's new"
// button - always returns the current version's changelog entry (never
// consume-once, works in dev too, no previousVersion since this isn't tied
// to an update that just happened). `notes` is null if this version has no
// CHANGELOG.md section yet.
export function getWhatsNewForCurrentVersion() {
  const version = app.getVersion()
  const text = changelogTextBetween(version, version)
  return { version, previousVersion: null, notes: text.length ? text : null }
}

// The modal's "Download & install" button. Safe to call only after an
// update-available; no-ops in a dev build.
export function downloadUpdateNow() {
  if (!app.isPackaged) return { ok: false, reason: 'not-packaged' }
  flow.download()
  return { ok: true }
}

export function dismissUpdate(version) {
  flow.dismiss(version)
  return { ok: true }
}

// Settings menu's auto-update toggle. Persists regardless of packaged
// state (harmless in dev, and keeps the setting consistent if the same
// userData folder is ever inspected), but only actually starts/stops real
// checks when packaged.
export function setAutoUpdateEnabled(enabled) {
  const settings = persistAutoUpdateEnabled(enabled)
  if (app.isPackaged) {
    if (enabled) {
      flow.check()
      startPeriodicChecks()
    } else {
      stopPeriodicChecks()
      flow.stopCountdown()
    }
  }
  return settings
}

// Restarts the running timer immediately against the new interval, rather
// than waiting for the current interval to elapse once more on the old
// value first - a live change from the Settings field should take effect
// right away, not after one more stale-length wait.
export function setAutoUpdateIntervalSeconds(seconds) {
  const settings = persistAutoUpdateIntervalSeconds(seconds)
  if (app.isPackaged && recheckIntervalId) {
    stopPeriodicChecks()
    startPeriodicChecks()
  }
  return settings
}

// Settings' Update channel. Switching checks right away, so going back to
// Stable offers the stable version (an older one) in the Update modal at
// once instead of at the next periodic check. An update of the other channel
// that was counting down or downloading is called off.
export function setUpdateChannel(channel) {
  const settings = persistUpdateChannel(channel)
  applyUpdateChannel()
  checkPluginUpdates()
  if (app.isPackaged) flow.channelChanged()
  return settings
}
