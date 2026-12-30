// Watched folders, in the real main process with real files.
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
  const dir = path.join(os.tmpdir(), 'noctivago-watch-test')
  fs.mkdirSync(dir, { recursive: true })
  const { stdout } = await promisify(execFile)(
    createRequire(root + '/package.json')('electron'),
    [path.join(root, 'e2e', 'fixtures', 'watch-folder-main.mjs')],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, NOCTIVAGO_FILES_TEST: dir }, timeout: 60000 }
  )
  result = JSON.parse(stdout.match(/^RESULT (.*)$/m)[1])
  assert.equal(result.error, undefined)
})

test('a file dropped in is added', () => assert.equal(result.dropped, true))

test('a whole folder moved in is added, tagged by its folders', () => {
  assert.deepEqual(result.moved, ['Rain', 'Heavy'])
})

test("the app's own copies are never added as new sounds", () => assert.equal(result.own, 0))

test('a file another program still holds is added once it is free, without a crash', () => {
  assert.deepEqual([result.whileBusy, result.afterBusy], [false, true])
  assert.deepEqual(result.crashes, [])
})

test('nothing is added after the folder is no longer watched', () => {
  assert.equal(result.afterRemoval, false)
})
