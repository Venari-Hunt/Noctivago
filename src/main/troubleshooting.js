import fs from 'node:fs'
import { app, clipboard } from 'electron'
import log from 'electron-log/main'
import { describePlugins } from './plugins/registry.js'
import { buildReport, reportLog } from '../shared/logText.js'

function readLog() {
  try {
    return fs.readFileSync(log.transports.file.getFile().path, 'utf8')
  } catch {
    return ''
  }
}

function snapshot() {
  const plugins = describePlugins().map((p) => ({ id: p.id, name: p.manifest?.name, version: p.manifest?.version }))
  return { appVersion: app.getVersion(), plugins, log: readLog() }
}

// Settings > Advanced > Troubleshooting > Copy logs.
export function copyLogs() {
  clipboard.writeText(buildReport(snapshot()))
  return { ok: true }
}

// The bug report form (renderer/toolbar/bugButton.js): what it lists under "What gets sent with it".
export function bugReportFacts() {
  const now = snapshot()
  return { version: now.appVersion, log: reportLog(now) }
}

// Only the app's own window, never the screen.
export async function windowPicture(webContents) {
  return (await webContents.capturePage()).toJPEG(90)
}
