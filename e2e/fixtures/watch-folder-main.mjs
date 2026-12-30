// Runs inside Electron (watch-folder.e2e.mjs starts it): the real folder watcher
// and library on a scratch profile, without the app's window. Prints one JSON line.
import { app } from 'electron'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const dir = process.env.NOCTIVAGO_FILES_TEST
app.setPath('userData', path.join(dir, 'profile'))
globalThis.__FREESOUND_API_KEY__ = '' // set by the build in the real app
fs.mkdirSync(path.join(dir, 'profile'), { recursive: true })
for (const store of ['library', 'presets']) fs.writeFileSync(path.join(dir, 'profile', `${store}.json`), '{}')

// Every run gets its own watched folder, beside the ones before it.
const run = path.join(dir, `run-${Date.now()}`)
const watched = path.join(run, 'Watched')
fs.mkdirSync(watched, { recursive: true })
const file = (...at) => {
  const p = path.join(run, ...at)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, Buffer.alloc(5000, 1))
  return p
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (test, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end && !test(); ) await sleep(100)
  return test()
}

// Opened with sharing off, as a program still writing the file does.
function lock(p) {
  const child = spawn('powershell', ['-NoProfile', '-Command',
    `$f = [IO.File]::Open('${p}', 'Open', 'ReadWrite', 'None'); 'locked'; [Console]::In.ReadLine() | Out-Null; $f.Close()`])
  return new Promise((resolve) => child.stdout.once('data', () => resolve(() => child.stdin.end('\n'))))
}

app.whenReady().then(async () => {
  const out = { crashes: [] }
  process.on('uncaughtException', (err) => out.crashes.push(err.code ?? err.message))
  try {
    const library = await import('../../src/main/library.js')
    const watch = await import('../../src/main/watchFolders.js')
    const has = (name) => library.listSounds().find((s) => s.name === name)

    const { entry } = await library.addWatchedFolder(watched, { keepCopy: true, onEntry: watch.watchNewFolder })

    file('Watched', 'dropped.wav')
    out.dropped = Boolean(await until(() => has('dropped')))

    // A whole folder moved in: Windows reports the folder only, not its files.
    file('Rain', 'Heavy', 'roof.wav')
    fs.renameSync(path.join(run, 'Rain'), path.join(watched, 'Rain'))
    out.moved = (await until(() => has('roof')))?.tags ?? null

    // A folder that holds the app's own copies would feed itself.
    const own = path.join(dir, 'profile', 'sounds', 'own-copy.wav')
    fs.writeFileSync(own, Buffer.alloc(5000, 1))
    out.own = (await library.addFolderSounds(path.join(dir, 'profile'), { keepCopy: true })).length

    const busy = file('Watched', 'busy.wav')
    const release = await lock(busy)
    await sleep(4000)
    out.whileBusy = Boolean(has('busy'))
    release()
    out.afterBusy = Boolean(await until(() => has('busy')))

    file('Watched', 'late.wav')
    await sleep(300)
    watch.unwatchFolder(entry.id)
    library.removeWatchedFolder(entry.id)
    await sleep(3000)
    out.afterRemoval = Boolean(has('late'))
  } catch (err) {
    out.error = String(err?.stack ?? err)
  }
  console.log(`RESULT ${JSON.stringify(out)}`)
  app.exit(0)
})
