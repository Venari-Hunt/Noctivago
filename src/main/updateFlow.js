// The app update from "found" to "restarting", without Electron, so the tests
// can drive it: autoUpdate.js hands in electron-updater, the settings and the
// way to reach the Update modal (renderer/core/UpdateModal.js).

// When autoInstallUpdates is on, an available update doesn't download the
// instant it's detected - the modal shows a short countdown first so there's
// a window to hit "Not now". The timer runs here in main, not in the
// renderer, because the window is usually minimized to the tray by then and
// Chromium throttles renderer timers hard in that state - the same reason
// sleepTimer.js keeps its countdown in the main process. The renderer only
// shows a cosmetic tick over the same duration.
export const AUTO_INSTALL_COUNTDOWN_SECONDS = 5

// setInterval holds its delay in 32 bits: anything longer (about 24.8 days)
// runs every millisecond instead.
const LONGEST_INTERVAL_MS = 2 ** 31 - 1
const DEFAULT_INTERVAL_MS = 4 * 60 * 60 * 1000

export function recheckIntervalMs(seconds) {
  const ms = Number(seconds) * 1000
  return ms > 0 ? Math.min(ms, LONGEST_INTERVAL_MS) : DEFAULT_INTERVAL_MS
}

// electron-updater's GitHub provider gives `releaseNotes` as the release
// body string; other providers (and multi-version catch-up) can hand back
// an array of { version, note }. Flatten either into plain display text -
// the modal renders it as-is (textContent, not HTML), so no sanitizing
// needed.
export function normalizeNotes(releaseNotes) {
  if (!releaseNotes) return ''
  if (typeof releaseNotes === 'string') return releaseNotes
  if (Array.isArray(releaseNotes)) {
    return releaseNotes
      .map((n) => (n && n.note ? `${n.version ? `${n.version}\n` : ''}${n.note}` : ''))
      .filter(Boolean)
      .join('\n\n')
  }
  return String(releaseNotes)
}

