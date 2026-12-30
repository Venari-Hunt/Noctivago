// The files behind presets and sounds, in the real main process: a preset out to a file and back,
// and Find file on a sound kept as a copy.
import { describe, test, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

let result

before(async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  // One folder, written over by every run.
  const dir = path.join(os.tmpdir(), 'noctivago-files-test')
  fs.mkdirSync(dir, { recursive: true })
  const { stdout } = await promisify(execFile)(
    createRequire(root + '/package.json')('electron'),
    [path.join(root, 'e2e', 'fixtures', 'preset-files-main.mjs')],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, NOCTIVAGO_FILES_TEST: dir }, timeout: 60000 }
  )
  result = JSON.parse(stdout.match(/^RESULT (.*)$/m)[1])
  assert.equal(result.error, undefined)
})

describe('preset files', () => {
  test('a preset exported to a file comes back with every sound, dots in the name included', () => {
    assert.deepEqual(result.exported, { soundCount: 2, audioCount: 2, totalBytes: 10_000_001 })
    assert.deepEqual(result.fromFile, [true, true])
    assert.deepEqual(result.sameBytes, [true, true])
    assert.equal(result.fromBuffer, true) // a community download
  })

  test('text where a number belongs does not come in, the rest of the settings does', () => {
    assert.deepEqual(result.tampered, [2, { filters: {}, playMode: 'loop' }, [{ type: 'lowpass', q: 1 }], 20000])
  })

  test('a damaged file is refused', () => {
    assert.match(result.broken, /Checksum mismatch/)
  })
})

test('Find file gives a sound kept as a copy a new copy, played whole', () => {
  assert.equal(result.lost, 'missing')
  assert.deepEqual(result.found, ['ok', 6000, null])
})
