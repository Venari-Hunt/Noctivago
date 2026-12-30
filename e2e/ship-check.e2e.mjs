import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { launchApp } from './launch.mjs'
const DIR = process.env.CHECK_DIR
const wav = (name, div, s) => {
  const f = path.join(DIR, name + '.wav'), n = 22050 * s, b = Buffer.alloc(44 + n * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(22050, 24); b.writeUInt32LE(44100, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34)
  b.write('data', 36); b.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / div) * 5000), 44 + i * 2)
  fs.writeFileSync(f, b); return f
}
let app, page, a, b
const run = (over) => page.evaluate((o) => window.noctivago.export.run(o).catch((e) => ({ ok: false, thrown: String(e) })), { sounds: [{ soundId: a.id, name: 'A', playMode: 'loop', loopStart: 0, loopEnd: 3, filters: {}, volume: 0.7, events: [] }], durationSeconds: 4, format: 'mp3', wholeMixFilters: null, groups: [], fadeInSeconds: 0, fadeOutSeconds: 0, ...over })
before(async () => {
  fs.mkdirSync(path.join(DIR, 'out'), { recursive: true })
  const fa = wav('a', 9, 3), fb = wav('b', 20, 3)
  app = await launchApp(); page = app.page
  ;[a, b] = await page.evaluate(async ([x, y]) => [await window.noctivago.library.addSound({ path: x, name: 'A', keepCopy: true }), await window.noctivago.library.addSound({ path: y, name: 'B', keepCopy: true })], [fa, fb])
})
after(() => app?.close())
test('a good export replaces the old file and leaves nothing else', async () => {
  const out = path.join(DIR, 'out', 'mix.mp3'); fs.writeFileSync(out, 'OLD')
  const r = await run({ outputPath: out })
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.audioPath, out)
  assert.ok(fs.statSync(out).size > 5000)
  assert.deepEqual(fs.readdirSync(path.join(DIR, 'out')), ['mix.mp3'])
})
test('a failed export leaves the old file as it was', async () => {
  const out = path.join(DIR, 'out', 'bad.mp3'); fs.writeFileSync(out, 'OLD')
  const r = await run({ outputPath: out, format: 'no-such-format', durationSeconds: -5 })
  assert.equal(r.ok, false, JSON.stringify(r))
  assert.equal(fs.readFileSync(out, 'utf8'), 'OLD')
  assert.ok(!fs.readdirSync(path.join(DIR, 'out')).some((f) => f.startsWith('.unfinished')))
})
test('a composite with a missing layer stops and names it', async () => {
  const two = await page.evaluate((m) => window.noctivago.composite.create({ name: 'W', members: m }), [{ soundId: a.id }, { soundId: b.id }])
  assert.equal(two.ok, true, JSON.stringify(two))
  const gone = await page.evaluate((m) => window.noctivago.composite.create({ name: 'W2', members: m }), [{ soundId: a.id }, { soundId: b.id }, { soundId: 'nope', name: 'Thunder' }])
  assert.deepEqual([gone.ok, gone.error], [false, '"Thunder" is missing. Pick another sound for that layer, or take it out.'])
})
