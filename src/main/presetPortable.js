import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import * as library from './library.js'
import { listPresets, savePreset } from './presets.js'
import {
  createZip, writeZipFile, looksLikeZip, bufferSource, openFileSource, readZipIndex, readZipEntry, extractZipEntry, MAX_ZIP_BYTES
} from './zip.js'
import { isFreesoundAvailable, getPreviewUrl } from './freesound/client.js'
import { VOLUME_MAX_GAIN } from '../shared/constants.js'
import { cleanSettings, remapGroups, isFreesoundSource, pickOverridable } from './presetPortableCore.js'

// Portable preset files (.ncvpreset) - a preset plus everything needed to
// reproduce it on another machine.
//
//   formatVersion 1: raw JSON, config only. An imported preset lists any
//                    sound whose file isn't in the library and lets the user
//                    locate it (Phase 1, shipped v0.1.93).
//   formatVersion 2: a ZIP (src/main/zip.js) containing `preset.json` (the
//                    same manifest) plus `audio/<file>` for every sound whose
//                    audio was available at export time - so import can pull
//                    those in automatically (Phase 2).
//
// Additive manifest fields (v0.1.219, community presets; older apps ignore
// them):
//   sounds[].overrides  the preset's own per-sound override bag (presets.js)
//   sounds[].source     the library entry's `source` (Freesound attribution).
//                       With `skipFreesoundAudio` a Freesound sound ships
//                       without its audio and is re-downloaded by id.
//   groups[]            Sound Groups, members as indexes into sounds[].
//
// A local preset is only { soundId, volume } (see presets.js); the per-sound
// DSP settings (trim/filters/EQ/playMode/…) live on the library entry. The
// portable form carries a copy of those settings so a freshly-imported sound
// comes in sounding as intended; a sound already in the library is used
// exactly as the user has it (matching how loading a local preset behaves).

export const PORTABLE_FORMAT = 'noctivago-preset'
export const PORTABLE_VERSION = 2
const MANIFEST_NAME = 'preset.json'
const AUDIO_DIR = 'audio'

// Guards against a hostile bundle on import. The size limits are for
// compressed entries, which can grow without end when unpacked. The app stores
// audio as it is, and that takes no more room out of the file than in it, so
// every preset the app can export it can also import (they used to stop at
// 512 MB a sound and 1 GB in all, on import only).
const MAX_INFLATED_BYTES = 1024 * 1024 * 1024 // 1 GB total
const MAX_INFLATED_ENTRY_BYTES = 512 * 1024 * 1024
const MAX_MANIFEST_BYTES = 64 * 1024 * 1024
const MAX_ENTRIES = 2000

function portableSettingsFor(entry) {
  const settings = {}
  for (const key of library.IMPORTED_SETTINGS_KEYS) {
    if (entry[key] !== undefined) settings[key] = entry[key]
  }
  if (Array.isArray(entry.tags) && entry.tags.length > 0) settings.tags = entry.tags
  return settings
}

