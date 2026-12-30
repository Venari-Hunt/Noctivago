import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stageExport } from '../src/main/exportStaging.js'

let root
let out
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'noct-staging-'))
  out = path.join(root, 'Rain', 'Rain - 1h.flac')
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

const read = (p) => fs.readFileSync(p, 'utf8')
const earlier = () => {
  fs.mkdirSync(path.dirname(out), { recursive: true })
  fs.writeFileSync(out, 'earlier export')
}

test('a finished export lands in place and its folder goes', async () => {
  const staged = stageExport(out)
  fs.writeFileSync(staged.outputPath, 'new')
  const placed = await staged.commit()
  assert.equal(placed.get(staged.outputPath), out)
  assert.equal(read(out), 'new')
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ['Rain - 1h.flac'])
})

test('a cancelled export leaves the earlier one alone', () => {
  earlier()
  const staged = stageExport(out)
  fs.writeFileSync(staged.outputPath, 'half')
  fs.writeFileSync(staged.outputPath.replace('.flac', '.mkv'), 'half a video')
  staged.discard()
  assert.equal(read(out), 'earlier export')
  assert.deepEqual(fs.readdirSync(path.dirname(out)), ['Rain - 1h.flac'])
})

test('a video-only export leaves an audio file from before alone', async () => {
  earlier()
  const staged = stageExport(out)
  fs.writeFileSync(staged.outputPath.replace('.flac', '.mkv'), 'video')
  await staged.commit()
  assert.equal(read(out), 'earlier export')
  assert.equal(read(out.replace('.flac', '.mkv')), 'video')
})

test('when the old file cannot be replaced the new one takes the next free name', async () => {
  // A folder standing on the name can't be replaced by a file, like one open in a player.
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(out.replace('.flac', ' (2).flac'), 'taken')
  const staged = stageExport(out, { tries: 2, waitMs: 5 })
  fs.writeFileSync(staged.outputPath, 'new')
  if (process.platform !== 'win32') return staged.discard() // the error differs there and the app is for Windows
  const placed = await staged.commit()
  assert.equal(placed.get(staged.outputPath), out.replace('.flac', ' (3).flac'))
  assert.equal(read(out.replace('.flac', ' (3).flac')), 'new')
})

test('the leftovers of an export cut short by closing the app go with the next one; other folders stay', () => {
  const dir = path.dirname(out)
  fs.mkdirSync(path.join(dir, '.unfinished-0a1b2c3d'), { recursive: true })
  fs.writeFileSync(path.join(dir, '.unfinished-0a1b2c3d', 'x.flac'), 'half')
  fs.mkdirSync(path.join(dir, '.unfinished-mine'))
  const staged = stageExport(out)
  assert.ok(!fs.existsSync(path.join(dir, '.unfinished-0a1b2c3d')))
  assert.ok(fs.existsSync(path.join(dir, '.unfinished-mine')))
  staged.discard()
})
