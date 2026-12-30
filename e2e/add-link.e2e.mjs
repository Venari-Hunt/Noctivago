// A sound added from a link, in the real main process, from a small server on this computer.
import { test, before } from 'node:test'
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
  const dir = path.join(os.tmpdir(), 'noctivago-link-test')
  fs.mkdirSync(dir, { recursive: true })
  const { stdout } = await promisify(execFile)(
    createRequire(root + '/package.json')('electron'),
    [path.join(root, 'e2e', 'fixtures', 'add-link-main.mjs')],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, NOCTIVAGO_FILES_TEST: dir }, timeout: 60000 }
  )
  result = JSON.parse(stdout.match(/^RESULT (.*)$/m)[1])
  assert.equal(result.error, undefined)
})

test('the sound is named after the file, a bare % in the address included', () => {
  assert.deepEqual(result.names, ['Chuva forte', '100%'])
})

test('Cancel stops a direct download, and it stays cancelled when another one starts', () => {
  assert.equal(result.cancel, true)
  assert.equal(result.first, 'Download cancelled.')
  assert.equal(result.stopped, true)
  assert.deepEqual(result.after, ['Chuva forte', '100%', 'next'])
})

test('nothing to cancel, nothing left behind', () => {
  assert.equal(result.idleCancel, false)
  assert.equal(result.left, false)
})
