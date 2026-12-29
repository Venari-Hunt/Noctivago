// First: its key listener has to sit in front of the app's shortcuts.
import { mountBugButton } from './toolbar/bugButton.js'
import { createTabHost } from './core/TabHost.js'
import { loadPlugins } from './core/PluginLoader.js'
import { installSliderDoubleClickReset } from './core/sliderReset.js'
import { installNumberBoxStepper } from './core/numberBoxStepper.js'
import { installKnobSelect } from './core/knobSelect.js'
import { installSelectMenu } from './core/selectMenu.js'
import { createSettingsTab } from './settings/index.jsx'
import { installUpdateModal } from './core/UpdateModal.js'
import { installKeymap } from './core/keymap.js'
import { installSleepTimer } from './core/SleepTimer.js'
import { installWatchFolderDialog } from './core/WatchFolderDialog.js'
import { installRecordDialog } from './core/RecordDialog.js'
import { installAddLinkDialog } from './core/AddLinkDialog.js'
import { mountToolbar, setToolbarHandlers, setSettingsOpen } from './toolbar/index.jsx'
import { mount as mountMixerTab, onShow as onShowMixerTab, onHide as onHideMixerTab } from './tabs/mixer/index.js'

mountToolbar(document.getElementById('toolbar'), document.getElementById('nav-end'), document.getElementById('preset-pill-slot'))
mountBugButton(document.getElementById('bug-button-slot'))
installSliderDoubleClickReset()
installKnobSelect()
installNumberBoxStepper()
installSelectMenu()
installWatchFolderDialog()
installRecordDialog()
installAddLinkDialog()
installUpdateModal()
installSleepTimer()

// The BrowserWindow's initial title option gets overwritten by the loaded
// page's own <title> tag once the page finishes loading (standard Electron/
// Chromium behavior) - so the dev-vs-installed distinction has to be set
// here too, not just in src/main/index.js's createWindow(), or it would
// flip back to the plain title moments after launch.
window.noctivago.isPackaged().then((isPackaged) => {
  document.title = isPackaged ? 'Noctívago' : 'Noctívago (Dev)'
  document.getElementById('title-bar-name').textContent = document.title
  document.getElementById('title-bar-dev').hidden = isPackaged
})

const tabHost = createTabHost(
  document.getElementById('tab-bar'),
  document.getElementById('tab-content'),
  document.getElementById('tab-sticky-bar')
)

// Registered synchronously, before any plugin loads, so the Mixer tab is
// always present regardless of plugin state and always becomes tab 0.
tabHost.register({ id: 'mixer', title: 'Mixer', mount: mountMixerTab, onShow: onShowMixerTab, onHide: onHideMixerTab })

// Settings is a page, not a dialog: a tab with no tab-bar button, opened from
// the nav's Settings button, which toggles back to the tab you came from.
const settingsTab = createSettingsTab()
tabHost.register(settingsTab)
let lastTab = 'mixer'
const toggleSettings = () => tabHost.activate(tabHost.getActiveId() === 'settings' && tabHost.has(lastTab) ? lastTab : 'settings')
setToolbarHandlers({ onOpenSettings: toggleSettings })
installKeymap({
  tabHost,
  toggleSettings,
  showHelp: () => {
    settingsTab.showPage('help')
    if (tabHost.getActiveId() !== 'settings') tabHost.activate('settings')
  }
})
tabHost.onActivate((id) => {
  if (id !== 'settings') lastTab = id
  setSettingsOpen(id === 'settings')
})

loadPlugins(tabHost)
