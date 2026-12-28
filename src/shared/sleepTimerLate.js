// A sleep timer can run out while nothing can act: the app was closed, or the
// computer itself was asleep. Past this it is stale - nobody expects the
// computer to shut down hours later, right after opening the lid.
export const LATE_MS = 5 * 60 * 1000

// What a timer that ran out `lateMs` ago, with the app still open, does now.
// A late shutdown or sleep only stops the sounds; late displays do nothing
// (null), since someone is in front of them.
export function actionWhenLate(action, lateMs) {
  if (lateMs <= LATE_MS) return action
  return action === 'displays' ? null : 'stop'
}

// The "Shutting down in N seconds" countdown, by the clock: a hidden window's
// timers can run a minute apart, and counting ticks made 30 seconds 30 minutes.
// `lastTick` = when the countdown was last looked at; a long gap means the
// computer slept, and then the warning is over ('stale') instead of acting.
export function warningStep({ endsAt, lastTick, now }) {
  if (now - lastTick > LATE_MS) return 'stale'
  const left = Math.ceil((endsAt - now) / 1000)
  return left <= 0 ? 'act' : left
}
