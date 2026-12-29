import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

// The form is made in the design system and never changed by hand here. Only checked on a PC that has both folders.
const made = new URL('../../Global Management/design-system/dist/tool/bug-report.js', import.meta.url)
const read = (url) => fs.readFileSync(url, 'utf8').replaceAll('\r\n', '\n')

test("the bug report form is the design system's, copied", { skip: !fs.existsSync(made) }, () => {
  assert.equal(read(new URL('../src/renderer/toolbar/bug-report.js', import.meta.url)), read(made))
})
