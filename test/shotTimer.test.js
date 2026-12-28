import { test, describe, beforeEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { ShotTimer } from '../src/renderer/audio/ShotTimer.js'

describe('ShotTimer', () => {
  let calls
  const make = (more) => new ShotTimer({ onDue: () => calls.push(Date.now() / 1000), ...more })
  beforeEach(() => {
    mock.timers.reset()
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
    calls = []
  })

  test('fires once, on time, also after a long wait', () => {
    make().start(3600)
    mock.timers.tick(3599_000)
    assert.deepEqual(calls, [])
    mock.timers.tick(1000)
    assert.deepEqual(calls, [3600])
    mock.timers.tick(7200_000)
    assert.equal(calls.length, 1)
  })

  test('a new length counts from the beginning of the wait', () => {
    const timer = make()
    timer.start(300)
    mock.timers.tick(10_000)
    timer.retime(30)
    mock.timers.tick(20_000)
    assert.deepEqual(calls, [30])
    timer.retime(5) // nothing waits any more
    mock.timers.tick(60_000)
    assert.equal(calls.length, 1)
  })

  test('stopped, it never fires', () => {
    const timer = make()
    timer.start(5)
    timer.stop()
    mock.timers.tick(60_000)
    assert.deepEqual(calls, [])
    assert.equal(timer.waiting, false)
  })

  test('a moment the computer slept through is missed, not played hours late', () => {
    let missed = 0
    make({ onMissed: () => missed++ }).start(600)
    mock.timers.tick(100_000)
    mock.timers.setTime(8 * 3600_000) // no timer ran meanwhile
    mock.timers.tick(20_000)
    assert.deepEqual([calls.length, missed], [0, 1])
  })
})
