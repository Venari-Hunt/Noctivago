import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { tailLines, versionLines, buildReport, reportLog } from '../src/shared/logText.js'

describe('tailLines', () => {
  test('keeps the last N lines and drops trailing blanks', () => {
    assert.equal(tailLines('a\nb\r\nc\nd\n\n', 2), 'c\nd')
  })
  test('empty log gives an empty string', () => {
    assert.equal(tailLines(undefined), '')
  })
})

describe('report', () => {
  const plugins = [{ id: 'remix', name: 'Remix', version: '1.2.0' }, { id: 'x' }]
  test('lists app and plugin versions', () => {
    assert.equal(versionLines('0.1.279', plugins), 'Noctívago 0.1.279\nPlugins:\n- Remix 1.2.0\n- x ?')
  })
  test('copy report holds versions and the log', () => {
    const r = buildReport({ appVersion: '1', plugins: [], log: 'boom' })
    assert.ok(r.startsWith('Noctívago 1\n') && r.endsWith('boom'))
  })
  test('the form gets at most 50 lines, the plugins last', () => {
    const lines = reportLog({ plugins, log: 'x\n'.repeat(80) }).split('\n')
    assert.equal(lines.length, 50)
    assert.equal(lines.at(-1), 'Plugins: Remix 1.2.0, x ?')
    assert.equal(reportLog({ plugins: [], log: '' }), 'Plugins: none')
  })
})
