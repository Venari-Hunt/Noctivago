import fs from 'node:fs'
import path from 'node:path'
import * as library from './library.js'
import { tagsForWatchedFile } from './watchFolderTags.js'
import { walkFilesRecursive } from './folderWalk.js'
import log from 'electron-log/main'

const watchers = new Map() // folder id -> fs.FSWatcher
const pendingTimers = new Map() // absolute file path -> timeout id
const STABLE_CHECK_MS = 800

let mainWindow = null

export function initWatchFolders(win) {
  mainWindow = win
}

function notifyLibraryChanged() {
  mainWindow?.webContents.send('library:changed')
}

function isAudioFile(fileName) {
  return library.AUDIO_EXTENSIONS.includes(path.extname(fileName).slice(1).toLowerCase())
}

// fs.watch fires as soon as a file appears in the folder, which for a large
// audio file being copied in is often mid-write - waits for the file's size
// to stop changing across two checks, spaced apart, before importing it,
// rather than risking an import of a truncated/partial file.
function scheduleStabilityCheck(folderEntry, filePath, tags) {
  clearTimeout(pendingTimers.get(filePath))
  pendingTimers.set(
    filePath,
    setTimeout(() => checkStable(folderEntry, filePath, tags), STABLE_CHECK_MS)
  )
}

// An empty file, or one that cannot be read, is not done yet (a copy or
// download that has created it but not written to it, a recorder that still
// holds it); look again, up to about four minutes after it last grew.
const MAX_NOT_READY_CHECKS = 150
const notReadyChecks = new Map()

// False once it has waited long enough.
function lookAgain(folderEntry, filePath, tags) {
  const tries = (notReadyChecks.get(filePath) ?? 0) + 1
  if (tries >= MAX_NOT_READY_CHECKS) {
    notReadyChecks.delete(filePath)
    return false
  }
  notReadyChecks.set(filePath, tries)
  scheduleStabilityCheck(folderEntry, filePath, tags)
  return true
}

function checkStable(folderEntry, filePath, tags) {
  pendingTimers.delete(filePath)
  fs.stat(filePath, (err, statsBefore) => {
    if (err) return // deleted/renamed away before this fired
    setTimeout(() => {
      fs.stat(filePath, (err2, statsAfter) => {
        if (err2) return
        if (!watchers.has(folderEntry.id)) return // no longer watched
        if (statsAfter.size !== statsBefore.size) {
          notReadyChecks.delete(filePath)
          scheduleStabilityCheck(folderEntry, filePath, tags) // still growing, wait again
          return
        }
        if (statsAfter.size === 0) {
          lookAgain(folderEntry, filePath, tags)
          return
        }
        try {
          const sound = library.importIfNew(filePath, folderEntry.keepCopy, tags)
          notReadyChecks.delete(filePath)
          if (sound) notifyLibraryChanged()
        } catch (err3) {
          if (!lookAgain(folderEntry, filePath, tags)) log.error(`Watched folder: could not add ${filePath}`, err3)
        }
      })
    }, STABLE_CHECK_MS)
  })
}

// Recursive (v0.1.198, see library.js's scanWatchedFolder/tagsForWatchedFile
// for the matching initial-scan half and the tagging rule itself) - `{
// recursive: true }` is well-supported on Windows (the only platform this
// app targets), where the callback's second argument is the changed file's
// path *relative to the watched root* rather than a bare filename whenever
// it's inside a subfolder, which is exactly what's needed both to find the
// file (joined back onto the root) and to derive its tags (every path
// segment before the filename).
function watchFolder(folderEntry) {
  if (watchers.has(folderEntry.id)) return
  const check = (filePath) => {
    if (!isAudioFile(filePath)) return
    scheduleStabilityCheck(folderEntry, filePath, tagsForWatchedFile(folderEntry.path, path.dirname(filePath)))
  }
  // A path that is not a folder has nothing to walk.
  const checkAllIn = (dirPath) => walkFilesRecursive(dirPath, (dirent, dir) => check(path.join(dir, dirent.name)))
  try {
    const watcher = fs.watch(folderEntry.path, { recursive: true }, (eventType, relativePath) => {
      // No name: too many changes at once for Windows to list them.
      if (!relativePath) return void checkAllIn(folderEntry.path)
      const changed = path.join(folderEntry.path, relativePath)
      check(changed)
      // A folder moved in whole is one event, for the folder only.
      if (eventType === 'rename' && !isAudioFile(changed)) checkAllIn(changed)
    })
    watcher.on('error', () => stopWatchingFolder(folderEntry.id))
    watchers.set(folderEntry.id, watcher)
  } catch {
    // Folder missing/inaccessible right now - library.listWatchedFolders()
    // already reflects this via its 'missing' status; nothing more to do
    // until the user removes it or the app restarts and rescans.
  }
}

function stopWatchingFolder(id) {
  const watcher = watchers.get(id)
  if (watcher) {
    watcher.close()
    watchers.delete(id)
  }
}

// Called once at app startup: rescans every watched folder (covers files
// dropped in while the app was closed, since fs.watch only reports changes
// while actively running). Live watching starts first, so a file that arrives
// during a long scan is not missed; importIfNew adds a file only once.
export async function startWatching() {
  let anyAdded = false
  for (const entry of library.listWatchedFolders()) {
    if (entry.status === 'ok') watchFolder(entry)
    if ((await library.scanWatchedFolder(entry)).length > 0) anyAdded = true
  }
  if (anyAdded) notifyLibraryChanged()
}

export function watchNewFolder(entry) {
  watchFolder(entry)
}

export function unwatchFolder(id) {
  stopWatchingFolder(id)
}

export function stopWatching() {
  for (const id of [...watchers.keys()]) stopWatchingFolder(id)
}
