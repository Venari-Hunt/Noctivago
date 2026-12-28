// The duration of an <audio> element once it is known. NaN when the file
// cannot be read: without the 'error' case the promise never settled, the
// sound stayed "loading" and every sound after it in the mix never started.
export function elementDuration(el) {
  if (el.readyState >= 1) return Promise.resolve(el.duration)
  if (el.error) return Promise.resolve(NaN)
  return new Promise((resolve) => {
    el.addEventListener('loadedmetadata', () => resolve(el.duration), { once: true })
    el.addEventListener('error', () => resolve(NaN), { once: true })
  })
}
