// Runs inside Electron (preset-files.e2e.mjs starts it): the main process's own
// modules on a scratch profile, without the app's window. Prints one JSON line.
import { app, dialog } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

const dir = process.env.NOCTIVAGO_FILES_TEST
app.setPath('userData', dir)
globalThis.__FREESOUND_API_KEY__ = '' // set by the build in the real app
for (const store of ['library', 'presets']) fs.writeFileSync(path.join(dir, `${store}.json`), '{}')

const file = (name, bytes) => {
  const p = path.join(dir, name)
  fs.writeFileSync(p, Buffer.alloc(bytes, name))
  return p
}

app.whenReady().then(async () => {
  const out = {}
  try {
    const library = await import('../../src/main/library.js')
    const presets = await import('../../src/main/presets.js')
    const portable = await import('../../src/main/presetPortable.js')

    const sounds = ['Storm...soft.wav', 'Rain.wav'].map((name, i) => ({
      soundId: library.addSound({ path: file(name, 5_000_000 + i), name, keepCopy: false }).id,
      volume: 0.5
    }))
    const preset = presets.savePreset({ name: 'Files', sounds, groups: [] })
    const target = path.join(dir, 'files.ncvpreset')
    out.exported = await portable.writePortableBundle(portable.buildPortableBundle(preset.id), target)
    const analysis = await portable.prepareImport(target)
    out.fromFile = analysis.sounds.map((s) => s.fromBundle)
    const imported = await portable.finalizeImport(analysis)
    out.sameBytes = imported.preset.sounds.map((s, i) =>
      fs.readFileSync(library.getPlaybackPathForId(s.soundId)).equals(fs.readFileSync(library.getPlaybackPathForId(sounds[i].soundId)))
    )
    out.fromBuffer = (await portable.prepareImport(fs.readFileSync(target))).ok

    // A preset someone tampered with: text where the audio commands expect numbers.
    const bundle = portable.buildPortableBundle(preset.id)
    Object.assign(bundle.manifest.sounds[0], { volume: 900, overrides: { filters: { gainDb: '1,anull' }, playMode: 'loop' } })
    bundle.manifest.sounds[0].settings.filters.eq = [{ type: 'lowpass', freqHz: '900,anull', q: 1 }]
    await portable.writePortableBundle(bundle, target)
    const [odd] = (await portable.prepareImport(target)).sounds
    out.tampered = [odd.volume, odd.overrides, odd.settings.filters.eq, odd.settings.filters.lowpassHz]

    const broken = fs.readFileSync(target)
    broken[broken.length >> 1] ^= 1
    out.broken = (await portable.prepareImport(broken)).error

    const copied = library.addSound({ path: file('mine.wav', 4000), name: 'mine', keepCopy: true })
    library.updateMeta(copied.id, { durationSeconds: 3 })
    fs.renameSync(library.getPlaybackPathForId(copied.id), path.join(dir, 'moved-away.wav'))
    const mine = () => library.listSounds().find((s) => s.id === copied.id)
    out.lost = mine().status
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file('found.wav', 6000)] })
    await library.relink(copied.id)
    out.found = [mine().status, fs.statSync(library.getPlaybackPathForId(copied.id)).size, mine().loopEnd]
  } catch (err) {
    out.error = err.stack
  }
  console.log(`RESULT ${JSON.stringify(out)}`)
  app.exit(0)
})