// Builds { manifest, files } for one saved preset: the manifest object plus
// the list of on-disk audio files to pack into the bundle. Sounds whose
// soundId no longer resolves are dropped; sounds whose audio file is missing
// on disk are kept in the manifest but contribute no file (they'll show as
// "needs file" on import). Returns null if the preset id is unknown.
//
// skipFreesoundAudio (community uploads): a sound imported from Freesound
// contributes no file - the recipient re-downloads it by id instead.
export function buildPortableBundle(presetId, { skipFreesoundAudio = false } = {}) {
  const preset = listPresets().find((p) => p.id === presetId)
  if (!preset) return null

  const byId = new Map(library.listSounds().map((s) => [s.id, s]))
  const usedNames = new Set()
  const portableSounds = []
  const files = []
  const indexBySoundId = new Map()

  for (const item of preset.sounds) {
    const entry = byId.get(item.soundId)
    if (!entry) continue

    const source = entry.source ?? null
    const refetchable = skipFreesoundAudio && isFreesoundSource(source)
    const sourcePath = refetchable ? null : library.getPlaybackPathForId(entry.id)
    let bundleName = null
    if (sourcePath) {
      // Name the bundled file after the sound's *original* file where we know
      // it (a `copied` sound's on-disk name is an opaque `<id>.ext`), so the
      // zip's contents are readable and `bundleName` matches `fileName`.
      const ext = path.extname(sourcePath)
      const originalBase = path.basename(entry.originalPath || '', path.extname(entry.originalPath || ''))
      const base = `${originalBase || entry.name || 'sound'}${ext}`
      let candidate = base
      let i = 1
      while (usedNames.has(candidate.toLowerCase())) {
        candidate = `${path.basename(base, ext)} (${i})${ext}`
        i += 1
      }
      usedNames.add(candidate.toLowerCase())
      bundleName = candidate
      files.push({ zipName: `${AUDIO_DIR}/${candidate}`, sourcePath, soundIndex: portableSounds.length })
    }

    indexBySoundId.set(entry.id, portableSounds.length)
    portableSounds.push({
      name: entry.name,
      fileName: path.basename(entry.originalPath || ''),
      bundleName,
      fileSizeBytes: entry.fileSizeBytes ?? null,
      durationSeconds: entry.durationSeconds ?? null,
      volume: item.volume ?? entry.volume ?? 0.7,
      settings: portableSettingsFor(entry),
      overrides: item.overrides ?? null,
      source
    })
  }

  const groups = (preset.groups ?? [])
    .map((g) => ({
      name: g.name,
      filters: g.filters ?? null,
      soundIndexes: (g.soundIds ?? []).map((id) => indexBySoundId.get(id)).filter((i) => i !== undefined)
    }))
    .filter((g) => g.soundIndexes.length > 0)

  const manifest = {
    format: PORTABLE_FORMAT,
    formatVersion: files.length > 0 ? 2 : 1,
    exportedAt: new Date().toISOString(),
    appVersion: app.getVersion(),
    name: preset.name,
    // Preset Remix's whole-mix processing (HP/LP/Gain/fade/EQ) - owner
    // inbox request, v0.1.114 follow-up: "add the preset mix on the
    // exported noctivago file." null when the preset has none (matches
    // presets.js's own normalizeWholeMix truthiness convention).
    wholeMix: preset.wholeMix ?? null,
    groups,
    sounds: portableSounds
  }
  return { manifest, files }
}

