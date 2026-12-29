// What the app hands out about itself: versions plus the tail of main.log, for
// Copy logs and the bug report form. DOM- and Electron-free so it can be tested.

export const LOG_TAIL_LINES = 200
// The form sends 50 lines at most and keeps the last ones.
export const REPORT_LOG_LINES = 49

export function tailLines(text, count = LOG_TAIL_LINES) {
  const lines = String(text ?? '').split(/\r?\n/)
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines.slice(-count).join('\n')
}

export function versionLines(appVersion, plugins = []) {
  const rows = plugins.map((p) => `- ${p.name ?? p.id} ${p.version ?? '?'}`)
  return [`Noctívago ${appVersion}`, ...(rows.length ? ['Plugins:', ...rows] : [])].join('\n')
}

export function buildReport({ appVersion, plugins, log }) {
  const tail = tailLines(log)
  return `${versionLines(appVersion, plugins)}\n\nmain.log (last ${LOG_TAIL_LINES} lines):\n${tail || '(empty)'}`
}

// The form has no field for the plugins, so they go as the log's last line.
export function reportLog({ plugins, log }) {
  const names = plugins.map((p) => `${p.name ?? p.id} ${p.version ?? '?'}`).join(', ')
  return [tailLines(log, REPORT_LOG_LINES), `Plugins: ${names || 'none'}`].filter(Boolean).join('\n')
}
