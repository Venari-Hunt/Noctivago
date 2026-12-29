import { useState } from 'react'
import { Group } from './Group.jsx'
import { SettingItem } from './SettingItem.jsx'
import { Toggle } from './Toggle.jsx'

// Tools for finding out what went wrong: DevTools, the log, the bug report form.
export function AdvancedPage({ settings, api, troubleshooting, onReportBug }) {
  const [copied, setCopied] = useState(false)

  async function copyLogs() {
    await troubleshooting.copyLogs()
    setCopied(true)
    setTimeout(() => setCopied(false), 2500)
  }

  return (
    <Group title="Troubleshooting">
      <SettingItem name="Developer tools" description="Press Ctrl+Shift+I to open them. Only needed when asked, or to look at errors yourself.">
        <Toggle checked={settings.developerTools} label="Developer tools" onChange={(v) => api.update((s) => s.setDeveloperToolsEnabled(v))} />
      </SettingItem>
      <SettingItem name="Copy logs" description="The last 200 lines of the log plus the app and plugin versions, ready to paste.">
        <button className="btn" type="button" onClick={copyLogs}>{copied ? 'Copied' : 'Copy'}</button>
      </SettingItem>
      <SettingItem name="Report a problem" description="Write one line, point at the problem on a picture of this window, and send. The bug button at the top opens the same form.">
        <button className="btn" type="button" onClick={() => onReportBug()}>Open</button>
      </SettingItem>
    </Group>
  )
}
