// Runs inside Electron (add-link.e2e.mjs starts it): sounds added from a link, from a small server on this
// computer, on a scratch profile without the app's window. Prints one JSON line.
import { app } from 'electron'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

const dir = process.env.NOCTIVAGO_FILES_TEST
app.setPath('userData', dir)
globalThis.__FREESOUND_API_KEY__ = '' // set by the build in the real app
for (const store of ['library', 'presets', 'settings']) fs.writeFileSync(path.join(dir, `${store}.json`), '{}')

// One second of quiet noise, 44.1 kHz mono 16-bit; `declared` can promise more than is sent.
function wav(seconds, declared = seconds) {
  const bytes = seconds * 88200, h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + declared * 88200, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(44100, 24); h.writeUInt32LE(88200, 28)
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(declared * 88200, 40)
  return Buffer.concat([h, Buffer.alloc(bytes, 3)])
}

let slowClosed = false
const server = http.createServer((req, res) => {
  if (!req.url.includes('slow')) return res.end(wav(1))
  // A big file on a slow line: a second of sound every 200 ms, for as long as someone listens.
  res.writeHead(200, { 'content-type': 'audio/wav' })
  res.write(wav(1, 3000))
  const timer = setInterval(() => res.write(wav(1).subarray(44)), 200)
  res.on('close', () => { clearInterval(timer); slowClosed = true })
})

app.whenReady().then(async () => {
  const out = {}
  try {
    const library = await import('../../src/main/library.js')
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const at = (name) => `http://127.0.0.1:${server.address().port}/${name}`
    const names = () => library.listSounds().map((s) => s.name)
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

    await library.addSoundFromUrl({ url: at('Chuva%20forte.wav') })
    await library.addSoundFromUrl({ url: at('100%.wav') })
    out.names = names()

    const first = library.addSoundFromUrl({ url: at('slow.wav') }).then(() => 'added', (err) => err.message)
    await sleep(1500)
    out.cancel = library.cancelAddSoundFromUrl()
    // Another link right away: the first must stay cancelled.
    await library.addSoundFromUrl({ url: at('next.wav') })
    out.first = await first
    await sleep(500)
    out.stopped = slowClosed
    out.after = names()
    out.idleCancel = library.cancelAddSoundFromUrl()
    library.sweepDownloadTmp()
    out.left = fs.existsSync(path.join(dir, 'download-tmp'))
  } catch (err) {
    out.error = String(err?.stack ?? err)
  }
  console.log(`RESULT ${JSON.stringify(out)}`)
  app.exit(0)
})
