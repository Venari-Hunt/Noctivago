import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createUpdateFlow, recheckIntervalMs, normalizeNotes } from '../src/main/updateFlow.js'

// electron-updater, an export that can be running, and what the modal is told.
function setup(t, { autoInstall = false } = {}) {
  mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => mock.timers.reset())
  const updater = new EventEmitter()
  const app = { updater, sent: [], checks: 0, downloads: [], installs: 0, exporting: false, waiting: [] }
  updater.checkForUpdates = async () => void app.checks++
  updater.downloadUpdate = (token) => new Promise((_done, reject) => app.downloads.push({ token, reject }))
  updater.quitAndInstall = () => void app.installs++
  app.endExport = () => {
    app.exporting = false
    app.waiting.splice(0).forEach((fn) => fn())
  }
  app.flow = createUpdateFlow({
    updater,
    currentVersion: '1.0.0',
    send: (channel, payload) => app.sent.push([channel.replace('update:', ''), payload]),
    log: { info() {}, error() {} },
    autoInstall: () => autoInstall,
    isExportInProgress: () => app.exporting,
    whenExportIdle: (fn) => (app.exporting ? app.waiting.push(fn) : fn()),
    newCancelToken: () => ({ cancelled: false, cancel() { this.cancelled = true } }),
    beforeInstall() {}
  })
  app.offer = (version = '1.1.0') => updater.emit('update-available', { version, releaseNotes: '' })
  app.told = () => app.sent.map(([channel]) => channel)
  app.last = () => app.sent.at(-1)
  return app
}

test('found, downloaded, installed', (t) => {
  const app = setup(t)
  app.offer()
  app.flow.download()
  app.updater.emit('download-progress', { percent: 40 })
  app.updater.emit('update-downloaded', { version: '1.1.0' })
  assert.deepEqual(app.told(), ['available', 'progress', 'progress', 'downloaded'])
  assert.equal(app.installs, 0)
  mock.timers.tick(1500)
  assert.equal(app.installs, 1)
})

test('a download that fails is told, and can be tried again', (t) => {
  const app = setup(t)
  app.offer()
  app.flow.download()
  app.updater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'))
  assert.equal(app.last()[0], 'error')
  assert.match(app.last()[1].message, /download/)
  app.flow.checkNow()
  app.offer()
  app.flow.download()
  assert.equal(app.downloads.length, 2)
})

test('an install that cannot start is told too', (t) => {
  const app = setup(t)
  app.offer()
  app.flow.download()
  app.updater.emit('update-downloaded', { version: '1.1.0' })
  mock.timers.tick(1500)
  app.updater.emit('error', new Error("No update filepath provided, can't quit and install"))
  assert.equal(app.last()[0], 'error')
})

test('a failed check is told only when it was asked for', (t) => {
  const app = setup(t)
  app.flow.check()
  app.updater.emit('error', new Error('offline'))
  assert.deepEqual(app.told(), [])
  app.flow.checkNow()
  app.updater.emit('error', new Error('offline'))
  assert.deepEqual(app.told(), ['error'])
})

test('a check does not come between a download and its end', (t) => {
  const app = setup(t, { autoInstall: true })
  app.flow.check()
  app.offer()
  app.flow.download()
  app.flow.check()
  app.flow.checkNow()
  assert.equal(app.checks, 1)
  // one that was on its way already
  app.updater.emit('checking-for-update')
  app.offer()
  assert.equal(app.flow.state().status, 'downloading')
  assert.equal(app.told().filter((c) => c === 'available').length, 1)
  mock.timers.tick(5000)
  assert.equal(app.downloads.length, 1)
})

test('"Not now" holds while the update waits for an export to end', (t) => {
  const app = setup(t, { autoInstall: true })
  app.offer()
  app.exporting = true
  mock.timers.tick(5000)
  app.flow.dismiss('1.1.0')
  app.endExport()
  assert.equal(app.downloads.length, 0)
})

test('"Not now" just as the download begins calls it off', (t) => {
  const app = setup(t, { autoInstall: true })
  app.offer()
  mock.timers.tick(5000)
  assert.deepEqual(app.last(), ['progress', null])
  app.flow.dismiss('1.1.0')
  assert.equal(app.downloads[0].token.cancelled, true)
  app.updater.emit('update-downloaded', { version: '1.1.0' })
  mock.timers.tick(1500)
  assert.equal(app.installs, 0)
  // and the same version stays quiet from then on
  app.offer()
  assert.equal(app.told().filter((c) => c === 'available').length, 1)
})

test('another channel calls off what the first one had on its way', (t) => {
  const app = setup(t)
  app.offer('1.1.0-nightly.1')
  app.flow.download()
  app.updater.emit('update-downloaded', { version: '1.1.0-nightly.1' })
  app.flow.channelChanged()
  mock.timers.tick(1500)
  assert.deepEqual([app.installs, app.checks, app.flow.state().status], [0, 1, 'checking'])
})

test('a download handed the one just called off says so', async (t) => {
  const app = setup(t)
  app.offer()
  app.flow.download()
  app.downloads[0].reject(new Error('cancelled'))
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(app.last()[0], 'error')
})

test('a finished download waits for the export, and says it does', (t) => {
  const app = setup(t)
  app.offer()
  app.flow.download()
  app.exporting = true
  app.updater.emit('update-downloaded', { version: '1.1.0' })
  assert.deepEqual(app.last(), ['downloaded', { version: '1.1.0', waiting: true }])
  mock.timers.tick(60_000)
  assert.equal(app.installs, 0)
  app.endExport()
  assert.deepEqual(app.last(), ['downloaded', { version: '1.1.0', waiting: false }])
  mock.timers.tick(1500)
  assert.equal(app.installs, 1)
})

test('the time between checks fits a timer', () => {
  assert.equal(recheckIntervalMs(60), 60_000)
  assert.equal(recheckIntervalMs(30 * 24 * 3600), 2 ** 31 - 1)
  assert.equal(recheckIntervalMs(null), 4 * 3600 * 1000)
})

test('release notes from one version or many', () => {
  assert.equal(normalizeNotes('a'), 'a')
  assert.equal(normalizeNotes([{ version: '2', note: 'b' }, { version: '1', note: null }]), '2\nb')
  assert.equal(normalizeNotes(null), '')
})