// Packs a bundle into a zip Buffer. `files[].data` (already-loaded bytes,
// e.g. a community upload's transcoded audio) wins over `sourcePath`.
export function packPortableBundle({ manifest, files }) {
  const entries = [{ name: MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') }]
  let totalBytes = 0
  for (const f of files) {
    const data = f.data ?? fs.readFileSync(f.sourcePath)
    totalBytes += data.length
    entries.push({ name: f.zipName, data })
  }
  return { buffer: createZip(entries), totalBytes }
}

// Why this bundle cannot become one file, or null. Asked before the save
// dialog, so nobody picks a name for a file that will not be written.
export function bundleSizeError({ files }) {
  const bytes = files.reduce((sum, f) => sum + (f.data?.length ?? fs.statSync(f.sourcePath).size), 0)
  if (bytes < MAX_ZIP_BYTES - MAX_MANIFEST_BYTES) return null
  return `This preset has ${(bytes / 1024 ** 3).toFixed(1)} GB of audio, and a preset file holds up to 4 GB.`
}

// Writes the bundle to outputPath. Always a zip now (even config-only - one
// file inside); Phase-1 raw-JSON files still import fine (see below).
export async function writePortableBundle({ manifest, files }, outputPath) {
  await writeZipFile(outputPath, [
    { name: MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    ...files.map((f) => ({ name: f.zipName, data: f.data, path: f.sourcePath }))
  ])
  const totalBytes = files.reduce((sum, f) => sum + (f.data?.length ?? fs.statSync(f.sourcePath).size), 0)
  return { soundCount: manifest.sounds.length, audioCount: files.length, totalBytes }
}

// Only honours entries directly inside `audio/` with a known audio extension
// and no path trickery - everything else in the archive is ignored. Dots inside
// a name are fine ("Storm...soft.wav"): without a slash they lead nowhere.
function sanitizeAudioEntryName(entryName) {
  const norm = String(entryName).replace(/\\/g, '/')
  if (!norm.startsWith(`${AUDIO_DIR}/`)) return null
  const rest = norm.slice(AUDIO_DIR.length + 1)
  if (!rest || rest.includes('/')) return null
  if (/[:*?"<>|]/.test(rest)) return null
  const ext = path.extname(rest).slice(1).toLowerCase()
  if (!library.AUDIO_EXTENSIONS.includes(ext)) return null
  return rest
}

// Reads a .ncvpreset (a zip.js source). Returns { ok, manifest, bundle } where
// `bundle` is a Map<lowercased-name, {name, entry}> for a zip (entry = where
// its audio is in the source), or null for a Phase-1 raw-JSON file.
function readPortablePreset(source) {
  if (looksLikeZip(source.read(0, 4))) {
    const corrupt = { ok: false, error: 'That preset file is corrupt or not a valid Noctívago preset.' }
    let entries
    try {
      entries = readZipIndex(source)
    } catch {
      return corrupt
    }
    if (entries.length > MAX_ENTRIES) {
      return { ok: false, error: 'That preset file has too many files inside it.' }
    }
    let inflated = 0
    let stored = 0
    for (const e of entries) {
      if (e.method === 0) stored += e.size
      else inflated += e.size
      if ((e.method !== 0 && e.size > MAX_INFLATED_ENTRY_BYTES) || inflated > MAX_INFLATED_BYTES) {
        return { ok: false, error: 'That preset file is too large to import.' }
      }
    }
    // More stored audio than the file is long: entries that share their bytes.
    if (stored > source.size) return corrupt

    const manifestEntry = entries.find((e) => e.name === MANIFEST_NAME || e.name === `./${MANIFEST_NAME}`)
    if (!manifestEntry) return { ok: false, error: "That file isn't a Noctívago preset." }
    if (manifestEntry.size > MAX_MANIFEST_BYTES) return corrupt
    let manifest
    try {
      manifest = JSON.parse(stripBom(readZipEntry(source, manifestEntry).toString('utf8')))
    } catch {
      return { ok: false, error: 'That preset file is corrupt.' }
    }

    const bundle = new Map()
    for (const e of entries) {
      if (e === manifestEntry) continue
      const safe = sanitizeAudioEntryName(e.name)
      if (safe) bundle.set(safe.toLowerCase(), { name: safe, entry: e })
    }
    return { ok: true, manifest, bundle }
  }

  let manifest
  try {
    if (source.size > MAX_MANIFEST_BYTES) throw new Error('Not a preset')
    manifest = JSON.parse(stripBom(source.read(0, source.size).toString('utf8')))
  } catch {
    return { ok: false, error: "That file couldn't be read as a preset." }
  }
  return { ok: true, manifest, bundle: null }
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

// Case-insensitive basename match against the current library, preferring an
// entry whose display name also matches.
function matchExistingSound(portableSound, librarySounds) {
  const wantFile = String(portableSound.fileName || '').toLowerCase()
  if (!wantFile) return null
  const candidates = librarySounds.filter(
    (s) => path.basename(s.originalPath || '').toLowerCase() === wantFile
  )
  if (candidates.length === 0) return null
  return candidates.find((s) => s.name === portableSound.name) ?? candidates[0]
}

function matchFreesoundSound(source, librarySounds) {
  const want = Number(source.freesoundId)
  return librarySounds.find((e) => isFreesoundSource(e.source) && Number(e.source.freesoundId) === want) ?? null
}

// Validates a parsed manifest and annotates each sound with how it will be
// resolved: matched to an existing library entry, available from the bundle,
// re-downloadable from Freesound, or needs the user to locate the file.
export function analyzePortablePreset(manifest, bundle = null) {
  if (!manifest || manifest.format !== PORTABLE_FORMAT || !Array.isArray(manifest.sounds)) {
    return { ok: false, error: "That file isn't a Noctívago preset." }
  }
  if (typeof manifest.formatVersion === 'number' && manifest.formatVersion > PORTABLE_VERSION) {
    return {
      ok: false,
      error: 'This preset was made with a newer version of Noctívago. Update the app and try again.'
    }
  }

  const librarySounds = library.listSounds()
  const freesoundReady = isFreesoundAvailable()
  const sounds = manifest.sounds.map((s) => {
    // When the bundle carries this sound's audio, use it - it comes with the
    // sender's exact per-sound settings (trim/filters/EQ/play mode/volume).
    // A basename match against the recipient's own library is NOT good enough
    // here: two unrelated sounds can share a filename ("rain.mp3"), and
    // silently substituting the recipient's own unconfigured copy is exactly
    // the "imported preset plays everything on loop, loudly" bug. Only fall
    // back to matching when the audio isn't in the file (a Phase-1 config-only
    // .ncvpreset, or a sound whose file was missing when the sender exported).
    const bundleKey = String(s.bundleName || s.fileName || '').toLowerCase()
    const fromBundle = Boolean(bundle && bundleKey && bundle.has(bundleKey))
    const source = isFreesoundSource(s.source) ? s.source : null
    const settings = cleanSettings(s.settings && typeof s.settings === 'object' ? s.settings : {})
    // The exact same Freesound sound already in the library is a safe match
    // (unlike a filename match). The sender's settings then ride along as
    // preset overrides, so the recipient's own copy stays untouched.
    const freesoundMatch = fromBundle || !source ? null : matchFreesoundSound(source, librarySounds)
    const match = fromBundle ? null : freesoundMatch ?? matchExistingSound(s, librarySounds)
    let overrides = s.overrides && typeof s.overrides === 'object' ? cleanSettings(s.overrides) : null
    if (freesoundMatch) overrides = { ...pickOverridable(settings), ...(overrides ?? {}) }
    return {
      name: s.name ?? '(unnamed)',
      fileName: s.fileName ?? '',
      bundleName: s.bundleName ?? null,
      fileSizeBytes: s.fileSizeBytes ?? null,
      durationSeconds: s.durationSeconds ?? null,
      volume: typeof s.volume === 'number' ? Math.min(VOLUME_MAX_GAIN, Math.max(0, s.volume)) : 0.7,
      settings,
      overrides,
      source,
      matchedSoundId: match ? match.id : null,
      matchedName: match ? match.name : null,
      fromBundle,
      fromFreesound: Boolean(!fromBundle && !match && source && freesoundReady)
    }
  })

  return {
    ok: true,
    name: manifest.name ?? 'Imported preset',
    appVersion: manifest.appVersion ?? null,
    // Absent entirely on a Phase-1 file predating this field, or an older
    // export from before Preset Remix existed - null either way, same as a
    // preset that just never had whole-mix settings.
    wholeMix: manifest.wholeMix ?? null,
    groups: Array.isArray(manifest.groups) ? manifest.groups : [],
    sounds
  }
}

// Adds a located audio file (or reuses an existing library entry if that
// exact file is already registered) and applies the portable settings.
export function importLocatedSound(filePath, portableSound, { keepCopy = false } = {}) {
  const existing = library.findSoundByOriginalPath(filePath)
  if (existing) return { soundId: existing.id, reused: true }

  const entry = library.addSound({
    path: filePath,
    name: portableSound?.name || path.parse(filePath).name,
    keepCopy,
    source: isFreesoundSource(portableSound?.source) ? portableSound.source : null
  })
  library.applyImportedSettings(entry.id, portableSound?.settings || {})
  // The preset carries the per-sound mix volume separately from the shaping
  // settings; seed the fresh entry with it so it also sounds right when
  // played on its own, not only when this exact preset is loaded.
  if (typeof portableSound?.volume === 'number') {
    library.updateVolume(entry.id, portableSound.volume)
  }
  return { soundId: entry.id, reused: false }
}

// Re-downloads a Freesound sound a preset listed without its audio, then
// applies the sender's settings like any other freshly-added sound.
async function importFreesoundSound(portableSound) {
  const { source } = portableSound
  const freesoundId = Number(source.freesoundId)
  const previewUrl = await getPreviewUrl(freesoundId)
  const entry = await library.addSoundFromFreesound({
    freesoundId,
    name: portableSound.name,
    username: source.username ?? null,
    license: source.license ?? null,
    pageUrl: source.pageUrl ?? `https://freesound.org/s/${freesoundId}/`,
    previewUrl,
    description: source.description,
    tags: source.tags
  })
  library.applyImportedSettings(entry.id, portableSound.settings || {})
  if (typeof portableSound.volume === 'number') library.updateVolume(entry.id, portableSound.volume)
  return entry.id
}

// --- bundle import sessions ------------------------------------------------
// A zip's audio is extracted to a temp dir when the import dialog opens, kept
// keyed by a session id, and cleaned up when the dialog is confirmed or
// cancelled (plus a blunt sweep on startup, since a session never outlives
// the app).

const importSessions = new Map()

function importTmpRoot() {
  return path.join(app.getPath('userData'), 'preset-import-tmp')
}

async function stashImportBundle(source, bundle) {
  const id = crypto.randomUUID()
  const dir = path.join(importTmpRoot(), id)
  fs.mkdirSync(dir, { recursive: true })
  importSessions.set(id, dir)
  try {
    for (const { name, entry } of bundle.values()) {
      await extractZipEntry(source, entry, path.join(dir, path.basename(name)))
    }
  } catch (err) {
    clearImportSession(id)
    throw err
  }
  return id
}

function importSessionFile(id, name) {
  const dir = importSessions.get(id)
  if (!dir || !name) return null
  const p = path.join(dir, path.basename(name))
  return fs.existsSync(p) ? p : null
}

export function clearImportSession(id) {
  const dir = importSessions.get(id)
  if (!dir) return
  fs.rmSync(dir, { recursive: true, force: true })
  importSessions.delete(id)
}

export function sweepImportSessions() {
  try {
    fs.rmSync(importTmpRoot(), { recursive: true, force: true })
  } catch {
    // best-effort
  }
}

// Reads a preset (a local pick's path, or a community download's Buffer),
// analyzes it and stashes its audio - the shared tail of every import.
export async function prepareImport(input) {
  const source = Buffer.isBuffer(input) ? bufferSource(input) : openFileSource(input)
  try {
    return await prepareImportFrom(source)
  } finally {
    source.close?.()
  }
}

async function prepareImportFrom(source) {
  const read = readPortablePreset(source)
  if (!read.ok) return read

  const analysis = analyzePortablePreset(read.manifest, read.bundle)
  if (!analysis.ok) return analysis

  let importSessionId = null
  if (read.bundle && read.bundle.size > 0) {
    try {
      importSessionId = await stashImportBundle(source, read.bundle)
    } catch (err) {
      return { ok: false, error: `Could not unpack that preset: ${err.message}` }
    }
  }
  return { ...analysis, importSessionId }
}

// "Create preset" from the import dialog. Resolves every sound (existing
// match, the user's manual Locate, the bundle, or a Freesound re-download),
// saves the preset with its overrides and Sound Groups, and tears down the
// temp session.
export async function finalizeImport({ importSessionId, name, sounds, wholeMix, groups }) {
  const resolved = []
  const soundIdByIndex = new Map()
  let failedCount = 0
  try {
    for (const [index, s] of (sounds || []).entries()) {
      let soundId = s.matchedSoundId ?? null
      try {
        if (!soundId && s.fromBundle && importSessionId) {
          const bundledPath = importSessionFile(importSessionId, s.bundleName || s.fileName)
          if (bundledPath) {
            soundId = importLocatedSound(bundledPath, s, { keepCopy: true }).soundId
          }
        }
        if (!soundId && s.fromFreesound && isFreesoundSource(s.source)) {
          soundId = await importFreesoundSound(s)
        }
      } catch {
        soundId = null
      }
      if (!soundId) {
        failedCount += 1
        continue
      }
      soundIdByIndex.set(index, soundId)
      resolved.push({ soundId, volume: s.volume, overrides: s.overrides ?? null })
    }
  } finally {
    if (importSessionId) clearImportSession(importSessionId)
  }

  if (resolved.length === 0) return { ok: false, error: 'None of the sounds could be added.' }
  const preset = savePreset({
    name: name || 'Imported preset',
    sounds: resolved,
    wholeMix: wholeMix ?? null,
    groups: remapGroups(groups, soundIdByIndex)
  })
  return { ok: true, preset, soundCount: resolved.length, failedCount }
}