export function createUpdateFlow({ updater, currentVersion, send, log, autoInstall, isExportInProgress, whenExportIdle, newCancelToken, beforeInstall }) {
  let state = { status: 'idle', currentVersion }

  // Tracks the version the user already clicked "Not now" on, so the
  // periodic re-check doesn't nag them with the same prompt every few hours -
  // only a genuinely newer version (or the next app restart, which resets
  // this) prompts again. A manual check from Settings always surfaces its
  // result regardless of this, since the user explicitly asked.
  let dismissedVersion = null

  // Set right before a check triggered by the Settings menu's "Check for
  // updates" button. The result (found / already current / failed) is then
  // pushed to the in-app Update modal instead of staying silent - a plain
  // background check still says nothing on those two non-events, an
  // explicitly-requested one always shows something.
  let manualCheckPending = false

  // The countdown, download or install under way. Whatever waits (for the
  // countdown, for an export to end) goes on only while its run is the
  // current one, so "Not now" and a channel change stop it at any point.
  let run = null

  const setState = (patch) => (state = { ...state, ...patch, currentVersion })
  // From the download on, a check has nothing to add, and its result would
  // offer again, over the progress, what is already on its way.
  const busy = () => state.status === 'downloading' || state.status === 'downloaded'

  function stop() {
    if (!run) return
    clearTimeout(run.countdown)
    run.token?.cancel()
    run = null
  }

  function startDownload(mine) {
    clearTimeout(mine.countdown)
    mine.token = newCancelToken()
    setState({ status: 'downloading', progress: null })
    send('update:progress', null)
    updater.downloadUpdate(mine.token).catch((err) => {
      log.error('Auto-update download failed', err)
      // Usually the error event has told it by now. It stays silent when this
      // one was handed an earlier download that was just being called off.
      if (run === mine && state.status === 'downloading') failed(err)
    })
  }

  // Past the offer the modal shows a progress bar or "Restarting…", which
  // would otherwise stay there for good.
  function failed(err) {
    stop()
    setState({ status: 'error', errorMessage: String((err && err.message) || err) })
    send('update:error', {
      title: 'Update failed',
      message: 'Could not download and install the update. You can keep using this version. Check your internet connection and try again.'
    })
  }

  updater.on('checking-for-update', () => {
    if (!busy()) setState({ status: 'checking', errorMessage: null })
  })

  updater.on('update-available', (info) => {
    const wasManual = manualCheckPending
    manualCheckPending = false
    if (busy()) return
    const notes = normalizeNotes(info.releaseNotes)
    setState({ status: 'available', version: info.version, notes, releaseDate: info.releaseDate })

    // A background re-check of a version the user already dismissed this run
    // stays quiet; an explicit "Check for updates" from Settings always
    // surfaces, dismissed or not. Applies to the auto-install path too - a
    // "Not now" on the countdown shouldn't just restart it a few hours later.
    if (info.version === dismissedVersion && !wasManual) return

    const offer = { version: info.version, currentVersion, notes, releaseDate: info.releaseDate }

    // Opt-in Settings toggle - still fully automatic, but the modal shows a
    // short countdown before the download starts (see
    // AUTO_INSTALL_COUNTDOWN_SECONDS above) so there's a moment to bail.
    // update-downloaded below installs and restarts with no further prompt.
    if (autoInstall()) {
      log.info(`Auto-update: ${info.version} available, auto-install countdown started (${AUTO_INSTALL_COUNTDOWN_SECONDS}s)`)
      stop()
      const mine = (run = {})
      mine.countdown = setTimeout(() => {
        // A preset export that started during the countdown shouldn't have
        // its window closed out from under it either - wait it out, same
        // guard as the final quitAndInstall step below.
        whenExportIdle(() => {
          if (run !== mine) return
          log.info(`Auto-update: countdown elapsed, downloading ${info.version}`)
          startDownload(mine)
        })
      }, AUTO_INSTALL_COUNTDOWN_SECONDS * 1000)
      offer.autoCountdownSeconds = AUTO_INSTALL_COUNTDOWN_SECONDS
    }
    send('update:available', offer)
  })

  updater.on('download-progress', (p) => {
    if (state.status !== 'downloading') return
    setState({
      progress: { percent: p.percent, bytesPerSecond: p.bytesPerSecond, transferred: p.transferred, total: p.total }
    })
    send('update:progress', state.progress)
  })

  // No second confirmation here on purpose - the one Download click in the
  // modal is the only consent needed; once that's given, install-and-restart
  // just happens. A short delay lets the modal paint its "restarting to
  // install" state first. quitAndInstall()'s two args matter: isSilent=true
  // skips the NSIS installer's own wizard window and isForceRunAfter=true
  // relaunches the app once the silent install finishes.
  updater.on('update-downloaded', (info) => {
    if (state.status !== 'downloading') return // called off while its last bytes came in
    const mine = run
    const downloaded = (waiting) => {
      setState({ status: 'downloaded', version: info.version, waiting })
      send('update:downloaded', { version: info.version, waiting })
    }
    if (isExportInProgress()) downloaded(true)
    // Never quit-and-restart out from under a running export - direct
    // owner instruction, flagged as taking precedence over anything. Guarded
    // twice: once before the paint delay starts, once right before the
    // actual quitAndInstall call, since an export could start in that
    // 1.5s window too.
    whenExportIdle(() => {
      if (run !== mine) return
      downloaded(false)
      log.info(`Auto-update: ${info.version} downloaded, installing and restarting now`)
      setTimeout(() => {
        if (run === mine && isExportInProgress()) downloaded(true)
        whenExportIdle(() => {
          if (run !== mine) return
          beforeInstall()
          updater.quitAndInstall(true, true)
        })
      }, 1500)
    })
  })

  updater.on('update-not-available', (info) => {
    log.info(`Auto-update: no update available (latest published is ${info.version})`)
    const wasManual = manualCheckPending
    manualCheckPending = false
    if (busy()) return
    setState({ status: 'not-available' })
    if (wasManual) send('update:not-available', { currentVersion })
  })

  updater.on('error', (err) => {
    log.error('Auto-update failed', err)
    const wasManual = manualCheckPending
    manualCheckPending = false
    if (busy()) {
      failed(err)
      return
    }
    // Never surfaced for a background check - a failed check (offline,
    // rate-limited, misconfigured token) should be invisible, not an
    // interruption. A manual check is the one exception.
    setState({ status: 'error', errorMessage: String((err && err.message) || err) })
    if (wasManual) {
      send('update:error', {
        message: 'Could not check for updates. Check your internet connection and try again later.'
      })
    }
  })

  function check() {
    if (busy()) return
    // Owner instruction, flagged as taking precedence over anything: the
    // update cycle shouldn't even start while a preset export is baking. A
    // manual "Check for updates" click (Settings) is deliberate user action
    // and still goes through - only the periodic background check defers,
    // since the actual close-the-app risk (quitAndInstall) is guarded
    // separately above regardless of how the check was triggered.
    if (isExportInProgress() && !manualCheckPending) {
      log.info('Auto-update: skipping check - a preset export is running')
      return
    }
    log.info(`Auto-update: checking (current version ${currentVersion})`)
    updater.checkForUpdates().catch((err) => log.error('Auto-update check failed', err))
  }

  return {
    check,
    state: () => state,

    // The modal then asks for the state, and shows a download that is under
    // way instead of a check.
    checkNow() {
      if (busy()) return
      manualCheckPending = true
      setState({ status: 'checking', errorMessage: null })
      check()
    },

    // The modal's "Download & install" button, also pressed during the
    // auto-install countdown. Safe to call only after an update-available.
    download() {
      if (busy()) return
      stop()
      startDownload((run = {}))
    },

    // The modal's "Not now" / close-while-an-update-is-offered path - records
    // the version so the periodic re-check won't reopen the modal for the same
    // one (reset on next app start, or superseded by a newer version).
    // Also stops a countdown, or the download it has just begun.
    dismiss(version) {
      stop()
      if (version) dismissedVersion = version
      setState({ status: 'idle' })
    },

    stopCountdown() {
      if (!busy()) stop()
    },

    // What was offered, or is coming in, is from the other channel.
    channelChanged() {
      stop()
      dismissedVersion = null
      setState({ status: 'idle' })
      this.checkNow()
    }
  }
}
