import './bug-report.js'
import { mockIconSvg } from '../components/mockIcons.jsx'

// The bug button every one of our apps has: one line, a picture of this window,
// Send. The form itself is bug-report.js, copied from Global Management
// design-system/dist/tool (test/bugReportCopy.test.js says when it is behind).

let form = null

// The screen in the user's own words: "Remix", "Settings · Advanced".
function place() {
  const page = document.querySelector('.nav-button-active') && document.querySelector('.subnav [aria-current]')?.textContent
  const tab = page ? 'Settings' : document.querySelector('.tab-button-active')?.title
  const over = document.querySelector('.modal:not(.hidden) h2, .presets-host:not(.hidden) h2')?.textContent
  return [tab, page, over].filter(Boolean).join(' · ')
}

export function mountBugButton(slotEl) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'bug-btn'
  button.title = 'Report a problem'
  button.setAttribute('aria-label', 'Report a problem')
  button.setAttribute('aria-haspopup', 'dialog')
  button.setAttribute('aria-expanded', 'false')
  button.innerHTML = mockIconSvg('bug')
  slotEl.appendChild(button)

  const { bugReportFacts, windowPicture } = window.noctivago.troubleshooting
  form = window.BugReport.attach({
    button,
    app: 'noctivago',
    version: async () => (await bugReportFacts()).version,
    log: async () => (await bugReportFacts()).log,
    place,
    capture: async () => new Blob([await windowPicture()], { type: 'image/jpeg' }),
    text: { name: 'Noctívago' },
    icon: (name) => mockIconSvg(name).replace('<svg ', '<svg class="icon" ')
  })
}

export function openBugReport(words) {
  form?.open(words)
}
