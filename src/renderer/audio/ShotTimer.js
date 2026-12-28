// The wait before the next shot of a random or scheduled sound. It goes by the
// clock, looking again at least every LOOK_MS: one long setTimeout does not
// notice that the computer slept in the middle.
const LOOK_MS = 20 * 1000
// Runs fn after ms, and returns how to call it off. Waited out in the main
// process: a window in the tray that has been silent for 5 minutes gets its own
// timers once a minute only, so an hourly chime could come up to a minute late.
// (Gaps under 5 minutes were fine: every shot that is heard restarts the count.)
function later(fn, ms) {
  const clock = globalThis.window?.noctivago?.clock
  if (!clock) {
    const id = setTimeout(fn, ms)
    return () => clearTimeout(id)
  }
  let on = true
  clock.wait(ms).then(() => {
    if (on) fn()
  })
  return () => {
    on = false
  }
}

// Later than this, the moment has passed (the computer slept through it).
const MISSED_MS = 2 * 60 * 1000

export class ShotTimer {
  // onMissed: called instead of onDue when the moment passed long ago.
  constructor({ onDue, onMissed = onDue }) {
    this._onDue = onDue
    this._onMissed = onMissed
    this._callOff = null
  }

  get waiting() {
    return this._callOff !== null
  }

  start(seconds, from = Date.now()) {
    this.stop()
    this._from = from
    this._dueAt = from + seconds * 1000
    this._look()
  }

  // Another length for the wait already running, counted from its beginning.
  retime(seconds) {
    if (this.waiting) this.start(seconds, this._from)
  }

  stop() {
    this._callOff?.()
    this._callOff = null
  }

  _look() {
    const left = this._dueAt - Date.now()
    if (left > 0) {
      this._callOff = later(() => this._look(), Math.min(left, LOOK_MS))
      return
    }
    this._callOff = null
    if (left < -MISSED_MS) this._onMissed()
    else this._onDue()
  }
}
