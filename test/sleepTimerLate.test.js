import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { actionWhenLate, warningStep, LATE_MS } from '../src/shared/sleepTimerLate.js'

describe('actionWhenLate', () => {
  test('on time, or a little late, the timer does what was asked', () => {
    for (const action of ['stop', 'displays', 'sleep', 'shutdown']) {
      assert.equal(actionWhenLate(action, 0), action)
      assert.equal(actionWhenLate(action, LATE_MS), action)
    }
  })
  test('hours late it never shuts down or sleeps the computer', () => {
    assert.equal(actionWhenLate('shutdown', LATE_MS + 1), 'stop')
    assert.equal(actionWhenLate('sleep', 10 * 3600 * 1000), 'stop')
    assert.equal(actionWhenLate('stop', 10 * 3600 * 1000), 'stop')
    assert.equal(actionWhenLate('displays', 10 * 3600 * 1000), null)
  })
})

describe('warningStep', () => {
  const start = 1_000_000
  const at = (now, lastTick = now - 1000) => warningStep({ endsAt: start + 30_000, lastTick, now })
  test('counts down by the clock', () => {
    assert.equal(at(start), 30)
    assert.equal(at(start + 29_500), 1)
    assert.equal(at(start + 30_000), 'act')
  })
  test('ticks a minute apart still act on time', () => {
    assert.equal(at(start + 60_000, start), 'act')
  })
  test('a computer that slept during the warning does not shut down on waking', () => {
    assert.equal(at(start + 3600_000, start + 5000), 'stale')
  })
})
