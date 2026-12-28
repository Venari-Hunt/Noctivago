import { createInFlight } from './domain/inFlight.js'
import { createStartTickets } from './domain/startTickets.js'
import { AudioEngine } from '../../audio/AudioEngine.js'
import { LocalFileSoundSource } from '../../audio/SoundSource.js'
import { BufferSoundSource } from '../../audio/BufferSoundSource.js'
import { BufferScatterSource, StreamScatterSource } from '../../audio/ScatterSoundSource.js'
import { BufferScheduledSource, StreamScheduledSource } from '../../audio/ScheduledSoundSource.js'
import { sortForDisplay, groupEntries, SORT_MODES, GROUP_MODES, buildMixSections, mixMeta, MIX_ARRANGES, MIX_SORTS } from './domain/soundList.js'
import { soundMenuItems, presetMenuItems, togglePresetSound, REMOVE_MENU_ITEM, duplicateName } from './domain/soundMenu.js'
import { renderSections } from './components/SoundList.jsx'
import { buildRailRows, groupToggleIds, RAIL_SCOPES } from './domain/libraryRail.js'
import { renderRailList } from './components/LibraryRail.jsx'
import { mountRailPreview } from './components/RailPreview.jsx'
import { renderPresetCards, renderPresetImportList } from '../../ui/PresetsModal.js'
import { presetCardData } from './domain/presetCard.js'
import { openWatchFolderPicker } from '../../core/WatchFolderDialog.js'
import { openRecordDialog } from '../../core/RecordDialog.js'
import { openAddLinkDialog } from '../../core/AddLinkDialog.js'
import { openContextMenu } from '../../core/ContextMenu.js'
import { MAX_BUFFER_CLIP_SECONDS, applySoundOverride } from '../../../shared/constants.js'
import { effectiveMemberFluctuation, applyGroupShotOverride, groupDriftMemberKey } from '../../../shared/groupDrift.js'
import { DEFAULT_VOLUME, gainToPosition, positionToGain } from '../../../shared/volumeScale.js'
import { startLevelMeters } from '../../ui/levelMeters.js'
import { buildClipReport, lowerGain, lowerGroupGainDb } from './domain/clipReport.js'
import { openClipReport } from './components/ClipReport.jsx'
import { mountRecommendedPlugins } from './components/RecommendedPlugins.jsx'
import { mockIconSvg } from '../../components/mockIcons.jsx'
import { notify } from '../../core/Notifications.js'
import { history } from '../../core/history.js'
import { mountAddSound, setToolbarHandlers, updateToolbar } from '../../toolbar/index.jsx'
import { showPresetPill, presetPillState } from '../../toolbar/presetPill.js'
import { morphButton } from '../../ui/morphButton.js'
import { pendingAdd, onPendingAdd, retryPendingAdd, removePendingAdd } from '../../core/pendingAdd.js'
import { importResultLabel } from '../../ui/domain/morphStates.js'

const api = window.noctivago
const engine = new AudioEngine()
startLevelMeters(engine, { onOpenReport: showClipReport })

// Bulk-apply an effect preset to several selected sounds at once (Board
// backlog: Noctívago-shaped echo of Audacity's Macros). Duplicated from
// plugins/editor/index.js's FILTER_PRESETS - core can't import a plugin's
// own files, so keep these values in sync if that list ever changes.
// Mirrors the plugin's own setFilterSliders field-by-field exactly: only
// highpass/lowpass/gain/echo/reverb are set from the preset (reset to 0/off
// when a preset doesn't define them), gate/denoise always reset to off
// (none of these presets touch them), EQ is left completely untouched.
const BULK_FILTER_PRESETS = {
  muffled: { highpassHz: 0, lowpassHz: 700, gainDb: 0, echoDelayMs: 0, echoDecay: 0 },
  phone: { highpassHz: 300, lowpassHz: 3400, gainDb: 0, echoDelayMs: 0, echoDecay: 0 },
  radio: { highpassHz: 150, lowpassHz: 6000, gainDb: 0, echoDelayMs: 0, echoDecay: 0 },
  distant: { highpassHz: 0, lowpassHz: 2500, gainDb: -8, echoDelayMs: 0, echoDecay: 0 },
  underwater: { highpassHz: 0, lowpassHz: 250, gainDb: -3, echoDelayMs: 0, echoDecay: 0 },
  echo: { highpassHz: 0, lowpassHz: 20000, gainDb: 0, echoDelayMs: 350, echoDecay: 0.4 },
  reverb: { highpassHz: 0, lowpassHz: 20000, gainDb: 0, echoDelayMs: 0, echoDecay: 0, reverbSizeMs: 1500, reverbMix: 0.35 }
}
// "Reset filters" for the bulk bar - the same neutral HP/LP/Gain/Echo/
// Reverb values Remix's own Reset filters button applies, EQ untouched.
const BULK_NEUTRAL_FILTERS = { highpassHz: 0, lowpassHz: 20000, gainDb: 0, echoDelayMs: 0, echoDecay: 0 }

const state = {
  library: [],
  // The rail lists the library by name.
  sortMode: 'name-asc',
  groupMode: 'none',
  // The center (mock-noctivago-mixer-studio): arrange tab, Sorting field, and
  // the cards just taken out (dimmed until the owner leaves the screen).
  mixArrange: 'all',
  mixSort: 'mix',
  mixLeaving: new Set(),
  // The library rail (mock-noctivago-mixer-studio): its chip, its own search,
  // and whether it is hidden. Session-only.
  railScope: 'All',
  railQuery: '',
  railTag: null,
  railHidden: false,
  railSelected: null, // "sound:<id>" or "group:<id>": the rail row clicked last
  // Bulk-apply an effect preset to several sounds at once (Board backlog
  // item, Audacity-Macros-shaped) - a lightweight multi-select layered onto
  // the existing list, not a new selection model that touches every other
  // row interaction. selectMode toggles the per-row checkboxes on; leaving
  // it clears the selection so it can't silently carry over into unrelated
  // later actions.
  selectMode: false,
  selectedIds: new Set(),
  sources: new Map(),
  volumes: new Map(),
  included: new Set(),
  playing: new Set(),
  loading: new Set(),
  errors: new Map(),
  // Mute is a separate on/off flag layered on top of the volume itself
  // (global or per-sound), not a destructive "set volume to 0" - unmuting
  // always restores exactly whatever the slider was already showing.
  // Session-only, unlike the global volume slider's own position (see
  // settings.js's globalVolumeGain) - muting on launch would be an odd
  // surprise of its own, so only the volume level itself is remembered.
  globalMuted: false,
  mutedSounds: new Set(),
  // Single-target solo (the currently-soloed sound's id, or null) and
  // exactly which other ids got muted *by* soloing it - see applySolo's own
  // comment for why this needs to be tracked separately from mutedSounds
  // itself. Session-only, like mute itself.
  soloedSoundId: null,
  soloMutedIds: new Set(),
  // Set for one render by the right-click menu's Rename… / Edit tags… (see
  // startRowEdit).
  editRequest: null,
  // Group solo (v0.1.148) - the merged Remix tab's Group-mode "hear just
  // this group" button. Independent of soloedSoundId/soloMutedIds above
  // (a single-sound solo and a group solo are mutually exclusive, never
  // stacked - see applyGroupSolo) rather than generalizing the existing
  // single-id solo to accept a set, since state.soloedSoundId is read in
  // several places (SoundRow highlighting) as a scalar "is this the one".
  soloedGroupId: null,
  groupSoloMutedIds: new Set(),
  // The preset most recently loaded via loadPreset(). Drives which preset's
  // whole-mix processing is live on engine.wholeMix, and gates the Preset
  // Remix plugin's live-preview events (only the active preset's edits are
  // heard). Not cleared when the user then deviates from the preset by hand -
  // instead, deviations (adding/removing a sound, changing a volume) autosave
  // straight back into it - see autosaveActivePreset().
  activePresetId: null,
  // Sound Groups (see AudioEngine.js's SoundGroupChain) belonging to
  // whichever preset is active - kept here purely so the right-click
  // context menu can list them without an extra IPC round-trip on every
  // open; the source of truth is always presets.list(), re-fetched whenever
  // this could be stale (loadPreset, the sound-groups-changed bridge below).
  groups: [],
  // groupId -> the filters a Remix Group-mode session is currently
  // previewing (unsaved), so a live pan-drift toggle there overrides member
  // sounds right away - see effectiveFluctuation. Cleared on preset load.
  groupFilterPreviews: new Map(),
  // Per-preset sound overrides (planned 2026-09-12, "presets as primary
  // context"): the active preset's own sounds[] array (soundId, volume,
  // overrides), the single source of truth for both currentMixSounds()'s
  // override-preserving writes and recomputeEffectiveLibrary()'s merge.
  // baselineById is the raw, un-overridden library - only
  // applyBulkFilterPreset (a multi-select macro with no natural per-preset
  // meaning) reads from this directly; every other read site keeps reading
  // state.library, which recomputeEffectiveLibrary() keeps pointed at the
  // *effective* (baseline + active preset's override) view.
  activePresetSounds: [],
  // Overrides of sounds that left the active preset's mix (main presets.js
  // parkRemovedOverrides): they keep applying, so a sound put back starts
  // with its preset settings (owner, 2026-11-17: Raven came back as a loop).
  activePresetRemovedOverrides: {},
  baselineById: new Map()
}

const els = {
  soundList: null,
  emptyState: null,
  addSoundDialog: document.getElementById('add-sound-dialog'),
  addSoundName: document.getElementById('add-sound-name'),
  addSoundKeepCopy: document.getElementById('add-sound-keep-copy'),
  addSoundCancel: document.getElementById('add-sound-cancel'),
  addSoundConfirm: document.getElementById('add-sound-confirm'),

  addFolderPresetDialog: document.getElementById('add-folder-preset-dialog'),
  addFolderPresetName: document.getElementById('add-folder-preset-name'),
  addFolderPresetKeepCopy: document.getElementById('add-folder-preset-keep-copy'),
  addFolderPresetTag: document.getElementById('add-folder-preset-tag'),
  addFolderPresetTagName: document.getElementById('add-folder-preset-tag-name'),
  addFolderPresetStatus: document.getElementById('add-folder-preset-status'),
  addFolderPresetCancel: document.getElementById('add-folder-preset-cancel'),
  addFolderPresetConfirm: document.getElementById('add-folder-preset-confirm'),

  addFolderTagDialog: document.getElementById('add-folder-tag-dialog'),
  addFolderTagName: document.getElementById('add-folder-tag-name'),
  addFolderTagKeepCopy: document.getElementById('add-folder-tag-keep-copy'),
  addFolderTagStatus: document.getElementById('add-folder-tag-status'),
  addFolderTagCancel: document.getElementById('add-folder-tag-cancel'),
  addFolderTagConfirm: document.getElementById('add-folder-tag-confirm'),

  presetsModal: document.getElementById('presets-modal'),
  presetAutosaveToggle: document.getElementById('preset-autosave-toggle'),
  newPresetName: document.getElementById('new-preset-name'),
  newPresetBlankBtn: document.getElementById('new-preset-blank'),
  presetsScrim: document.getElementById('presets-scrim'),
  presetNameRow: document.getElementById('preset-name-row'),
  presetNameConfirm: document.getElementById('preset-name-confirm'),
  presetNameCancel: document.getElementById('preset-name-cancel'),
  presetSaveHint: document.getElementById('preset-save-hint'),
  presetList: document.getElementById('preset-list'),
  presetsClose: document.getElementById('presets-close'),
  importPresetBtn: document.getElementById('import-preset'),

  presetImportDialog: document.getElementById('preset-import-dialog'),
  presetImportName: document.getElementById('preset-import-name'),
  presetImportList: document.getElementById('preset-import-list'),
  presetImportStatus: document.getElementById('preset-import-status'),
  presetImportCancel: document.getElementById('preset-import-cancel'),
  presetImportConfirm: document.getElementById('preset-import-confirm'),

  groupCreateDialog: document.getElementById('group-create-dialog'),
  groupCreateName: document.getElementById('group-create-name'),
  groupCreateCancel: document.getElementById('group-create-cancel'),
  groupCreateConfirm: document.getElementById('group-create-confirm')
}

// Presets rail head: Import and New blank carry the mock's icons (step 13d).
els.importPresetBtn.innerHTML = `${mockIconSvg('download')}Import`
els.newPresetBlankBtn.innerHTML = `${mockIconSvg('plus')}New blank`

let pickedFile = null
let pickedFolder = null
// Folder-name tag text for the "Add folder as preset" dialog's own tag
// checkbox - derived from the folder path at pick time (same as the preset
// name field's own default), kept independent of whatever the user may have
// typed into that name field, since the tag should always reflect the
// folder's real name per the original ask.
let pickedFolderPresetTagName = null
let pickedFolderForTag = null // folder path for the standalone "Add folder as tag" dialog
// Ids currently being auto-baked (see maybeAutoBake) - prevents firing a
// second concurrent bake for the same sound if getOrCreateSource runs again
// (e.g. a rapid re-toggle) before the first one finishes.
const autoBaking = new Set()
// id -> the bufferBakeSnapshot last auto-baked this session, so a settings
// combination is only ever tried once (a failed or never-matching render
// can't loop).
const autoBakedSnapshots = new Map()

function showModal(el) {
  el.classList.remove('hidden')
}

function hideModal(el) {
  el.classList.add('hidden')
}

function refreshGlobalButton() {
  updateToolbar({ playing: state.playing.size > 0, mixCount: state.included.size })
}

// Desktop 2.0 step 18: the empty library and the empty search say why and
// offer the way out (mock screens "first" and "none").
const escapeText = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const BROWSE_TAB = '.tab-button[data-tab-id="browse-sounds"]'

// Empty library: the first-mix card with its ways in. A library with an empty
// mix: the mock's line (the rail on the left is where sounds come from).
function emptyStateHtml() {
  const button = (act, label, icon, cls = '') => `<button type="button" class="btn btn-icon-text ${cls}" data-empty="${act}">${icon ? mockIconSvg(icon) : ''}${label}</button>`
  const browse = document.querySelector(BROWSE_TAB)
  if (libraryNow().length > 0) {
    return '<p class="mx-empty-mix"><b>The mix is empty</b>Pick sounds in the library on the left, or browse for new ones.</p>'
  }
  return `${mockIconSvg('volume-2', 40)}<h2>Build your first mix</h2><p>Add a sound, then stack more on top: rain, wind, a far-off train. Each keeps its own volume.</p><div class="mx-empty-row">${button('add', 'Add sound', 'plus', 'btn-primary')}${browse ? button('browse', 'Browse sounds', 'search') : ''}${button('import', 'Import preset', 'download', 'btn-ghost')}</div>`
}

function onEmptyStateClick(evt) {
  const act = evt.target.closest('[data-empty]')?.dataset.empty
  if (act === 'browse') {
    document.querySelector(BROWSE_TAB)?.click()
  } else if (act === 'add') {
    // After this click finishes, so the menu's outside-click close doesn't eat it.
    evt.stopPropagation()
    setTimeout(() => document.querySelector('#add-sound-slot button[aria-haspopup]')?.click(), 0)
  } else if (act === 'import') {
    els.importPresetBtn.click()
  }
}

// The library minus sounds waiting out their Delete toast.
function libraryNow() {
  if (!pendingDeletes.size) return state.library
  return state.library.filter((entry) => !pendingDeletes.has(entry.id))
}

// The center (mock-noctivago-mixer-studio): the mix's head, then only the
// sounds in the mix as knob cards. Finding a sound is the rail's job.
function render() {
  const library = libraryNow()
  els.emptyState.innerHTML = emptyStateHtml()
  updateToolbar({ mixCount: state.included.size })
  renderMixHead(library)
  // Every tag used anywhere in the library - drives each card's "+ tag" autocomplete.
  const allTags = [...new Set(state.library.flatMap((entry) => entry.tags ?? []))].sort((a, b) => a.localeCompare(b))
  const sections = buildMixSections(library, state, {
    arrange: state.mixArrange,
    sort: state.mixSort,
    leaving: state.mixLeaving,
    selectMode: state.selectMode,
    selectedIds: state.selectedIds
  })
  renderSections(
    els.soundList,
    els.emptyState,
    sections,
    state.mixSort === 'mix' && state.mixArrange === 'all' && !state.selectMode && sections.length > 0 && sections[0].rows.length > 1,
    {
      onToggleIncluded: toggleIncludedFromCenter,
      onVolumeChange: changeVolume,
      onToggleMute: toggleMute,
      onToggleSolo: toggleSolo,
      onTestFire: testFireOneShot,
      onRemove: removeSound,
      onRelink: relinkSound,
      onRename: renameSound,
      onTagsChange: changeTags,
      onReorderDrop: reorderMixByDrop,
      onContextMenu: openSoundContextMenu,
      onToggleSelect: toggleSelectSound
    },
    allTags,
    state.editRequest
  )
  renderRail()
  refreshGlobalButton()
}

// Kind, preset name and the "5 sounds · 2 groups · 3 random" line; the
// arrange tabs and the Sorting field mirror state.
function renderMixHead(library) {
  if (!els.mixTitle) return
  const name = activePresetName
  els.mixKind.textContent = name ? 'Preset in the Mixer' : 'Mix in the Mixer'
  els.mixTitle.textContent = name ?? 'Unsaved mix'
  els.mixTitle.title = name ?? ''
  els.mixMeta.textContent = mixMeta(library, state)
  for (const tab of els.mixTabs) tab.setAttribute('aria-pressed', String(tab.dataset.arrange === state.mixArrange))
  if (els.mixSort.value !== state.mixSort) els.mixSort.value = state.mixSort
}

// A card taken out of the mix stays, dimmed, until the owner leaves the
// screen or changes the arrangement (the mock's "leaving" card): clicking it
// again puts it back. Each switch says so in a toast with Undo (one at a
// time, the newest wins).
async function toggleIncludedFromCenter(id) {
  const entry = state.library.find((s) => s.id === id)
  const wasIn = state.included.has(id)
  if (!entry || entry.status === 'missing' || (state.loading.has(id) && !wasIn)) return
  if (wasIn) state.mixLeaving.add(id)
  else state.mixLeaving.delete(id)
  await toggleIncluded(id)
  if (state.included.has(id) === wasIn) return
  notify({
    message: wasIn ? `Took "${entry.name}" out of the mix` : `Added "${entry.name}"`,
    key: 'mix-switch',
    timeoutMs: 15000,
    countdown: true,
    actions: [{
      label: 'Undo',
      icon: 'undo-2',
      onClick: async () => {
        if (state.included.has(id) === wasIn) return // already switched back
        // Same step as Ctrl+Z when it is still the latest entry.
        const label = wasIn ? `remove ${entry.name} from the mix` : `add ${entry.name} to the mix`
        if (history.peekLabels().undo === label) { await history.undo(); return }
        state.mixLeaving.delete(id)
        await toggleIncluded(id)
      }
    }]
  })
}

function renderRail() {
  if (!els.railList) return
  const library = libraryNow()
  const sorted = sortForDisplay(library, state.sortMode)
  const railOpts = { included: state.included, groups: state.groups, scope: state.railScope, query: state.railQuery, tag: state.railTag }
  // Group by only applies to sound rows (All / In mix); group and tag rows stay flat.
  const soundScope = state.railScope === 'All' || state.railScope === 'In mix'
  const rows = state.groupMode !== 'none' && soundScope
    ? groupEntries(sorted, state.groupMode, { groups: state.groups, included: state.included, playing: new Set() }).flatMap((g) => {
      const list = buildRailRows(g.entries, railOpts)
      return list.length ? [{ kind: 'heading', id: g.label, name: g.label, count: list.length }, ...list] : []
    })
    : buildRailRows(sorted, railOpts)
  els.railSort.value = state.sortMode
  els.railGroup.value = state.groupMode
  els.railGroup.disabled = !soundScope
  const emptyText = state.railQuery.trim() ? (state.railScope === 'Tags' ? 'No tag matches.' : 'No sound matches.') : state.railScope === 'Tags' ? 'No sound has a tag yet.' : state.railTag ? 'Nothing here has this tag.' : state.railScope === 'Groups' ? 'This preset has no groups yet.' : state.railScope === 'In mix' ? 'Nothing in the mix yet.' : 'Your library is empty.'
  els.railCount.textContent = String(library.length)
  for (const chip of els.railChips) chip.setAttribute('aria-pressed', String(chip.dataset.scope === state.railScope))
  els.studio.dataset.rail = state.railHidden ? 'off' : 'on'
  // A picked tag stays a removable chip above the list while it filters.
  if (state.railTag && !library.some((e) => e.tags?.includes(state.railTag))) state.railTag = null
  els.railTagChip.classList.toggle('hidden', !state.railTag || state.railScope === 'Tags')
  els.railTagChip.querySelector('span').textContent = state.railTag ? `Tag: ${state.railTag}` : ''
  renderRailList(els.railList, rows, { emptyText, pending: pendingAdd(), onRetry: retryPendingAdd, onRemove: removePendingAdd, onToggle: toggleIncludedFromCenter, onToggleGroup: toggleGroupInMix, onPickTag: pickRailTag, selectedKey: state.railSelected, onSelect: selectRailRow })
}

// Clicking a rail row only selects it: the preview loads it (and keeps
// playing if it was), the + button on that row lights up.
function selectRailRow(row) {
  state.railSelected = row.kind + ':' + row.id
  els.railPreview?.peek(row)
  renderRail()
}

// A tag row in the rail filters the library to that tag and goes back to the
// sound list, so the sounds can be switched in.
function pickRailTag(tag) {
  state.railTag = tag
  state.railScope = 'All'
  renderRail()
}

// A group row in the rail switches its members: any in the mix → all out,
// none in → all in.
async function toggleGroupInMix(row) {
  for (const id of groupToggleIds(row.memberIds, state.included)) await toggleIncluded(id)
}

// Bulk-select (Board backlog: bulk-apply an effect preset to several sounds
// at once) - toggling a row's checkbox re-renders (cheap; the list is
// already re-rendered on every other row-state change in this file) so the
// bar's live count and each row's highlight stay in sync immediately.
function toggleSelectSound(id) {
  if (state.selectedIds.has(id)) state.selectedIds.delete(id)
  else state.selectedIds.add(id)
  updateBulkSelectUI()
  render()
}

function updateBulkSelectUI() {
  els.bulkSelectToggle.textContent = state.selectMode ? 'Done' : 'Select'
  els.bulkSelectToggle.classList.toggle('btn-active', state.selectMode)
  els.bulkSelectBar.classList.toggle('hidden', !state.selectMode)
  const count = state.selectedIds.size
  els.bulkSelectCount.textContent = `${count} selected`
  els.bulkSelectBar.dataset.count = String(count) // read by the Delete key (core/keymap.js)
  const hasSelection = count > 0
  els.bulkSelectPreset.disabled = !hasSelection
}

// Applies one effect preset's HP/LP/Gain/Echo/Reverb to every selected
// sound's own filters, exactly mirroring the Remix plugin's own
// setFilterSliders field-by-field behavior for a single sound (gate/denoise
// reset to off, EQ left untouched) - see BULK_FILTER_PRESETS' own comment.
// `updateFilters` is a whole-object replace (library.js), so each sound's
// full current filters are read first and only the preset's own fields are
// overwritten, same as the plugin does via its own currentFilters merge.
async function applyBulkFilterPreset(preset) {
  const ids = [...state.selectedIds]
  if (ids.length === 0) return
  await Promise.all(
    ids.map((id) => {
      // Reads baseline, not the (possibly preset-overridden) effective
      // state.library - a multi-select macro has no natural single "which
      // preset" meaning, and it must keep writing pure baseline
      // unconditionally (same as before per-preset overrides existed) so it
      // can't silently corrupt the baseline/override split by merging an
      // override's filters into what gets written back as baseline.
      const entry = state.baselineById.get(id)
      if (!entry) return null
      const merged = {
        ...entry.filters,
        highpassHz: preset.highpassHz ?? 0,
        lowpassHz: preset.lowpassHz ?? 20000,
        gainDb: preset.gainDb ?? 0,
        gateThresholdDb: -80,
        gateRangeDb: 0,
        gateAttackMs: 10,
        gateReleaseMs: 150,
        denoiseEnabled: false,
        denoiseStrengthDb: 12,
        denoiseSampleStartSec: 0,
        denoiseSampleEndSec: 0,
        echoDelayMs: preset.echoDelayMs ?? 0,
        echoDecay: preset.echoDecay ?? 0,
        reverbSizeMs: preset.reverbSizeMs ?? 0,
        reverbMix: preset.reverbMix ?? 0
      }
      return api.library.updateFilters(id, merged)
    })
  )
  // refreshList() re-fetches every entry and reconciles every live source
  // against its (now updated) filters - the same path a Remix Save's
  // library:onChanged already drives, no separate reconcile call needed.
  await refreshList()
}

// { fromHistory: true } = this call is an undo/redo, so it records nothing.
async function changeTags(id, tags, { fromHistory = false } = {}) {
  const entry = state.library.find((s) => s.id === id)
  const before = [...(entry?.tags ?? [])]
  await api.library.updateTags(id, tags)
  await refreshList()
  if (!fromHistory && entry) {
    const after = [...(state.library.find((s) => s.id === id)?.tags ?? tags)]
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      history.push({
        label: `tags of ${entry.name}`,
        ids: [id],
        undo: () => changeTags(id, before, { fromHistory: true }),
        redo: () => changeTags(id, after, { fromHistory: true })
      })
    }
  }
}

// Drag a card in the center to move it in the mix (owner, 2026-11-21: bring
// drag back). Only in Mix order + All sounds, outside select mode, so the
// order you see is the order you change. `place` = which side of the target
// card the cursor was on. The new order autosaves like any mix edit.
function reorderMixByDrop(draggedId, targetId, place = 'before') {
  const before = [...state.included]
  if (!before.includes(draggedId) || !before.includes(targetId)) return
  const after = before.filter((id) => id !== draggedId)
  after.splice(after.indexOf(targetId) + (place === 'after' ? 1 : 0), 0, draggedId)
  if (after.every((id, i) => id === before[i])) return // dropped in place
  applyMixOrder(after)
  history.push({
    label: 'mix order',
    undo: () => applyMixOrder(before),
    redo: () => applyMixOrder(after)
  })
}

function applyMixOrder(ids) {
  orderIncluded(ids)
  autosaveActivePreset()
  render()
}

// Mix order is state.included's insertion order, and currentMixSounds() saves
// the preset's sounds[] in that order. Reorders the Set in place to follow
// `ids`; sounds not in `ids` keep their relative order after them.
function orderIncluded(ids) {
  const listed = ids.filter((id) => state.included.has(id))
  const listedSet = new Set(listed)
  const next = [...listed, ...[...state.included].filter((id) => !listedSet.has(id))]
  state.included.clear()
  for (const id of next) state.included.add(id)
}

async function renameSound(id, name, { fromHistory = false } = {}) {
  const before = state.library.find((s) => s.id === id)?.name
  await api.library.rename(id, name)
  await refreshList()
  if (!fromHistory && before != null) {
    const after = state.library.find((s) => s.id === id)?.name ?? name
    if (after !== before) {
      history.push({
        label: `rename ${before}`,
        ids: [id],
        undo: () => renameSound(id, before, { fromHistory: true }),
        redo: () => renameSound(id, after, { fromHistory: true })
      })
    }
  }
}

// Sound Groups (see AudioEngine.js's SoundGroupChain) - a right-click menu
// on a sound row, requested directly ("accessible on a right click context
// menu, on the mixer tab"). Groups are scoped to a preset, so this only
// works once one is loaded; membership toggles write straight through
// (no draft/Save step, unlike a group's own filters/EQ, which are edited in
// the Preset Remix plugin's "Sound Groups" section) and broadcast
// noctivago:sound-groups-changed so any other live view (Preset Remix, this
// same Mixer if the edited preset is the active one) picks up the change.
async function openSoundContextMenu(id, evt) {
  const entry = state.library.find((s) => s.id === id)
  if (!entry) return
  const presets = await api.presets.list()
  const items = []
  // Only while the Remix plugin is installed and on; its tab panel is how we
  // know. Remix listens for noctivago:edit-sound, switches to its own tab
  // and opens the sound in Sound mode.
  if (document.querySelector('.tab-panel[data-tab-id="remix"]')) {
    items.push({ label: 'Edit in Remix', icon: 'remix', onClick: () => window.dispatchEvent(new CustomEvent('noctivago:edit-sound', { detail: { soundId: id } })) })
    items.push({ separator: true })
  }
  const actions = {
    toggleIncluded: () => toggleIncluded(id),
    toggleSolo: () => toggleSolo(id),
    toggleMute: () => toggleMute(id),
    resetVolume: () => {
      changeVolume(id, DEFAULT_VOLUME)
      render()
    },
    rename: () => startRowEdit(id, 'name'),
    editTags: () => startRowEdit(id, 'tags'),
    duplicate: () => duplicateSoundFromMenu(entry),
    showInFolder: () => api.library.showInFolder(id),
    remove: () => removeSound(id)
  }
  const toItem = (item) => (item.separator ? item : { label: item.label, icon: item.icon, hint: item.hint, danger: item.danger, disabled: item.disabled, onClick: actions[item.action] })
  const menuState = {
    status: entry.status,
    loading: state.loading.has(id),
    included: state.included.has(id),
    muted: state.mutedSounds.has(id),
    soloed: state.soloedSoundId === id,
    volume: state.volumes.get(id) ?? DEFAULT_VOLUME
  }
  items.push(...soundMenuItems(menuState).map(toItem), { separator: true })
  items.push({ label: 'Presets', icon: 'preset', submenu: presetSubmenu(presets, entry, menuState), disabled: presets.length === 0 }, { separator: true })
  items.push(...groupMenuItems(id))
  items.push({ separator: true }, toItem(REMOVE_MENU_ITEM))
  openContextMenu(evt.clientX, evt.clientY, items)
}

function presetSubmenu(presets, entry, menuState) {
  return presetMenuItems(presets, entry.id, state.activePresetId, menuState.included).map((item) => ({
    label: item.label,
    icon: item.icon,
    disabled: item.presetId === state.activePresetId && (entry.status === 'missing' || menuState.loading),
    onClick: () => toggleSoundInPreset(item.presetId, entry.id)
  }))
}

// The loaded preset's sounds are the mix, so that one goes through the
// normal add/remove (autosave writes it back). Any other preset is written
// directly.
async function toggleSoundInPreset(presetId, soundId) {
  if (presetId === state.activePresetId) {
    await toggleIncluded(soundId)
    return
  }
  const preset = (await api.presets.list()).find((p) => p.id === presetId)
  if (!preset) return
  const volume = state.volumes.get(soundId) ?? DEFAULT_VOLUME
  await api.presets.updateSounds(presetId, togglePresetSound(preset.sounds ?? [], soundId, volume))
}

// Rename… / Edit tags… open the row's own inline editor. The request rides
// one render; SoundRow opens the editor when its token changes.
let rowEditToken = 0
function startRowEdit(id, field) {
  state.editRequest = { id, field, token: ++rowEditToken }
  render()
  state.editRequest = null
}

function groupMenuItems(id) {
  if (!state.activePresetId) return [{ label: 'Load a preset to use Sound Groups', icon: 'group', disabled: true }]
  const presetId = state.activePresetId
  const groups = state.groups
  const currentGroupId = groups.find((g) => g.soundIds.includes(id))?.id ?? null
  const items = groups.map((g) => ({ label: g.name, icon: g.id === currentGroupId ? 'check' : 'group', onClick: () => toggleGroupMembership(presetId, g.id, id) }))
  if (groups.length > 0) items.push({ separator: true })
  items.push({ label: 'New group with this sound…', icon: 'add', onClick: () => openCreateGroupDialog(presetId, id) })
  if (currentGroupId) {
    items.push({ label: 'Remove from group', icon: 'leave', onClick: () => toggleGroupMembership(presetId, currentGroupId, id) })
  }
  return items
}

// Same file, separate settings. Lands right under the original in the
// custom order, not at the bottom of the library.
async function duplicateSoundFromMenu(entry) {
  const copy = await api.library.duplicateSound(entry.id, { name: duplicateName(entry.name, state.library.map((s) => s.name)) })
  if (!copy) return
  const order = sortForDisplay(state.library, 'custom').map((e) => e.id)
  order.splice(order.indexOf(entry.id) + 1, 0, copy.id)
  await api.library.reorderSounds(order)
  await refreshList()
}

// A sound belongs to at most one group per preset - joining group B leaves
// whatever group it was already in (a simple, single-bus routing model;
// see AudioEngine.destinationForSound). Clicking the already-checked group
// again removes it instead (the toggle half of "toggle").
//
// Queued onto _groupMembershipQueue rather than fired directly (self-review,
// v0.1.149): right-clicking two different sounds' context menus in quick
// succession used to read-then-write groups independently, so the second
// write could silently clobber the first (the exact race already caught and
// fixed once for the Remix tab's own group editor - this sibling
// implementation had the identical shape and was missed). Reads state.groups
// fresh when the queued call actually executes (not a menu-open-time
// snapshot, which could be stale by the time the user clicks an item) and
// writes the real IPC response straight back to state.groups before the
// next queued call can run, rather than depending on the redundant
// sound-groups-changed round-trip's own timing.
let _groupMembershipQueue = Promise.resolve()
function queueGroupWrite(write) {
  const done = _groupMembershipQueue.then(write)
  // One failed write must not stop every later one.
  _groupMembershipQueue = done.catch(() => {})
  return done
}
function toggleGroupMembership(presetId, groupId, soundId) {
  return queueGroupWrite(() => toggleGroupMembershipNow(presetId, groupId, soundId))
}

async function toggleGroupMembershipNow(presetId, groupId, soundId) {
  const current = presetId === state.activePresetId ? state.groups : (await api.presets.list()).find((p) => p.id === presetId)?.groups ?? []
  let wasAlreadyMember = false
  const updated = current.map((g) => {
    if (g.id === groupId) {
      wasAlreadyMember = g.soundIds.includes(soundId)
      return { ...g, soundIds: wasAlreadyMember ? g.soundIds.filter((s) => s !== soundId) : [...g.soundIds, soundId] }
    }
    return { ...g, soundIds: g.soundIds.filter((s) => s !== soundId) }
  })
  const saved = await api.presets.updateGroups(presetId, updated)
  if (presetId === state.activePresetId) {
    state.groups = saved?.groups ?? updated
    engine.setSoundGroups(state.groups)
    renderMixHead(libraryNow()) // the head counts groups
    for (const [id, source] of state.sources) engine.routeSound(id, source)
    render()
  }
  // joinedSoundId: only set when this call actually just added soundId to a
  // group (not when it removed it) - see the sound-groups-changed
  // listener's own comment for why this needs to be the *specific* sound,
  // not every current member.
  window.dispatchEvent(new CustomEvent('noctivago:sound-groups-changed', { detail: { presetId, joinedSoundId: wasAlreadyMember ? null : soundId } }))
}

let pendingGroupCreate = null // { presetId, soundId }

function openCreateGroupDialog(presetId, soundId) {
  pendingGroupCreate = { presetId, soundId }
  els.groupCreateName.value = ''
  showModal(els.groupCreateDialog)
  els.groupCreateName.focus()
}

els.groupCreateCancel.addEventListener('click', () => {
  pendingGroupCreate = null
  hideModal(els.groupCreateDialog)
})

els.groupCreateConfirm.addEventListener('click', async () => {
  if (!pendingGroupCreate) return
  const name = els.groupCreateName.value.trim() || 'Group'
  const { presetId, soundId } = pendingGroupCreate
  // Fetched fresh here rather than trusting whatever was captured when the
  // context menu was opened - this dialog can sit open for a while (the
  // user typing a name), long enough for a real staleness gap against
  // groups changed elsewhere in the meantime.
  const current = presetId === state.activePresetId ? state.groups : (await api.presets.list()).find((p) => p.id === presetId)?.groups ?? []
  const newGroup = { name, soundIds: [soundId], filters: { highpassHz: 0, lowpassHz: 20000, gainDb: 0, eq: [] } }
  const saved = await api.presets.updateGroups(presetId, [...current, newGroup])
  if (presetId === state.activePresetId) {
    state.groups = saved?.groups ?? [...current, newGroup]
    engine.setSoundGroups(state.groups)
    renderMixHead(libraryNow()) // the head counts groups
    for (const [id, source] of state.sources) engine.routeSound(id, source)
    render()
  }
  window.dispatchEvent(new CustomEvent('noctivago:sound-groups-changed', { detail: { presetId, joinedSoundId: soundId } }))
  pendingGroupCreate = null
  hideModal(els.groupCreateDialog)
})

els.groupCreateName.addEventListener('keydown', (evt) => {
  if (evt.key === 'Enter') els.groupCreateConfirm.click()
  else if (evt.key === 'Escape') els.groupCreateCancel.click()
})

// Snapshot of the exact loop points + filters a BufferSoundSource's decoded
// AudioBuffer was baked from - stashed on the source at creation time (see
// tryCreateBufferSource) and compared against the entry's *current* values
// below. Re-saving a sound that was already buffer-eligible (trim it again,
// tweak a filter again) stays buffer-eligible both before and after - the
// boolean "should this be buffer mode" never flips - so without this check
// reconcileSource had no way to notice the live AudioBuffer itself had gone
// stale, and kept playing the *previous* bake indefinitely. Matches
// loopClipEligible's own comparison fields.
// Mirrors library.js's normalizeSpeedPitch - undefined (predates this
// field) and an explicit neutral object must compare equal.
function normalizeSpeedPitch(speedPitch) {
  return JSON.stringify({
    speed: speedPitch?.speed ?? 1,
    pitchSemitones: speedPitch?.pitchSemitones ?? 0,
    reversed: speedPitch?.reversed ?? false,
    dopplerEnabled: speedPitch?.dopplerEnabled ?? false,
    dopplerClosestFraction: speedPitch?.dopplerClosestFraction ?? 0.5,
    dopplerIntensitySemitones: speedPitch?.dopplerIntensitySemitones ?? 5,
    dopplerReversed: speedPitch?.dopplerReversed ?? false,
    dopplerSharpness: speedPitch?.dopplerSharpness ?? 0.5
  })
}

// Scatter mode (see library.js's addSound) plays the trim as one-shots, not
// back-to-back, so the crossfade+rotation a looped clip needs to hide its
// own wrap point would be actively wrong - forcing the *effective* crossfade
// to 0 reuses renderLoopClip unchanged (0 already means "plain trim, no
// rotation") instead of a second bake pipeline. Mirrors library.js's own
// effectiveCrossfadeSeconds exactly - keep both in sync if this ever changes.
function effectiveCrossfadeSeconds(entry) {
  if (entry.playMode === 'scatter' || entry.playMode === 'scheduled' || entry.speedPitch?.dopplerEnabled) return 0
  return entry.crossfadeSeconds
}

function bufferBakeSnapshot(entry) {
  return JSON.stringify({
    loopStart: entry.loopStart,
    loopEnd: entry.loopEnd,
    filters: entry.filters,
    crossfadeSeconds: effectiveCrossfadeSeconds(entry),
    speedPitch: normalizeSpeedPitch(entry.speedPitch)
  })
}

// BUG FIX (2026-08-16): saving new filters or a new trim in the Remix plugin
// updates the library entry, but a sound already in the mix already has a
// live source object (state.sources keeps it around across pause too, not
// just while actively playing) built from the *old* values - nothing was
// ever telling that live source about the change. This reconciles every
// live source against the freshly-fetched entry on each refresh: a
// stream-mode source gets its filters/loop points updated smoothly in
// place; a mismatch in which *kind* of source an entry should now use (e.g.
// a clip just got baked, or edited without re-baking so it's no longer
// buffer-eligible) swaps the source entirely, since BufferSoundSource has
// no live-update path for baked-in loop points (see its setLoopPoints
// no-op) - and neither does re-baking *again* while already in buffer mode,
// which is exactly the case the boolean-only check above originally missed
// (reported live: re-trimming an already-baked sound kept playing the old
// clip until a full app restart forced a fresh decode).
// Four possible source kinds, crossing playMode ('loop' | 'scatter') with
// whether a baked clip is currently usable - see getOrCreateSource/
// tryCreateBufferSource for what actually gets constructed for each.
function desiredSourceKind(entry) {
  const buffer = loopClipEligible(entry)
  if (entry.playMode === 'scatter') return buffer ? 'scatter-buffer' : 'scatter-stream'
  if (entry.playMode === 'scheduled') return buffer ? 'scheduled-buffer' : 'scheduled-stream'
  return buffer ? 'loop-buffer' : 'loop-stream'
}

// "Sync it up with" - two or more scatter sounds sharing a non-empty
// scatter.syncGroup always fire together (one starts, all start). Wired as
// each real (non-ephemeral) scatter source's onShotStart callback at
// construction (see tryCreateBufferSource/getOrCreateSource), fired for
// both a natural gap-elapsed shot and an explicit test-fire click - the
// silent:true fireNow() call below deliberately skips the fired source's
// own onShotStart, which is what keeps a sync group from cascading into an
// infinite ping-pong between its own members instead of a single, one-level
// propagation from whichever member actually triggered it.
function propagateSync(firedId) {
  const firedEntry = state.library.find((e) => e.id === firedId)
  const group = firedEntry?.scatter?.syncGroup
  if (!group) return
  for (const id of state.included) {
    if (id === firedId) continue
    const entry = state.library.find((e) => e.id === id)
    if (entry?.playMode !== 'scatter' || entry.scatter?.syncGroup !== group) continue
    state.sources.get(id)?.fireNow?.({ silent: true })
  }
}

// Sound Group drift rules (v0.1.217 pan override, v0.1.218 "each sound on
// its own") - see src/shared/groupDrift.js. Uses the group's live Remix
// preview when one is in progress, else its saved filters.
function groupFluctuationFor(soundId) {
  const group = state.groups.find((g) => g.soundIds?.includes(soundId))
  if (!group) return null
  const filters = state.groupFilterPreviews.has(group.id) ? state.groupFilterPreviews.get(group.id) : group.filters
  return filters?.fluctuation ?? null
}

function effectiveFluctuation(entry) {
  return effectiveMemberFluctuation(entry.fluctuation, groupFluctuationFor(entry.id))
}

function groupFluctuationForGroup(groupId) {
  const group = state.groups.find((g) => g.id === groupId)
  const filters = state.groupFilterPreviews.has(groupId) ? state.groupFilterPreviews.get(groupId) : group?.filters
  return filters?.fluctuation ?? null
}

function effectiveScatter(entry) {
  return applyGroupShotOverride(entry.scatter, groupFluctuationFor(entry.id))
}

function effectiveSchedule(entry) {
  return applyGroupShotOverride(entry.schedule, groupFluctuationFor(entry.id))
}

// Whether a live source still matches what `entry` currently calls for -
// shared by reconcileSource (below) and getOrCreateSource's cache-reuse
// branch, which needs the exact same check before it can trust a cached
// source rather than only routing it (see that function's own comment).
function sourceNeedsSwap(entry, source) {
  const desiredKind = desiredSourceKind(entry)
  const isBuffer = desiredKind === 'loop-buffer' || desiredKind === 'scatter-buffer' || desiredKind === 'scheduled-buffer'
  const bufferIsStale = isBuffer && source.kind === desiredKind && source.bakeSnapshot !== bufferBakeSnapshot(entry)
  return desiredKind !== source.kind || bufferIsStale
}

// Brings an already-correct-kind source's live params in line with `entry`
// (filters/loop points/speed/crossfade/scatter/schedule/fluctuation) -
// split out of reconcileSource so getOrCreateSource's cache-reuse branch can
// call it too, without also re-running the swap decision reconcileSource
// itself already made.
function patchSourceSettings(entry, source, desiredKind) {
  // Fluctuation (v0.1.164) is playback-time only, never baked - so unlike
  // filters it applies to buffer-mode sources too, and it's reconciled here
  // for every source kind that supports it rather than inside one branch.
  const fluctuation = effectiveFluctuation(entry)
  if (source.hasFluctuation && !source.hasFluctuation(fluctuation)) {
    source.setFluctuation(fluctuation)
  }

  if (desiredKind === 'loop-stream') {
    if (!source.hasFilters(entry.filters)) source.setFilters(entry.filters)
    if (!source.hasLoopPoints(entry.loopStart, entry.loopEnd)) source.setLoopPoints(entry.loopStart, entry.loopEnd)
    if (!source.hasSpeed(entry.speedPitch?.speed)) source.setSpeed(entry.speedPitch?.speed)
    if (!source.hasCrossfadeSeconds(entry.crossfadeSeconds)) source.setCrossfadeSeconds(entry.crossfadeSeconds)
  } else if (desiredKind === 'scatter-stream') {
    if (!source.hasFilters(entry.filters)) source.setFilters(entry.filters)
    if (!source.hasLoopPoints(entry.loopStart, entry.loopEnd)) source.setLoopPoints(entry.loopStart, entry.loopEnd)
    if (!source.hasScatterConfig(effectiveScatter(entry))) source.setScatterConfig(effectiveScatter(entry))
  } else if (desiredKind === 'scatter-buffer') {
    if (!source.hasScatterConfig(effectiveScatter(entry))) source.setScatterConfig(effectiveScatter(entry))
  } else if (desiredKind === 'scheduled-stream') {
    if (!source.hasFilters(entry.filters)) source.setFilters(entry.filters)
    if (!source.hasLoopPoints(entry.loopStart, entry.loopEnd)) source.setLoopPoints(entry.loopStart, entry.loopEnd)
    if (!source.hasScheduleConfig(effectiveSchedule(entry))) source.setScheduleConfig(effectiveSchedule(entry))
  } else if (desiredKind === 'scheduled-buffer') {
    if (!source.hasScheduleConfig(effectiveSchedule(entry))) source.setScheduleConfig(effectiveSchedule(entry))
  }
}

function reconcileSource(entry) {
  const source = state.sources.get(entry.id)
  if (!source) return

  if (sourceNeedsSwap(entry, source)) {
    swapSource(entry)
    return
  }

  patchSourceSettings(entry, source, desiredSourceKind(entry))
}

function swapSource(entry) {
  const wasPlaying = state.playing.has(entry.id)
  state.sources.get(entry.id)?.dispose()
  state.sources.delete(entry.id)
  if (wasPlaying) {
    state.playing.delete(entry.id)
    startPlayback(entry.id, entry)
  }
}

// Set true once state.included has been seeded from the persisted per-sound
// `included` flags. Only the very first library load does this - after that
// state.included is authoritative and kept in sync with disk by
// startPlayback/toggleIncluded, so re-seeding on every tab-switch
// refreshList() would risk a fire-and-forget persistIncluded() write that
// hasn't landed yet clobbering an in-session change.
let includedSeeded = false

// Per-preset sound overrides (planned 2026-09-12, "presets as primary
// context"): merges the active preset's own per-sound overrides on top of
// each sound's baseline into state.library, so every existing read site
// below (reconcileSource, desiredSourceKind, getOrCreateSource,
// loopClipEligible, bufferBakeSnapshot, maybeAutoBake, tryCreateBufferSource,
// testFireOneShot, propagateSync, and loadPresetInner's own per-item lookup)
// can keep reading entry.filters/entry.loopStart/etc. exactly as before -
// they're all now transparently reading the *effective* view instead of raw
// baseline, with zero changes needed to any of their bodies. Only
// applyBulkFilterPreset reads state.baselineById directly instead (see its
// own comment for why). Recomputed on refreshList() and whenever the active
// preset (or its sounds/overrides) changes.
function recomputeEffectiveLibrary() {
  const overridesById = new Map([
    ...Object.entries(state.activePresetRemovedOverrides),
    ...state.activePresetSounds.filter((s) => s.overrides).map((s) => [s.soundId, s.overrides])
  ])
  state.library = [...state.baselineById.values()].map((entry) => applySoundOverride(entry, overridesById.get(entry.id)))
}

async function refreshList() {
  const baseline = await api.library.list()
  state.baselineById = new Map(baseline.map((entry) => [entry.id, entry]))
  // BUG FIX (reported: "opened the app after an update and no preset was
  // playing nor loaded - hit play and nothing played"). "In mix" membership
  // is persisted per-sound (persistIncluded), but state.included - the Set
  // "Play all" iterates and every row's In Mix / Add label reads - was only
  // ever populated by startPlayback/toggleIncluded during a session, or by
  // maybeResumeOnLaunch (which only runs when the app was actually *playing*,
  // not merely paused, on close). So closing the app while paused dropped the
  // whole mix: every sound showed "Add", the Current Mix section was empty,
  // and Play all had nothing to start. Seed it from the persisted flags,
  // once, on the first load (missing sounds excluded, matching
  // maybeResumeOnLaunch).
  if (!includedSeeded) {
    for (const entry of baseline) {
      if (entry.included && entry.status !== 'missing') state.included.add(entry.id)
    }
    includedSeeded = true
  }
  for (const entry of baseline) {
    // Seeds state.volumes from the persisted value the first time this
    // entry is seen in a session (e.g. right after app startup, when
    // state.volumes is empty) - never overwrites a value already set this
    // session, so it doesn't fight an in-progress slider drag.
    if (!state.volumes.has(entry.id)) state.volumes.set(entry.id, entry.volume ?? DEFAULT_VOLUME)
  }
  recomputeEffectiveLibrary()
  for (const entry of state.library) reconcileSource(entry)
  render()
}

function loopClipEligible(entry) {
  return (
    entry.loopClipReady === true &&
    entry.loopClipStart === entry.loopStart &&
    entry.loopClipEnd === entry.loopEnd &&
    JSON.stringify(entry.loopClipFilters) === JSON.stringify(entry.filters) &&
    entry.loopClipCrossfadeSeconds === effectiveCrossfadeSeconds(entry) &&
    normalizeSpeedPitch(entry.loopClipSpeedPitch) === normalizeSpeedPitch(entry.speedPitch)
  )
}

// BUG FIX: a sound never opened and saved in the Remix plugin had no baked
// loop clip at all, so it always hard-looped the *entire* file via
// LocalFileSoundSource's plain seek-back - fine if the file happens to
// already loop cleanly on its own, audibly abrupt otherwise (that's the
// whole reason the crossfaded bake exists). This used to only matter for
// sounds someone manually dragged into Remix; watch-folder auto-import (and
// folder-as-preset, and a plain add) never touch Remix at all, so
// bulk-imported sounds could stay permanently un-smoothed - reported by the
// user as "loops are REALLY abrupt" right after watch-folder shipped, since
// bulk-importing without ever visiting Remix went from rare to the default
// way sounds get added. Bakes a full-file loop clip automatically the first
// time a never-baked, cap-eligible sound actually plays - the exact same
// renderLoopClip Remix's own Save button calls, just triggered implicitly.
// reconcileSource (already run on every refreshList) picks up the result
// and swaps the live source over to BufferSoundSource with zero additional
// code, same as any other filter/loop-point change.
//
// BUG FIX (v0.1.223): this used to skip any sound that had *ever* been
// baked, so a clip that went stale (a preset override changed without a
// Remix save, another preset's settings baked over the shared clip, a
// Remix render that failed) left the sound streaming for good - no Pitch,
// Reverse, Doppler or noise reduction, and a rougher seam. It now re-bakes
// whenever the clip doesn't match the sound's current effective settings.
function maybeAutoBake(entry) {
  if (loopClipEligible(entry) || autoBaking.has(entry.id)) return
  const loopEnd = entry.loopEnd ?? entry.durationSeconds
  if (loopEnd == null) return
  if (loopEnd - entry.loopStart > MAX_BUFFER_CLIP_SECONDS) return
  const snapshot = bufferBakeSnapshot(entry)
  if (autoBakedSnapshots.get(entry.id) === snapshot) return
  autoBakedSnapshots.set(entry.id, snapshot)

  autoBaking.add(entry.id)
  api.audio
    .renderLoopClip(entry.id, {
      loopStart: entry.loopStart,
      loopEnd,
      filters: entry.filters,
      crossfadeSeconds: effectiveCrossfadeSeconds(entry),
      speedPitch: entry.speedPitch
    })
    .then((result) => {
      if (result.ok) refreshList()
    })
    .catch((err) => console.error('Auto-bake failed', entry.name, err))
    .finally(() => autoBaking.delete(entry.id))
}

// Tries the small pre-rendered loop clip (native, sample-accurate looping;
// trimmed and filtered by the Remix plugin, see plugins/editor/). Returns
// null on any failure so the caller falls back to streaming the original
// file — this is what keeps the feature safe even if ffmpeg is missing or
// the clip is corrupt.
async function tryCreateBufferSource(entry, { oneShot = false } = {}) {
  const isScatter = entry.playMode === 'scatter'
  const isScheduled = entry.playMode === 'scheduled'
  try {
    // presetId (planned 2026-09-12, "presets as primary context"): lets the
    // main process check bake-eligibility against this preset's effective
    // (possibly overridden) view of the sound, not just its raw baseline -
    // see library.js's getLoopClipPathForId.
    const response = await fetch(`sound://${entry.id}?variant=clip&presetId=${state.activePresetId ?? ''}`)
    if (!response.ok) return null
    const arrayBuffer = await response.arrayBuffer()
    const audioBuffer = await engine.context.decodeAudioData(arrayBuffer)
    const volume = state.volumes.get(entry.id) ?? DEFAULT_VOLUME
    let source
    if (isScatter) {
      source = new BufferScatterSource(engine, { audioBuffer, volume, scatter: effectiveScatter(entry), oneShot })
      if (!oneShot) source.onShotStart = () => propagateSync(entry.id)
    } else if (isScheduled) {
      source = new BufferScheduledSource(engine, { audioBuffer, volume, schedule: effectiveSchedule(entry) })
    } else {
      source = new BufferSoundSource(engine, { audioBuffer, volume, fluctuation: effectiveFluctuation(entry) })
    }
    source.kind = isScatter ? 'scatter-buffer' : isScheduled ? 'scheduled-buffer' : 'loop-buffer'
    source.bakeSnapshot = bufferBakeSnapshot(entry)
    return source
  } catch (err) {
    console.error('Failed to decode loop clip, falling back to streaming', entry.name, err)
    return null
  }
}

const sourceInFlight = createInFlight()
function getOrCreateSource(entry) {
  return sourceInFlight(entry.id, () => buildOrReuseSource(entry))
}

async function buildOrReuseSource(entry) {
  let source = state.sources.get(entry.id)
  // routeSound is idempotent (a no-op once already routed correctly, see its
  // own comment in AudioEngine.js) - calling it here too, not just right
  // after a fresh source is constructed below, means a cached source's Sound
  // Groups routing self-heals on every access instead of depending on every
  // future group-membership change remembering to loop over state.sources
  // and re-route each one by hand.
  //
  // BUG FIX: a cached source used to be trusted on its settings as much as
  // its routing - but nothing actually re-checks settings just by playing a
  // sound, only specific edit-time bridge events do (sound-override-changed,
  // sound-baseline-changed, sound-fluctuation-changed, sound-groups-changed).
  // A source sitting paused (stopPlayback never disposes it - see its own
  // comment) stays in state.sources indefinitely, so any edit path that
  // reaches this entry without going through one of those specific events -
  // or a future one that doesn't yet exist - left the *next* play (a toggle
  // back on, or the global Play-all resume loop, which calls startPlayback
  // for every included sound without reconciling any of them first) silently
  // serving stale filters/speed/pitch/loop-points/scatter-or-schedule config,
  // or a stale baked clip, with no self-heal short of some *other* action
  // happening to sweep the whole library (switching presets, a group
  // membership change, a tab-switch refresh) - reported directly as sounds
  // playing with the wrong settings, or in one case likely silence (a stale
  // buffer clip surviving what should have been a swap). Same "don't trust
  // the cache, verify on every access" fix as the routeSound call above,
  // now applied to what the source actually plays, not just where it's
  // plugged in.
  if (source) {
    if (sourceNeedsSwap(entry, source)) {
      source.dispose()
      state.sources.delete(entry.id)
      source = null
    } else {
      patchSourceSettings(entry, source, desiredSourceKind(entry))
      engine.routeSound(entry.id, source)
      return source
    }
  }

  if (loopClipEligible(entry)) {
    source = await tryCreateBufferSource(entry)
  }

  if (!source) {
    const isScatter = entry.playMode === 'scatter'
    const isScheduled = entry.playMode === 'scheduled'
    const volume = state.volumes.get(entry.id) ?? DEFAULT_VOLUME
    source = isScatter
      ? new StreamScatterSource(engine, {
          soundId: entry.id,
          loopStart: entry.loopStart,
          loopEnd: entry.loopEnd,
          volume,
          filters: entry.filters,
          scatter: effectiveScatter(entry)
        })
      : isScheduled
        ? new StreamScheduledSource(engine, {
            soundId: entry.id,
            loopStart: entry.loopStart,
            loopEnd: entry.loopEnd,
            volume,
            filters: entry.filters,
            schedule: effectiveSchedule(entry)
          })
        : new LocalFileSoundSource(engine, {
            soundId: entry.id,
            loopStart: entry.loopStart,
            loopEnd: entry.loopEnd,
            volume,
            filters: entry.filters,
            speed: entry.speedPitch?.speed,
            crossfadeSeconds: entry.crossfadeSeconds,
            fluctuation: effectiveFluctuation(entry)
          })
    source.kind = isScatter ? 'scatter-stream' : isScheduled ? 'scheduled-stream' : 'loop-stream'
    if (isScatter) source.onShotStart = () => propagateSync(entry.id)

    const duration = await source.waitForMetadata()
    if (!Number.isFinite(duration)) {
      source.dispose()
      throw new Error('Unable to read audio metadata')
    }

    if (entry.durationSeconds == null) {
      await api.library.updateMeta(entry.id, { durationSeconds: duration })
      entry.durationSeconds = duration
      if (entry.loopEnd == null) {
        entry.loopEnd = duration
        source.setLoopPoints(entry.loopStart, duration)
      }
    }

    maybeAutoBake(entry)
  }

  state.sources.set(entry.id, source)
  engine.routeSound(entry.id, source)
  return source
}

// Persists which sounds are in the mix and whether the mix is currently
// playing at all, so a restart can rebuild the same state - see
// maybeResumeOnLaunch. Called on every transition rather than once at quit
// time, since there's no reliable synchronous main<->renderer round-trip at
// the exact moment the app closes; whatever these last said is already
// correct by the time it matters.
function persistIncluded(id, included) {
  api.library.updateIncluded(id, included)
}

function persistPlayingState() {
  const playing = state.playing.size > 0
  api.settings.setWasPlayingOnClose(playing)
  window.noctivago.playback.reportState(playing)
}

// Starts actual playback of a sound and marks it included+playing. Used by
// the per-sound toggle, "Play all", and preset loading.
// Muting is a separate on/off flag layered on top of state.volumes, not a
// destructive "set volume to 0" - unmuting always restores exactly whatever
// the slider was already showing (see state.mutedSounds above).
function effectiveVolume(id) {
  return state.mutedSounds.has(id) ? 0 : (state.volumes.get(id) ?? DEFAULT_VOLUME)
}

// True from a pause of the whole mix until something is played again. Sounds
// load one after the other, so without it a pause in the middle of a preset
// load (or the sleep timer firing then) only stopped the ones already started
// and the rest began playing right after.
let mixPaused = false

function pauseMix() {
  mixPaused = true
  for (const id of [...state.playing]) stopPlayback(id)
  render()
}

const starts = createStartTickets()

// The sound left the mix (or the library) while it loads: that load must not
// put it back.
function cancelStart(id) {
  starts.drop(id)
  state.loading.delete(id)
}

// The end of a cancelled start. A newer start of the same sound shares the
// source, so then it is left alone.
function leaveUnstarted(id, source) {
  if (starts.running(id)) return
  source.pause()
  if (!pendingDeletes.has(id)) return
  source.dispose()
  if (state.sources.get(id) === source) state.sources.delete(id)
}

// If the mix is paused while the sound loads, it joins the mix without playing.
// `edit: false` = a preset load, whose sounds are the preset's own.
async function startPlayback(id, entry, { edit = true } = {}) {
  const ticket = starts.take(id)
  state.errors.delete(id)
  state.loading.add(id)
  render()
  try {
    const source = await getOrCreateSource(entry)
    if (!starts.holds(id, ticket)) return leaveUnstarted(id, source)
    if (!state.volumes.has(id)) state.volumes.set(id, entry.volume ?? DEFAULT_VOLUME)
    source.setVolume(effectiveVolume(id))
    if (!mixPaused) await source.play()
    if (!starts.holds(id, ticket)) return leaveUnstarted(id, source)
    const newlyIncluded = !state.included.has(id)
    if (mixPaused) source.pause()
    else state.playing.add(id)
    state.included.add(id)
    persistIncluded(id, true)
    persistPlayingState()
    if (newlyIncluded && edit) autosaveActivePreset()
  } catch (err) {
    if (!starts.holds(id, ticket)) return
    console.error('Failed to play sound', entry.name, err)
    state.errors.set(id, 'Could not decode this audio file.')
    state.included.delete(id)
    persistIncluded(id, false)
  } finally {
    if (starts.holds(id, ticket)) cancelStart(id)
    render()
  }
}

function stopPlayback(id) {
  state.sources.get(id)?.pause()
  state.playing.delete(id)
  persistPlayingState()
}

// The per-sound button toggles mix membership. Turning a sound on plays it
// immediately; turning it off stops it. This stays in sync through a global
// pause because the button reflects `included`, not `playing`.
// { fromHistory: true } = this call is an undo/redo, so it records nothing.
async function toggleIncluded(id, { fromHistory = false } = {}) {
  const entry = state.library.find((s) => s.id === id)
  // A sound still loading can be taken out, not added twice.
  if (!entry || entry.status === 'missing' || (state.loading.has(id) && !state.included.has(id))) return

  if (state.included.has(id)) {
    cancelStart(id)
    state.included.delete(id)
    persistIncluded(id, false)
    autosaveActivePreset()
    stopPlayback(id)
    render()
    if (!fromHistory) recordIncludedChange(id, entry.name, false)
    return
  }

  mixPaused = false
  await engine.resume()
  await startPlayback(id, entry)
  if (!fromHistory && state.included.has(id)) recordIncludedChange(id, entry.name, true)
}

// History entry for a sound going in (added) or out of the mix. Undo and redo
// call toggleIncluded again, so audio, render and preset autosave follow. A
// card taken out from the center stays dimmed ("leaving"); undo clears that.
function recordIncludedChange(id, name, added) {
  const back = async (wantIn) => {
    if (state.included.has(id) === wantIn) return
    // Only re-doing a "take out" leaves the dimmed card; undoing an add just removes it.
    if (!wantIn && !added) state.mixLeaving.add(id)
    else state.mixLeaving.delete(id)
    await toggleIncluded(id, { fromHistory: true })
  }
  history.push({
    label: added ? `add ${name} to the mix` : `remove ${name} from the mix`,
    ids: [id],
    undo: () => back(!added),
    redo: () => back(added)
  })
}

function soundNameOf(id) {
  return state.library.find((s) => s.id === id)?.name ?? 'sound'
}

// BUG FIX: per-sound volume was tracked only in this in-memory Map, never
// persisted - every app restart silently reset every sound's volume back to
// the 0.7 default, reported directly by the user. The live audio update
// stays immediate (every slider tick); the actual disk write is debounced
// since a drag fires many 'input' events per second and there's no need to
// hit electron-store's synchronous file write that often.
const volumeSaveTimers = new Map()
const VOLUME_SAVE_DEBOUNCE_MS = 400

function changeVolume(id, volume, { fromHistory = false } = {}) {
  if (!fromHistory) {
    // One drag = one entry (mergeKey); undo goes back to the value and mute
    // state from before the drag started.
    const wasMuted = state.mutedSounds.has(id)
    const before = state.volumes.get(id) ?? DEFAULT_VOLUME
    history.push({
      label: `volume of ${soundNameOf(id)}`,
      mergeKey: `vol:${id}`,
      ids: [id],
      undo: () => {
        changeVolume(id, before, { fromHistory: true })
        if (wasMuted && !state.mutedSounds.has(id)) toggleMute(id, { fromHistory: true })
      },
      redo: () => changeVolume(id, volume, { fromHistory: true })
    })
  }
  state.volumes.set(id, volume)
  // Dragging the slider while muted implicitly unmutes - matches the global
  // volume slider's own identical convention. Rare relative to a normal
  // drag (most volume ticks never touch mutedSounds at all), so this is the
  // only branch of a volume change that triggers a full render() - the
  // common case stays render()-free, same as before, so dragging never
  // reorders/redraws the list mid-drag.
  if (state.mutedSounds.has(id)) {
    state.mutedSounds.delete(id)
    render()
  }
  state.sources.get(id)?.setVolume(effectiveVolume(id))

  clearTimeout(volumeSaveTimers.get(id))
  volumeSaveTimers.set(
    id,
    setTimeout(() => {
      volumeSaveTimers.delete(id)
      api.library.updateVolume(id, volume)
    }, VOLUME_SAVE_DEBOUNCE_MS)
  )
  // A volume tweak on a sound that's part of the loaded preset is a preset
  // edit too - persist it back (only matters when this id is in state.included).
  if (state.included.has(id)) autosaveActivePreset()
  // An undo/redo moves the slider from here, not from a drag.
  if (fromHistory) render()
}

// Sets several sounds' volumes at once without touching mute (unlike
// changeVolume, which unmutes on a drag). Used by the Clip report's fixes.
function setSoundVolumes(volumes) {
  for (const [id, volume] of volumes) {
    state.volumes.set(id, volume)
    state.sources.get(id)?.setVolume(effectiveVolume(id))
    api.library.updateVolume(id, volume)
  }
  autosaveActivePreset()
  render()
}

// Clip report (Clip Diagnostics Design): a red light's click lands here.
function showClipReport({ kind, id, meter }, anchor) {
  const nameOf = (soundId) => state.library.find((s) => s.id === soundId)?.name ?? 'Unknown sound'
  const memberIds = kind === 'group' ? engine.groupMemberIds(id) : kind === 'mix' ? [...state.included] : []
  // Peaks caught at the moment it clipped; a sound's current peak if the
  // snapshot missed it (it started after the clip).
  const members = memberIds.map((soundId) => ({
    id: soundId,
    name: nameOf(soundId),
    peak: meter.blame?.get(soundId) ?? engine.soundMeters.get(soundId)?.maxPeak ?? 0
  }))
  const name = kind === 'sound' ? nameOf(id) : kind === 'group' ? state.groups.find((g) => g.id === id)?.name ?? 'Group' : null
  const report = buildClipReport({ kind, id, name, maxPeak: meter.maxPeak, members })
  const reset = () => (kind === 'mix' ? engine.resetAllMeters() : meter.reset())
  openClipReport(anchor, { report, onFix: (fix) => applyClipFix(fix, reset), onReset: reset })
}

// Applies a Clip report fix, records it as one history entry ("Clip fix") and
// returns its undo. The report's own Undo button steps the history back when
// the fix is still the latest entry, so the two never fall out of step.
async function applyClipFix(fix, resetLight) {
  let rawUndo
  let redo
  if (fix.kind === 'group') {
    let before = null
    let after = null
    await setGroupGainDb(fix.id, (gainDb) => {
      before = gainDb
      after = lowerGroupGainDb(gainDb, fix.lowerDb).gainDb
      return after
    })
    resetLight()
    rawUndo = () => setGroupGainDb(fix.id, () => before)
    redo = () => setGroupGainDb(fix.id, () => after)
  } else {
    const ids = fix.kind === 'sound' ? [fix.id] : [...state.included]
    const before = new Map(ids.map((id) => [id, state.volumes.get(id) ?? DEFAULT_VOLUME]))
    const after = new Map([...before].map(([id, v]) => [id, lowerGain(v, fix.lowerDb)]))
    setSoundVolumes(after)
    resetLight()
    rawUndo = () => setSoundVolumes(before)
    redo = () => setSoundVolumes(after)
  }
  const label = 'Clip fix'
  let pending = null
  const ids = fix.kind === 'group' ? [] : fix.kind === 'sound' ? [fix.id] : [...state.included]
  history.push({ label, ids, undo: () => (pending = rawUndo()), redo })
  return async () => {
    if (history.peekLabels().undo === label) {
      history.undo()
      await pending
    } else {
      await rawUndo()
    }
  }
}

// Same queue as membership edits, so a fix can't race another group write.
function setGroupGainDb(groupId, nextGainDb) {
  return queueGroupWrite(async () => {
    const presetId = state.activePresetId
    if (!presetId) return
    const updated = state.groups.map((g) =>
      g.id === groupId ? { ...g, filters: { ...(g.filters ?? {}), gainDb: nextGainDb(g.filters?.gainDb ?? 0) } } : g
    )
    const saved = await api.presets.updateGroups(presetId, updated)
    if (presetId !== state.activePresetId) return
    state.groups = saved?.groups ?? updated
    engine.setSoundGroups(state.groups)
    renderMixHead(libraryNow()) // the head counts groups
    window.dispatchEvent(new CustomEvent('noctivago:sound-groups-changed', { detail: { presetId, joinedSoundId: null } }))
  })
}

function toggleMute(id, { fromHistory = false } = {}) {
  const wasMuted = state.mutedSounds.has(id)
  if (!fromHistory) {
    history.push({
      label: `${wasMuted ? 'unmute' : 'mute'} ${soundNameOf(id)}`,
      ids: [id],
      undo: () => toggleMute(id, { fromHistory: true }),
      redo: () => toggleMute(id, { fromHistory: true })
    })
  }
  if (wasMuted) state.mutedSounds.delete(id)
  else state.mutedSounds.add(id)
  state.sources.get(id)?.setVolume(effectiveVolume(id))
  render()
}

// Shared by two entry points: each sound row's own Solo button (added
// directly per the owner's own correction - "I meant a solo button for the
// mixer tab. So you can single one audio out vs the multiple that are
// playing," after an initial pass mistakenly scoped this to the Remix tab
// instead) and Remix's Solo button (kept - genuinely still useful for
// auditioning the sound currently open there against the rest of the mix,
// just not the primary ask). Remix has no direct access to this
// module-scoped state - plugins only get the curated window.noctivago IPC
// surface, and mute is deliberately session-only/unpersisted, so there's no
// library data to bridge through either - a plain window CustomEvent
// ('noctivago:solo') is the simplest connection that doesn't require either
// side to import the other.
//
// Single-target solo (like a DAW's own solo buttons, not a solo *group*):
// soloing a second sound while one's already soloed switches the target
// rather than stacking. releaseSolo() is the one path that ever un-mutes
// what solo itself muted, called both by a plain toggle-off and by
// applySolo() itself when the target changes - this makes applySolo(id,
// true) safe to call from either entry point at any time, even mid-solo
// from the *other* one, without ever leaving the new target itself stuck
// muted from the previous solo's own mute pass.
// Shared mechanics for both solo flavors below (single-sound and group) -
// only mutes sounds actually in state.included (muting an excluded sound
// would do nothing audible and could confuse the un-solo step), and only
// ones not already muted, so a sound the user muted by hand stays muted
// after either kind of solo releases. The two *states* (soloedSoundId vs.
// soloedGroupId) stay genuinely separate, not generalized into one - several
// places (SoundRow highlighting) read soloedSoundId as a scalar "is this the
// one" - but there's no reason the mute/unmute loop itself needs two copies.
function muteAllExcept(keepIds, mutedSet) {
  for (const id of state.included) {
    if (keepIds.has(id) || state.mutedSounds.has(id)) continue
    state.mutedSounds.add(id)
    mutedSet.add(id)
    state.sources.get(id)?.setVolume(effectiveVolume(id))
  }
}

function releaseMuted(mutedSet) {
  for (const id of mutedSet) {
    state.mutedSounds.delete(id)
    state.sources.get(id)?.setVolume(effectiveVolume(id))
  }
  mutedSet.clear()
}

// Single-target solo (like a DAW's own solo buttons, not a solo *group*):
// soloing a second sound while one's already soloed switches the target
// rather than stacking. releaseSolo() is the one path that ever un-mutes
// what solo itself muted, called both by a plain toggle-off and by
// applySolo() itself when the target changes - this makes applySolo(id,
// true) safe to call from either entry point at any time, even mid-solo
// from the *other* one, without ever leaving the new target itself stuck
// muted from the previous solo's own mute pass.
function releaseSolo() {
  releaseMuted(state.soloMutedIds)
  state.soloedSoundId = null
}

function applySolo(soloId, active) {
  if (active) {
    // BUG FIX (self-review, v0.1.149): a caught-live-in-review asymmetry -
    // releaseGroupSolo() already released the single-sound solo before
    // taking over, but this direction never released a group solo, so
    // soloing a group then soloing one sound left both active at once
    // (contradicting the "mutually exclusive" doc comment on
    // applyGroupSolo below), with groupSoloMutedIds stuck stale.
    if (state.soloedGroupId) releaseGroupSolo()
    if (state.soloedSoundId && state.soloedSoundId !== soloId) releaseSolo()
    state.soloedSoundId = soloId
    muteAllExcept(new Set([soloId]), state.soloMutedIds)
  } else if (state.soloedSoundId === soloId) {
    releaseSolo()
  }
  render()
}

function toggleSolo(id) {
  applySolo(id, state.soloedSoundId !== id)
}

// Group solo (v0.1.148) - the merged Remix tab's Group-mode "hear just this
// group" Play/Solo button, same shared mechanics as applySolo/releaseSolo
// above but for a set of ids at once. Mutually exclusive with the
// single-sound solo (each releases the other) rather than stacking, since
// "solo this group" and "solo this one sound" are two different answers to
// the same question ("what do I want to hear right now").
function releaseGroupSolo() {
  releaseMuted(state.groupSoloMutedIds)
  state.soloedGroupId = null
  render()
}

function applyGroupSolo(groupId, memberIds) {
  if (state.soloedSoundId) releaseSolo()
  if (state.soloedGroupId && state.soloedGroupId !== groupId) releaseGroupSolo()
  state.soloedGroupId = groupId
  muteAllExcept(new Set(memberIds), state.groupSoloMutedIds)
  render()
}

// "Test fire" button, scatter and scheduled sounds (components/SoundRow.jsx gates it on
// entry.playMode being one of those two) - requested directly for scatter
// ("an override play button on the mixer tab for audios that are played at
// random intervals... to play the audio once when pressed so you can test
// the configuration you set up without having to remove and re-add the
// audio"), extended to scheduled sounds too since they're architecturally
// the same "one-shot, then wait, then repeat" shape and benefit from the
// identical "let me hear it now" need - waiting for a real clock trigger
// just to check a scheduled sound's trim/filters would be far worse. Two
// cases:
//
// - Already live in the mix: fireNow() on the existing source just skips
//   whatever wait is currently pending (a random gap, or time until the
//   next scheduled trigger) and plays a shot immediately - normal cycling
//   resumes on its own right after, same as any other shot.
// - Not currently included at all: builds a throwaway source (same
//   buffer/stream eligibility check real playback uses, so the test
//   accurately reflects what the sound will actually do once added) with
//   oneShot: true, fires exactly one shot, then disposes itself via
//   onOneShotComplete - never touches state.included/state.playing/
//   state.sources, so there's nothing left to remove afterward. Uses
//   fireNow() rather than play() here specifically because a fresh
//   scheduled source's own play() deliberately *waits* for the next real
//   trigger (correct for actually joining the mix) - fireNow() is the one
//   method both source families guarantee fires immediately regardless of
//   whether they were already playing. Always at the sound's own real
//   volume regardless of any lingering mute flag from a previous include -
//   a "let me hear it" action should always be audible.
async function testFireOneShot(id) {
  const entry = state.library.find((s) => s.id === id)
  if (!entry || (entry.playMode !== 'scatter' && entry.playMode !== 'scheduled') || entry.status === 'missing') return

  const existing = state.sources.get(id)
  if (existing) {
    existing.fireNow()
    return
  }

  await engine.resume()
  const volume = state.volumes.get(id) ?? entry.volume ?? DEFAULT_VOLUME
  const isScatter = entry.playMode === 'scatter'
  let source = null
  if (loopClipEligible(entry)) {
    source = await tryCreateBufferSource(entry, { oneShot: true })
  }
  if (!source) {
    source = isScatter
      ? new StreamScatterSource(engine, {
          soundId: entry.id,
          loopStart: entry.loopStart,
          loopEnd: entry.loopEnd,
          volume,
          filters: entry.filters,
          scatter: effectiveScatter(entry),
          oneShot: true
        })
      : new StreamScheduledSource(engine, {
          soundId: entry.id,
          loopStart: entry.loopStart,
          loopEnd: entry.loopEnd,
          volume,
          filters: entry.filters,
          schedule: effectiveSchedule(entry),
          oneShot: true
        })
  }
  source.onOneShotComplete = () => source.dispose()
  try {
    await source.fireNow()
  } catch (err) {
    console.error('Test-fire playback failed', entry.name, err)
    source.dispose()
  }
}

// Desktop 2.0 step 18 (mock screen "undo"): a deleted sound leaves the list
// at once and a toast offers Undo; the library file goes only when the toast
// closes without it. Quitting before then keeps the sound.
// Undo history (plan "Undo history plan", Design 4): one delete action = one
// history entry ("delete Rain", "delete 3 sounds"), undoable while the files
// are pending. When the toast commits the files the entry leaves the history.
const pendingDeletes = new Map()

function removeSound(id) {
  removeSounds([id])
}

function removeSounds(ids) {
  const entries = ids.map((id) => state.library.find((e) => e.id === id)).filter((e) => e && !pendingDeletes.has(e.id))
  if (!entries.length) return
  const one = entries.length === 1
  const batch = {
    ids: entries.map((e) => e.id),
    message: one ? `Deleted "${entries[0].name}"` : `Deleted ${entries.length} sounds`,
    run: 0, // bumped by each (re)start, so an older toast closing never commits a newer delete
    entry: null,
    toast: null
  }
  startDelete(batch)
  batch.entry = history.push({
    label: one ? `delete ${entries[0].name}` : `delete ${entries.length} sounds`,
    undo: () => undoDelete(batch),
    redo: () => startDelete(batch)
  })
}

// Takes the batch's sounds out of the list and mix now and opens the toast; files go on close.
function startDelete(batch) {
  const run = ++batch.run
  const ids = batch.ids.filter((id) => state.library.some((e) => e.id === id) && !pendingDeletes.has(id))
  if (!ids.length) return
  const mixOrder = [...state.included]
  for (const id of ids) {
    const wasInMix = state.included.has(id)
    pendingDeletes.set(id, { wasInMix, mixIndex: mixOrder.indexOf(id), volume: state.volumes.get(id), muted: state.mutedSounds.has(id), batch })
    dropSoundFromMix(id, wasInMix)
    state.selectedIds.delete(id)
  }
  updateBulkSelectUI()
  render()
  batch.toast = notify({
    message: batch.message,
    key: `sound-delete-${batch.ids.join(',')}`,
    timeoutMs: 15000,
    countdown: true,
    actions: [{
      label: 'Undo',
      icon: 'undo-2',
      onClick: () => {
        if (!batch.ids.some((id) => pendingDeletes.get(id)?.batch === batch)) return // already undone with the keys
        if (batch.entry && history.latest() === batch.entry) history.undo()
        else undoDelete(batch)
      }
    }],
    onClose: () => {
      if (run === batch.run) commitRemoveSounds(batch)
    }
  })
}

// Puts the sounds back one after another in their old mix order: bringing a
// sound into the mix is async, so starting them all at once raced and could
// swap the rows (and the selection order picked the order, not the mix).
async function undoDelete(batch) {
  const ids = batch.ids
    .filter((id) => pendingDeletes.has(id))
    .sort((a, b) => (pendingDeletes.get(a).mixIndex ?? -1) - (pendingDeletes.get(b).mixIndex ?? -1))
  for (const id of ids) await undoRemoveSound(id)
  batch.toast?.close() // "Deleted ..." no longer true once the sounds are back
}

async function undoRemoveSound(id) {
  const snapshot = pendingDeletes.get(id)
  if (!snapshot) return
  pendingDeletes.delete(id)
  if (snapshot.volume != null) state.volumes.set(id, snapshot.volume)
  if (snapshot.muted) state.mutedSounds.add(id)
  render()
  if (snapshot.wasInMix) await toggleIncluded(id, { fromHistory: true })
}

// The toast closed without Undo: the files really go, so the entry can no longer be undone.
async function commitRemoveSounds(batch) {
  // Only this batch's own pending sounds: a newer delete of the same ids (which replaced this toast) owns them now.
  const ids = batch.ids.filter((id) => pendingDeletes.get(id)?.batch === batch)
  if (!ids.length) return
  for (const id of ids) pendingDeletes.delete(id)
  if (batch.entry) history.remove(batch.entry)
  history.removeForIds(ids) // older volume/mute/rename/tag entries about these sounds can no longer run
  for (const id of ids) await api.library.remove(id)
  await refreshList()
}

function deleteSelectedSounds() {
  if (state.selectedIds.size) removeSounds([...state.selectedIds])
}

function dropSoundFromMix(id, wasInMix) {
  cancelStart(id)
  state.sources.get(id)?.dispose()
  state.sources.delete(id)
  engine.removeSoundMeter(id)
  state.playing.delete(id)
  state.included.delete(id)
  state.volumes.delete(id)
  state.mutedSounds.delete(id)
  // Deleting a library sound that was in the loaded preset drops it from the
  // preset too (currentMixSounds no longer lists it).
  if (!wasInMix) return
  // Not left for the real delete when the Undo message closes: after a restart
  // before that, the sound would sit in whichever preset is open.
  persistIncluded(id, false)
  autosaveActivePreset()
}

async function relinkSound(id) {
  await api.library.relink(id)
  await refreshList()
}

// Starts these sounds one after the other, skipping any that left the mix
// while the ones before it loaded.
async function startIncluded(ids) {
  for (const id of ids) {
    const entry = state.library.find((s) => s.id === id)
    if (entry && state.included.has(id)) await startPlayback(id, entry)
  }
}

// Named (not inline) so the tray's "Play / Pause" menu item can trigger
// exactly the same behavior as clicking the toolbar button, see mount()'s
// window.noctivago.tray.onTogglePlayPause below.
async function toggleGlobalPlayback() {
  if (state.playing.size > 0) {
    pauseMix()
  } else {
    mixPaused = false
    await engine.resume()
    await startIncluded([...state.included])
  }
}

// The master volume as linear gain (1 = unity), persisted in settings.
let globalVolumeGain = 1

function updateGlobalMuteIcon() {
  updateToolbar({ muted: state.globalMuted })
}

function applyGlobalVolume() {
  const volume = state.globalMuted ? 0 : globalVolumeGain
  const now = engine.context.currentTime
  engine.masterGain.gain.cancelScheduledValues(now)
  engine.masterGain.gain.linearRampToValueAtTime(volume, now + 0.05)
}

// Dragging the slider while muted implicitly unmutes - matches the
// convention most OS/media-player volume controls already use, so muting
// doesn't silently "trap" a manual volume change behind an easy-to-miss
// separate button.
let globalVolumeSaveTimer = null
function onGlobalVolumeInput(gain) {
  globalVolumeGain = gain
  // Remix's Group/Preset player drives this same volume (noctivago:remix-set-
  // volume below), so the toolbar slider follows whichever control moved.
  updateToolbar({ volumeGain: gain })
  if (state.globalMuted) {
    state.globalMuted = false
    updateGlobalMuteIcon()
  }
  applyGlobalVolume()

  // BUG FIX (reported directly, "actively harmful": a restart/autoupdate
  // could bring a quieted-down mix back to full, sharp volume while the
  // owner was asleep) - this slider's level was never persisted at all,
  // so every launch silently reset it to the HTML default (unity). Debounced
  // the same way per-sound volume already is (see VOLUME_SAVE_DEBOUNCE_MS
  // above), so a drag doesn't flood settings.js with writes.
  clearTimeout(globalVolumeSaveTimer)
  globalVolumeSaveTimer = setTimeout(() => {
    globalVolumeSaveTimer = null
    api.settings.setGlobalVolumeGain(globalVolumeGain)
  }, VOLUME_SAVE_DEBOUNCE_MS)
}

function toggleGlobalMute() {
  state.globalMuted = !state.globalMuted
  updateGlobalMuteIcon()
  applyGlobalVolume()
}

updateGlobalMuteIcon()

async function addSoundFile() {
  const file = await api.library.pickFile()
  if (!file) return
  pickedFile = file
  els.addSoundName.value = file.name
  els.addSoundKeepCopy.checked = false
  showModal(els.addSoundDialog)
}

els.addSoundCancel.addEventListener('click', () => {
  pickedFile = null
  hideModal(els.addSoundDialog)
})

els.addSoundConfirm.addEventListener('click', async () => {
  if (!pickedFile) return
  const name = els.addSoundName.value.trim() || pickedFile.name
  await api.library.addSound({
    path: pickedFile.path,
    name,
    keepCopy: els.addSoundKeepCopy.checked
  })
  pickedFile = null
  hideModal(els.addSoundDialog)
  await refreshList()
})

async function addFolderAsPreset() {
  const folder = await api.library.pickFolder()
  if (!folder) return
  pickedFolder = folder
  const folderName = folder.split(/[\\/]/).filter(Boolean).pop() ?? 'New preset'
  pickedFolderPresetTagName = folderName
  els.addFolderPresetName.value = folderName
  els.addFolderPresetKeepCopy.checked = false
  els.addFolderPresetTag.checked = false
  els.addFolderPresetTagName.textContent = folderName
  els.addFolderPresetStatus.textContent = ''
  showModal(els.addFolderPresetDialog)
}

els.addFolderPresetCancel.addEventListener('click', () => {
  pickedFolder = null
  hideModal(els.addFolderPresetDialog)
})

els.addFolderPresetConfirm.addEventListener('click', async () => {
  if (!pickedFolder) return
  const name = els.addFolderPresetName.value.trim()
  if (!name) {
    els.addFolderPresetStatus.textContent = 'Enter a preset name first.'
    return
  }

  els.addFolderPresetConfirm.disabled = true
  els.addFolderPresetStatus.textContent = 'Adding sounds…'

  try {
    const added = await api.library.addFolderSounds(pickedFolder, { keepCopy: els.addFolderPresetKeepCopy.checked })
    if (added.length === 0) {
      els.addFolderPresetConfirm.disabled = false
      els.addFolderPresetStatus.textContent = 'No audio files found in that folder (including subfolders).'
      return
    }

    await api.presets.save({
      name,
      sounds: added.map((entry) => ({ soundId: entry.id, volume: DEFAULT_VOLUME }))
    })

    if (els.addFolderPresetTag.checked && pickedFolderPresetTagName) {
      await Promise.all(added.map((entry) => api.library.updateTags(entry.id, [...(entry.tags ?? []), pickedFolderPresetTagName])))
    }

    pickedFolder = null
    pickedFolderPresetTagName = null
    hideModal(els.addFolderPresetDialog)
    await refreshList()
  } catch {
    els.addFolderPresetStatus.textContent = 'Something went wrong adding that folder. Try again.'
  } finally {
    els.addFolderPresetConfirm.disabled = false
  }
})

async function addFolderAsTag() {
  const folder = await api.library.pickFolder()
  if (!folder) return
  pickedFolderForTag = folder
  const folderName = folder.split(/[\\/]/).filter(Boolean).pop() ?? ''
  els.addFolderTagName.value = folderName
  els.addFolderTagKeepCopy.checked = false
  els.addFolderTagStatus.textContent = ''
  showModal(els.addFolderTagDialog)
}

// The toolbar "+" menu's items, by ADD_SOUND_ITEMS id (toolbar/domain/toolbar.js).
const ADD_SOUND_ACTIONS = {
  file: addSoundFile,
  'folder-preset': addFolderAsPreset,
  'folder-tag': addFolderAsTag,
  'watch-folder': openWatchFolderPicker,
  record: openRecordDialog,
  link: openAddLinkDialog
}

els.addFolderTagCancel.addEventListener('click', () => {
  pickedFolderForTag = null
  hideModal(els.addFolderTagDialog)
})

els.addFolderTagConfirm.addEventListener('click', async () => {
  if (!pickedFolderForTag) return
  const tag = els.addFolderTagName.value.trim()
  if (!tag) {
    els.addFolderTagStatus.textContent = 'Enter a tag first.'
    return
  }

  els.addFolderTagConfirm.disabled = true
  els.addFolderTagStatus.textContent = 'Adding sounds…'

  try {
    const added = await api.library.addFolderSounds(pickedFolderForTag, { keepCopy: els.addFolderTagKeepCopy.checked })
    if (added.length === 0) {
      els.addFolderTagConfirm.disabled = false
      els.addFolderTagStatus.textContent = 'No audio files found in that folder (including subfolders).'
      return
    }

    await Promise.all(added.map((entry) => api.library.updateTags(entry.id, [...(entry.tags ?? []), tag])))

    pickedFolderForTag = null
    hideModal(els.addFolderTagDialog)
    await refreshList()
  } catch {
    els.addFolderTagStatus.textContent = 'Something went wrong adding that folder. Try again.'
  } finally {
    els.addFolderTagConfirm.disabled = false
  }
})

async function refreshPresetList() {
  const presets = await api.presets.list()
  const libraryById = new Map(state.library.map((entry) => [entry.id, entry]))
  renderPresetCards(els.presetList, presets.map((preset) => presetCardData(preset, libraryById)), {
    activeId: state.activePresetId,
    onLoad: (id) => {
      const preset = presets.find((p) => p.id === id)
      if (preset) loadPreset(preset)
    },
    onMenu: (card, x, y) => openPresetCardMenu(presets.find((p) => p.id === card.id), x, y),
    onSaveNew: () => openPresetNameRow('save')
  })
  updateActivePresetButtonState(presets)
  // Remix lists presets too (owner, 2026-11-17: a new one was missing there
  // until a restart). Every create/rename/delete/import ends here.
  window.dispatchEvent(new CustomEvent('noctivago:presets-changed'))
}

// Names the last loaded preset (state.activePresetId - set by loadPreset,
// never cleared just by editing the mix by hand) in the title-bar pill, or
// "No preset" if nothing is loaded or it was deleted since. Saving now lives
// in the pill too (step 13d): the modal's own Save changes button is gone.
function updateActivePresetButtonState(presets) {
  const active = presets.find((p) => p.id === state.activePresetId)
  setActivePresetIndicator(active?.name ?? null)
  if (!active && presetDirty) setPresetDirty(false)
}

// The top-bar preset-name indicator (index.html, left of the Play-all
// controls). Kept in sync from every place state.activePresetId changes -
// loadPreset / restoreLastActivePreset / deletePreset directly (they have
// the preset in hand and don't all round-trip through refreshPresetList),
// plus updateActivePresetButtonState above for renames / external edits.
function setActivePresetIndicator(name) {
  activePresetName = name || null
  updateToolbar({ presetName: activePresetName })
  renderMixHead(libraryNow())
}

// The loaded preset's name, for the center head (null = no preset).
let activePresetName = null

function openPresetCardMenu(preset, x, y) {
  if (!preset) return
  openContextMenu(x, y, [
    { label: 'Rename…', icon: 'pencil', onClick: () => openPresetNameRow('rename', preset) },
    {
      label: 'Duplicate',
      icon: 'copy',
      onClick: async () => {
        const copy = await api.presets.duplicate(preset.id)
        if (!copy) return
        setPresetHint(`Duplicated as "${copy.name}".`)
        await refreshPresetList()
      }
    },
    { label: 'Export preset file', icon: 'upload', onClick: () => exportPreset(preset) },
    { separator: true },
    { label: 'Delete', icon: 'trash-2', onClick: () => deletePreset(preset.id) }
  ])
}

function setPresetHint(text, ok = true) {
  els.presetSaveHint.classList.toggle('ok', ok)
  els.presetSaveHint.textContent = text
}

// The name row under the title: one input for the three actions that need a
// name - save the mix as new, new blank, rename. Nothing is saved until Save.
let presetNameMode = null
function openPresetNameRow(mode, preset = null) {
  presetNameMode = { mode, presetId: preset?.id ?? null }
  els.presetSaveHint.textContent = ''
  els.newPresetName.value = mode === 'rename' ? (preset?.name ?? '') : ''
  els.newPresetName.placeholder = 'Preset name'
  els.presetNameConfirm.textContent = mode === 'rename' ? 'Rename' : mode === 'blank' ? 'Create' : 'Save'
  els.presetNameRow.classList.remove('hidden')
  els.newPresetName.focus()
  els.newPresetName.select()
}

function closePresetNameRow() {
  presetNameMode = null
  els.presetNameRow.classList.add('hidden')
  els.newPresetName.value = ''
}

async function exportPreset(preset) {
  setPresetHint(`Exporting "${preset.name}"…`) // gigabytes of recordings take a while
  const result = await api.presets.export(preset.id)
  if (result.canceled) {
    els.presetSaveHint.textContent = ''
    return
  }
  if (!result.ok) {
    els.presetSaveHint.classList.remove('ok')
    els.presetSaveHint.textContent = result.error ?? 'Export failed.'
    return
  }
  els.presetSaveHint.classList.add('ok')
  const mb = result.totalBytes ? ` · ${(result.totalBytes / (1024 * 1024)).toFixed(1)} MB of audio` : ''
  const missing = result.soundCount - (result.audioCount ?? result.soundCount)
  const missingNote = missing > 0 ? ` (${missing} missing its file)` : ''
  els.presetSaveHint.textContent = `Exported "${preset.name}" — ${result.soundCount} sound${result.soundCount === 1 ? '' : 's'}${missingNote}${mb}.`
}

async function openPresetsModal() {
  els.presetSaveHint.textContent = ''
  els.presetSaveHint.classList.remove('ok')
  closePresetNameRow()
  const { presetsView } = await api.settings.get()
  els.presetsModal.dataset.view = presetsView === 'gallery' ? 'gallery' : 'rail'
  // Make sure the list about to be rendered reflects any just-made mix edit
  // that's still inside the autosave debounce window.
  await flushPresetAutosave()
  await refreshPresetList()
  showModal(els.presetsModal)
}

setToolbarHandlers({
  onPlayPause: toggleGlobalPlayback,
  onVolumeInput: onGlobalVolumeInput,
  onMuteToggle: toggleGlobalMute,
  onOpenPresets: openPresetsModal,
  onPillSave: () => savePresetChanges(),
  onPillCancel: () => cancelPresetChanges(),
  onAddSound: (id) => ADD_SOUND_ACTIONS[id]()
})

els.presetsClose.addEventListener('click', () => hideModal(els.presetsModal))
els.presetsScrim.addEventListener('click', () => hideModal(els.presetsModal))
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || els.presetsModal.classList.contains('hidden')) return
  // The card menu and an open name row take Escape first.
  if (document.querySelector('.context-menu')) return
  if (presetNameMode) closePresetNameRow()
  else hideModal(els.presetsModal)
})

// Shared by both the "Save changes" (update-in-place) and "Save as new
// preset" (always creates) buttons - the currently-included sounds/volumes,
// in the exact shape both api.presets.save and api.presets.updateSounds
// expect.
//
// BUG FIX RISK, avoided here (planned 2026-09-12, "presets as primary
// context"): this function feeds autosave, which fires on nearly every mix
// edit (a volume drag, add/remove) via a 600ms debounce - if it didn't carry
// each sound's existing `overrides` forward, the very next volume drag after
// a Remix per-preset override save would silently erase that override. Look
// it up from state.activePresetSounds (the active preset's own sounds[],
// kept current by loadPresetInner/restoreLastActivePreset/the
// sound-override-changed listener) rather than dropping it.
function currentMixSounds() {
  const existingById = new Map(state.activePresetSounds.map((s) => [s.soundId, s]))
  return [...state.included].map((id) => ({
    soundId: id,
    volume: state.volumes.get(id) ?? DEFAULT_VOLUME,
    overrides: existingById.get(id)?.overrides ?? null
  }))
}

// Autosave-on-edit for the loaded preset (owner request, inbox 2026-09-10:
// "Are presets being autosaved? If not they should be" - matching how the
// Remix tab autosaves its edits). While a preset is loaded, any mix mutation
// - adding or removing a sound, or dragging a per-sound volume - writes the
// new sound list straight back into that preset. Debounced so a volume drag
// doesn't hammer electron-store's synchronous file write. The explicit "Save
// changes to X" button stays as a save-now affordance but is rarely needed.
//
// - `presetAutosaveReady` gates out the startup sequence, until the last
//   preset is restored.
// - `presetAutosaveLoading` gates out loadPreset() itself, which mutates
//   state.included / state.volumes heavily while converging on the preset's
//   own contents. An edit the user makes meanwhile is saved once the load ends
//   (`presetEditedWhileLoading`): the mix is not complete before.
// - An empty mix is never persisted (matches the explicit button's own rule)
//   so toggling a preset's last sound off doesn't blow the preset away.
// - The pending write captures the preset id and bails if the active preset
//   changed during the debounce, so a fast A->B switch can't write A's mix
//   into B.
// 1.2 s of quiet after the last edit (step 13d: the pill shows "Changes made"
// with a pulsing dot while edits keep coming, then Saving, then Changes saved).
const PRESET_AUTOSAVE_DEBOUNCE_MS = 1200
// Saving stays on screen at least this long, so it reads as a step, not a flicker.
const PILL_SAVING_MIN_MS = 1100
let presetAutosaveReady = false
let presetAutosaveLoading = false
let presetEditedWhileLoading = false
// Bumped by every loadPreset: an older load still running stops at its next step.
let presetLoadRun = 0
let presetAutosaveTimer = null
// Owner inbox (2026-09-12): "Autosave should be a toggle on the preset
// modal" - a plain opt-out for the whole autosave behavior above, on by
// default. Mirrors settings.js's presetAutosaveEnabled; kept as a live local
// var (rather than re-reading api.settings.get() on every mix edit) since
// autosaveActivePreset() can fire on every volume drag.
let presetAutosaveUserEnabled = true
// Save changes as I go OFF: the mix differs from the saved preset; the pill
// shows Unsaved changes with Cancel and Save.
let presetDirty = false
// Bumped on every edit, so a save that started before a newer edit does not
// claim "Changes saved" over the newer "Changes made".
let presetEditSeq = 0


// BUG FIX (v0.1.223): state.activePresetSounds used to be set only when a
// preset loaded, so it went stale as soon as the mix changed (a sound added
// mid-session wasn't in it). Remix's override events for such a sound were
// dropped, and currentMixSounds() sent its overrides as null. After every
// preset write, the stored preset (which main keeps the overrides on - see
// presets.js's updatePresetSounds) becomes the Mixer's copy again.
function adoptActivePresetSounds(preset) {
  if (!preset || preset.id !== state.activePresetId) return
  state.activePresetSounds = preset.sounds ?? []
  state.activePresetRemovedOverrides = preset.removedOverrides ?? {}
  recomputeEffectiveLibrary()
  for (const entry of state.library) reconcileSource(entry)
}

function setPresetDirty(dirty) {
  presetDirty = dirty
  if (dirty) showPresetPill('prompt')
  else if (presetPillState() === 'prompt') showPresetPill('norm')
}

// Writes the mix into the active preset with the pill's Saving > Changes saved.
async function writePresetWithPill(presetId) {
  const seq = presetEditSeq
  showPresetPill('saving')
  const [updated] = await Promise.all([
    api.presets.updateSounds(presetId, currentMixSounds()),
    new Promise((resolve) => setTimeout(resolve, PILL_SAVING_MIN_MS))
  ])
  adoptActivePresetSounds(updated)
  if (seq === presetEditSeq && presetPillState() === 'saving') showPresetPill(updated ? 'saved' : 'norm')
  return updated
}

function autosaveActivePreset() {
  if (!presetAutosaveReady) return
  if (presetAutosaveLoading) {
    presetEditedWhileLoading = true
    return
  }
  const presetId = state.activePresetId
  if (!presetId) return
  presetEditSeq++
  if (!presetAutosaveUserEnabled) {
    setPresetDirty(true)
    return
  }
  if (state.included.size === 0) return
  showPresetPill('made')
  clearTimeout(presetAutosaveTimer)
  presetAutosaveTimer = setTimeout(async () => {
    presetAutosaveTimer = null
    if (state.activePresetId !== presetId || state.included.size === 0) {
      showPresetPill('norm')
      return
    }
    const updated = await writePresetWithPill(presetId)
    if (updated && !els.presetsModal.classList.contains('hidden')) {
      els.presetSaveHint.classList.add('ok')
      els.presetSaveHint.textContent = `Autosaved changes to "${updated.name}".`
      await refreshPresetList()
    }
  }, PRESET_AUTOSAVE_DEBOUNCE_MS)
}

// Forces any pending autosave to land immediately (and synchronously awaits
// it) - called before switching presets or opening the Presets modal, so the
// debounce window can't drop the last edit or land it against the wrong
// preset.
async function flushPresetAutosave() {
  if (!presetAutosaveTimer) return
  clearTimeout(presetAutosaveTimer)
  presetAutosaveTimer = null
  const presetId = state.activePresetId
  if (!presetId || state.included.size === 0) {
    showPresetPill('norm')
    return
  }
  const updated = await api.presets.updateSounds(presetId, currentMixSounds())
  adoptActivePresetSounds(updated)
  showPresetPill(updated ? 'saved' : 'norm')
}

// The pill's Save (Save changes as I go OFF): writes the mix into the loaded
// preset. An empty mix is never saved; the Presets modal opens and says why.
async function savePresetChanges() {
  if (!state.activePresetId) return
  if (state.included.size === 0) {
    await openPresetsModal()
    setPresetHint('Add at least one sound to the mix before saving.', false)
    return
  }
  presetDirty = false
  const updated = await writePresetWithPill(state.activePresetId)
  if (!updated) setPresetHint('Could not save - that preset may have been deleted.', false)
  if (!els.presetsModal.classList.contains('hidden')) await refreshPresetList()
}

// The pill's Cancel: the mix goes back to the saved preset.
// The pill answers at once: reloading a big mix can take seconds.
async function cancelPresetChanges() {
  presetDirty = false
  showPresetPill('canceled')
  const presets = await api.presets.list()
  const active = presets.find((p) => p.id === state.activePresetId)
  if (active) await loadPreset(active, { play: state.playing.size > 0 })
}

// Save the current mix as a new preset (the "Save mix as new" card), start a
// blank one (New blank), or rename: all three share the name row.
//
// BUG FIX (reported directly, "obviously a bug"): saving the mix as new used to
// send only `sounds`, silently dropping whatever whole-mix filters/EQ and Sound
// Groups the loaded preset had. state.groups already tracks "the active preset's
// groups, or [] if none"; wholeMix isn't cached in state (it's applied straight
// onto the live engine.wholeMix node), so it's re-fetched from the active
// preset's own record here.
async function saveMixAsNewPreset(name) {
  const activePreset = state.activePresetId
    ? (await api.presets.list()).find((p) => p.id === state.activePresetId)
    : null
  const storedOverrides = new Map((activePreset?.sounds ?? []).map((item) => [item.soundId, item.overrides]))
  await api.presets.save({
    name,
    sounds: currentMixSounds().map((item) =>
      storedOverrides.has(item.soundId) ? { ...item, overrides: storedOverrides.get(item.soundId) } : item
    ),
    wholeMix: activePreset?.wholeMix ?? null,
    groups: state.groups
  })
  await refreshPresetList()
}

// Owner inbox (2026-09-12): "creating a new preset there should be 2
// options" - a clean-slate preset alongside "based on the current mix". Always
// empty regardless of the mix, then loaded like any other preset (via the same
// loadPreset every other entry point uses) so the Mixer clears down to nothing.
async function createBlankPreset(name) {
  const created = await api.presets.save({ name, sounds: [], wholeMix: null, groups: [] })
  await refreshPresetList()
  if (created) await loadPreset(created)
}

async function confirmPresetName() {
  if (!presetNameMode) return
  const name = els.newPresetName.value.trim()
  if (!name) {
    els.newPresetName.focus()
    els.newPresetName.placeholder = 'Enter a name first'
    return
  }
  const { mode, presetId } = presetNameMode
  if (mode === 'save' && state.included.size === 0) {
    setPresetHint('Add at least one sound to the mix before saving a preset.', false)
    return
  }
  closePresetNameRow()
  els.presetSaveHint.textContent = ''
  if (mode === 'save') await saveMixAsNewPreset(name)
  else if (mode === 'blank') await createBlankPreset(name)
  else {
    const renamed = await api.presets.rename(presetId, name)
    if (!renamed) setPresetHint('Could not rename - that preset may have been deleted.', false)
    await refreshPresetList()
  }
}

els.presetNameConfirm.addEventListener('click', confirmPresetName)
els.presetNameCancel.addEventListener('click', closePresetNameRow)
els.newPresetName.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') confirmPresetName()
})
els.newPresetBlankBtn.addEventListener('click', () => openPresetNameRow('blank'))

els.presetAutosaveToggle.addEventListener('change', () => {
  presetAutosaveUserEnabled = els.presetAutosaveToggle.checked
  api.settings.setPresetAutosaveEnabled(presetAutosaveUserEnabled)
  // Turned on with unsaved edits: they save now, as they would have.
  if (presetAutosaveUserEnabled && presetDirty) {
    presetDirty = false
    autosaveActivePreset()
  }
})

// Only touches sounds that actually changed between the current mix and the
// preset being loaded, so sounds common to both keep playing uninterrupted
// (just a volume update) instead of being stopped and immediately restarted.
// play: false (the pill's Cancel on a paused mix) restores the preset's
// sounds and volumes without starting any of them.
// Sounds load one after the other, so another preset can be opened before this
// one is done: only the newest load goes on (the older one would add its sounds
// to the new preset's mix, and autosave would keep them there).
async function loadPreset(preset, { play = true } = {}) {
  const run = ++presetLoadRun
  // Land any pending autosave against the *current* preset before we switch
  // away from it, then suppress autosave for the duration of this load (it
  // churns state.included / state.volumes heavily while converging on the
  // new preset's own contents).
  await flushPresetAutosave()
  if (run !== presetLoadRun) return
  presetAutosaveLoading = true
  presetEditedWhileLoading = false
  // A fresh load matches its saved preset. Old undo entries would be wrong now
  // (this also covers the unsaved-changes pill's Cancel, which reloads).
  history.clear()
  try {
    await loadPresetInner(preset, { play, isNewest: () => run === presetLoadRun })
  } finally {
    if (run === presetLoadRun) presetAutosaveLoading = false
  }
  if (run !== presetLoadRun) return
  if (presetDirty) setPresetDirty(false)
  if (presetEditedWhileLoading) autosaveActivePreset()
}

async function loadPresetInner(preset, { play, isNewest }) {
  // A group solo from the *previous* preset means nothing once its sounds
  // are gone from the mix - releasing it here avoids leaving unrelated
  // sounds from the newly-loaded preset stuck muted by a stale solo.
  if (state.soloedGroupId) releaseGroupSolo()
  if (play) mixPaused = false

  const newIds = new Set(preset.sounds.map((s) => s.soundId))

  for (const id of [...state.loading]) if (!newIds.has(id)) cancelStart(id)
  for (const id of [...state.included]) {
    if (!newIds.has(id)) {
      state.included.delete(id)
      persistIncluded(id, false)
      stopPlayback(id)
    }
  }

  await engine.resume()
  if (!isNewest()) return

  // Per-preset sound overrides (planned 2026-09-12, "presets as primary
  // context"): activePresetId/activePresetSounds must be current, and
  // state.library re-merged, BEFORE the per-item startPlayback loop below -
  // otherwise a sound would start playing under the *previous* preset's (or
  // no) overrides for one tick. Moved up from where this used to sit (after
  // the loop) for exactly this reason.
  state.activePresetId = preset.id
  state.activePresetSounds = preset.sounds ?? []
  state.activePresetRemovedOverrides = preset.removedOverrides ?? {}
  recomputeEffectiveLibrary()
  // BUG FIX (reported directly, "actively harmful"): which preset was
  // loaded was never persisted, so a restart/autoupdate silently dropped
  // whatever Sound Group EQ/whole-mix processing was shaping the mix - see
  // restoreLastActivePreset(), called on next launch.
  api.settings.setLastActivePresetId(preset.id)
  setActivePresetIndicator(preset.name)

  // All volumes first, so one changed while the sounds load is not set back.
  for (const item of preset.sounds) {
    state.volumes.set(item.soundId, item.volume)
    if (state.playing.has(item.soundId)) state.sources.get(item.soundId)?.setVolume(effectiveVolume(item.soundId))
  }
  const alreadyIn = new Set(state.included)
  for (const item of preset.sounds) {
    const entry = state.library.find((s) => s.id === item.soundId)
    if (!entry || entry.status === 'missing' || pendingDeletes.has(item.soundId)) continue
    if (alreadyIn.has(item.soundId) && !state.included.has(item.soundId)) continue // taken out meanwhile
    if (state.playing.has(item.soundId)) continue
    if (play) {
      await startPlayback(item.soundId, entry, { edit: false })
      if (!isNewest()) return
    } else if (!state.included.has(item.soundId)) {
      state.included.add(item.soundId)
      persistIncluded(item.soundId, true)
    }
  }
  // Sounds already playing kept their old place; the preset's order wins.
  orderIncluded(preset.sounds.map((s) => s.soundId))

  // Whole-mix processing (Preset Remix plugin). Installed on the shared
  // engine chain here, with the preset's fade-in only on an actual load;
  // swapped out / reset to neutral whenever another preset is loaded.
  engine.wholeMix.set(preset.wholeMix ?? null, { fadeInSeconds: preset.wholeMix?.fadeInSeconds ?? 0 })

  // Sound Groups (see AudioEngine.js's SoundGroupChain) - install this
  // preset's groups and re-route every already-live source to match, since
  // switching presets can change (or clear) which group a given sound
  // belongs to.
  state.groups = preset.groups ?? []
  state.groupFilterPreviews.clear()
  engine.setSoundGroups(state.groups)
  renderMixHead(libraryNow()) // the head counts groups
  for (const [id, source] of state.sources) engine.routeSound(id, source)
  // Sounds above started before this preset's groups were installed, so a
  // group's pan-drift override (effectiveFluctuation) needs re-applying.
  for (const entry of state.library) reconcileSource(entry)

  // Lets the Remix plugin's Sound mode (a separate, sandboxed JS realm) know
  // the active preset changed, so a sound it has open can offer to reload
  // under the new editing context - see plugins/editor/index.js's own
  // listener.
  window.dispatchEvent(new CustomEvent('noctivago:active-preset-changed', { detail: { presetId: state.activePresetId } }))

  hideModal(els.presetsModal)
  render()
}

// "Always a preset loaded" (planned 2026-09-12, "presets as primary
// context"): deleting a preset can no longer leave the app with nothing
// active. presets.js's deletePreset already force-creates a replacement
// "Default" (carrying the deleted preset's own per-sound overrides forward)
// whenever the deletion empties the list entirely; this picks that up (or,
// if other presets remain, auto-selects one of them) rather than leaving
// state.activePresetId null the way it used to.
async function deletePreset(id) {
  const replacement = await api.presets.delete(id)
  // If the deleted preset was the active one, its groups no longer exist
  // anywhere - clear the cache the context menu reads (state.groups) and
  // re-route every live source back to masterGain, the same reset loadPreset
  // already does when switching to a preset with no groups.
  if (id === state.activePresetId) {
    if (state.soloedGroupId) releaseGroupSolo()
    state.activePresetId = null
    state.groups = []
    engine.setSoundGroups([])
    for (const [sourceId, source] of state.sources) engine.routeSound(sourceId, source)

    if (replacement) {
      // The deletion emptied the list - the main process already force-
      // created a fresh Default. Load it immediately rather than waiting for
      // the next restart to notice.
      await loadPreset(replacement)
    } else {
      // Other presets still exist - auto-select one instead of leaving
      // nothing active.
      const remaining = await api.presets.list()
      if (remaining[0]) {
        await loadPreset(remaining[0])
      } else {
        api.settings.setLastActivePresetId(null)
        setActivePresetIndicator(null)
        window.dispatchEvent(new CustomEvent('noctivago:active-preset-changed', { detail: { presetId: null } }))
      }
    }
  }
  await refreshPresetList()
}

// Portable preset import. The analyzed manifest (from presets:pickImport) is
// held here while the dialog is open; each sound's `matchedSoundId` starts
// either set (already in the library) or null (needs a file), and a Locate…
// resolves it in place.
let importAnalysis = null

function renderImport() {
  els.presetImportName.textContent = importAnalysis.name
  renderPresetImportList(els.presetImportList, importAnalysis.sounds, { onLocate: locateImportSound })
  const resolved = importAnalysis.sounds.filter((s) => s.matchedSoundId || s.fromBundle || s.fromFreesound).length
  const total = importAnalysis.sounds.length
  els.presetImportConfirm.disabled = resolved === 0
  els.presetImportStatus.textContent =
    resolved === total
      ? `All ${total} sound${total === 1 ? '' : 's'} ready.`
      : `${resolved} of ${total} ready — unresolved sounds will be left out of the preset.`
}

function openImportDialog(analysis) {
  if (importAnalysis?.importSessionId) api.presets.cancelImport(importAnalysis.importSessionId)
  importAnalysis = analysis
  renderImport()
  showModal(els.presetImportDialog)
}

// Import works in place (micro-interactions mock, row "Import a preset"): a bad file shows the reason on the button.
const importMorph = morphButton(els.importPresetBtn)

els.importPresetBtn.addEventListener('click', async () => {
  if (importMorph.state !== 'rest') return
  importMorph.working('Opening') // unpacking gigabytes of recordings takes a while
  const result = await api.presets.pickImport()
  if (!result.ok && !result.canceled) {
    importMorph.fail(result.error ?? 'Not a Noctívago preset')
    return
  }
  importMorph.rest()
  if (!result.canceled) openImportDialog(result)
})

// The Community plugin downloads a shared preset and hands its analysis here
// (the same shape presets:pickImport returns), so both entry points share one
// import dialog. Dispatched synchronously; detail.handled tells the plugin
// the dialog actually opened.
window.addEventListener('noctivago:open-preset-import', (event) => {
  const analysis = event.detail?.analysis
  if (!analysis?.ok) return
  openImportDialog(analysis)
  event.detail.handled = true
})

async function locateImportSound(index) {
  const sound = importAnalysis.sounds[index]
  const result = await api.presets.resolveImportedSound(sound)
  if (result.canceled) return
  if (!result.ok) {
    els.presetImportStatus.textContent = result.error ?? 'Could not import that file.'
    return
  }
  sound.matchedSoundId = result.soundId
  await refreshList()
  renderImport()
}

els.presetImportCancel.addEventListener('click', () => {
  if (importAnalysis?.importSessionId) api.presets.cancelImport(importAnalysis.importSessionId)
  importAnalysis = null
  hideModal(els.presetImportDialog)
  window.dispatchEvent(new CustomEvent('noctivago:preset-import-finished', { detail: { result: { ok: false, canceled: true } } }))
})

els.presetImportConfirm.addEventListener('click', async () => {
  if (!importAnalysis) return
  const anyResolvable = importAnalysis.sounds.some((s) => s.matchedSoundId || s.fromBundle || s.fromFreesound)
  if (!anyResolvable) return
  els.presetImportConfirm.disabled = true
  els.presetImportStatus.textContent = 'Adding sounds…'
  importMorph.working('Importing')
  const result = await api.presets.finalizeImport({
    importSessionId: importAnalysis.importSessionId ?? null,
    name: importAnalysis.name,
    sounds: importAnalysis.sounds,
    wholeMix: importAnalysis.wholeMix ?? null,
    groups: importAnalysis.groups ?? []
  })
  importAnalysis = null
  hideModal(els.presetImportDialog)
  await refreshList()
  await refreshPresetList()
  const outcome = importResultLabel(result)
  importMorph[outcome.state](outcome.text)
  window.dispatchEvent(new CustomEvent('noctivago:preset-import-finished', { detail: { result } }))
})

// Re-reads the library on every return to this tab, so edits made in
// another tab (e.g. trim/filters saved in the Remix plugin) take effect
// without requiring an unrelated action like adding or removing a sound to
// trigger a refresh. Cheap (one IPC call), and reconcileSource (called from
// refreshList for every entry) is what actually pushes changed filters/loop
// points into any already-playing or already-paused-but-cached source.
export function onShow() {
  state.mixLeaving.clear()
  refreshList()
}

// Leaving the Mixer stops the rail preview (it loops until paused).
export function onHide() {
  els.railPreview?.stop()
}

// If the app was closed while something was playing, resume automatically
// on next launch instead of opening to a silent, empty-feeling mix - user-
// requested directly. Reads each sound's persisted `included` flag (see
// persistIncluded); only ever called once, right after mount()'s initial
// library load, not on every later refreshList() (tab-switch refreshes
// etc.), which would otherwise re-trigger this every time the user comes
// back to the Mixer tab. `settings` is passed in (not re-fetched) so this
// runs against the exact same read restoreLastActivePreset() already used,
// and so restoreLastActivePreset() is guaranteed to have installed the
// right Sound Group routing/whole-mix processing before any of these
// sounds actually starts playing.
async function maybeResumeOnLaunch(settings) {
  if (!settings.wasPlayingOnClose) return

  const toResume = state.library.filter((entry) => entry.included && entry.status !== 'missing')
  if (toResume.length === 0) return

  await engine.resume()
  await startIncluded(toResume.map((entry) => entry.id))
}

// BUG FIX (reported directly, "actively harmful": "every app restart/update
// resets volumes, which preset was loaded, and Sound Group EQ/filters back
// to some earlier state... if the app autoupdates while i'm sleeping and
// there's thunder noises it goes REALLY LOUD AND SHARP"). Whichever preset
// was actively loaded before the app closed silently had zero effect on the
// next launch - any Sound Group EQ/filters or whole-mix processing shaping
// the mix (e.g. taming a loud sound) was gone the moment the app restarted,
// with every sound reverting to its raw, unprocessed settings. Runs before
// maybeResumeOnLaunch so a resumed sound is already correctly routed/
// filtered from its very first frame, not just eventually reconciled.
// Falls back to the first available preset if the remembered one is gone
// (deleted from another machine/session since) or was never set (a fresh
// install, or the very first launch after "presets as primary context"
// bootstraps a Default preset) - "always a preset loaded" is an invariant
// now (planned 2026-09-12), not just a zero-presets special case, so this
// no longer ever leaves the mix with nothing active as long as at least one
// preset exists (which main's bootstrapDefaultPreset guarantees on startup).
async function restoreLastActivePreset(settings) {
  const presets = await api.presets.list()
  let preset = presets.find((p) => p.id === settings.lastActivePresetId)
  if (!preset && presets.length > 0) preset = presets[0]
  if (!preset) {
    // Only reachable if presets.list() is somehow still empty - shouldn't
    // happen given main's startup bootstrap, but leaves the mix neutral
    // rather than throwing if it ever does.
    api.settings.setLastActivePresetId(null)
    return
  }

  state.activePresetId = preset.id
  state.activePresetSounds = preset.sounds ?? []
  state.activePresetRemovedOverrides = preset.removedOverrides ?? {}
  recomputeEffectiveLibrary()
  // state.included was seeded in library order; the preset holds the mix order.
  orderIncluded(state.activePresetSounds.map((s) => s.soundId))
  api.settings.setLastActivePresetId(preset.id)
  setActivePresetIndicator(preset.name)
  engine.wholeMix.set(preset.wholeMix ?? null)
  state.groups = preset.groups ?? []
  state.groupFilterPreviews.clear()
  engine.setSoundGroups(state.groups)
  renderMixHead(libraryNow()) // the head counts groups
  window.dispatchEvent(new CustomEvent('noctivago:active-preset-changed', { detail: { presetId: preset.id } }))
  // No live sources exist yet at this point in mount()'s startup sequence -
  // future ones (from maybeResumeOnLaunch just after, or the user pressing
  // play by hand) pick up the right routing automatically via
  // getOrCreateSource's own routeSound call, same as any other source
  // creation.
}

export function mount(container) {
  container.innerHTML = `
    <div class="mx-studio" data-rail="on">
    <aside class="mx-pane mx-lib" aria-label="Library">
      <div class="mx-lib-h"><h3>Library<span id="mx-lib-count"></span></h3><button type="button" class="mx-ib" id="mx-rail-hide" title="Hide the library" aria-label="Hide the library">${mockIconSvg('chevron-left')}</button></div>
      <div class="mx-chips" role="group" aria-label="Show">${RAIL_SCOPES.map((c) => `<button type="button" class="mx-chip" data-scope="${c}" aria-pressed="false">${c}</button>`).join('')}</div>
      <button type="button" class="mx-tagchip hidden" id="mx-rail-tag" title="Clear the tag filter"><span></span>${mockIconSvg('x')}</button>
      <div class="mx-order">
        <label><span class="mx-order-word">Sort</span><select id="mx-rail-sort" aria-label="Sort the library">${SORT_MODES.map((o) => `<option value="${o.value}">${o.label}</option>`).join('')}</select></label>
        <label><span class="mx-order-word">Group</span><select id="mx-rail-group" aria-label="Group the library">${GROUP_MODES.map((o) => `<option value="${o.value}">${o.label.replace('Group: ', '').replace('Alphabetical', 'A-Z')}</option>`).join('')}</select></label>
      </div>
      <label class="mx-search">${mockIconSvg('search')}<input id="mx-rail-search" type="text" placeholder="Search your sounds" aria-label="Search your sounds" /></label>
      <div class="mx-list" id="mx-rail-list"></div>
      <section class="mx-prev" id="mx-rail-preview" aria-label="Preview"></section>
      <div class="mx-lfoot" id="add-sound-slot"></div>
    </aside>
    <section class="mx-pane mx-center" aria-label="Mix">
      <div class="mx-head">
        <div class="mx-kind" id="mx-kind">Mix in the Mixer</div>
        <h2 class="mx-title" id="mx-title">Unsaved mix</h2>
        <div class="mx-meta" id="mx-meta"></div>
        <div class="mx-acts">
          <button type="button" class="mx-ib mx-rail-show" id="mx-rail-show" title="Show the library" aria-label="Show the library">${mockIconSvg('chevron-right')}</button>
          <span class="mx-pair" role="group" aria-label="History"><button type="button" class="mx-ib" id="mx-undo" disabled title="Nothing to undo" aria-label="Undo">${mockIconSvg('undo-2')}</button><button type="button" class="mx-ib" id="mx-redo" disabled title="Nothing to redo" aria-label="Redo">${mockIconSvg('redo-2')}</button></span>
          <button id="bulk-select-toggle" class="btn btn-ghost" type="button" title="Select several sounds to apply an effect preset to all of them at once">Select</button>
          <button id="mx-save-new" class="btn btn-icon-text" type="button" title="Save this mix as a new preset">${mockIconSvg('copy')}Save as new</button>
        </div>
      </div>
      <div class="mx-tabs" role="group" aria-label="Arrange">${MIX_ARRANGES.map((a) => `<button type="button" class="mx-tab" data-arrange="${a.value}" aria-pressed="false">${a.label}</button>`).join('')}<div class="mx-tabs-r"><label class="mx-sort-lbl" for="mx-sort">Sorting</label><select id="mx-sort" class="mx-sort">${MIX_SORTS.map((o) => `<option value="${o.value}" data-icon="${o.icon}">${o.label}</option>`).join('')}</select></div></div>
      <div class="mx-cards">
        <div id="recommended-plugins"></div>
        <ul id="sound-list" class="sound-list"></ul>
        <div id="empty-state" class="mx-empty" aria-live="polite"></div>
        <div id="bulk-select-bar" class="bulk-select-bar hidden">
          <span id="bulk-select-count" class="bulk-select-count">0 selected</span>
          <select id="bulk-select-preset" aria-label="Apply an effect preset">
            <option value="">Apply an effect preset</option>
            <option value="muffled">Muffled</option>
            <option value="phone">Over the Phone</option>
            <option value="radio">On the Radio</option>
            <option value="distant">Distant</option>
            <option value="echo">Echo</option>
            <option value="reverb">Reverb</option>
            <option value="underwater">Underwater</option>
            <option value="reset">Reset filters</option>
          </select>
          <button id="bulk-select-done" class="btn btn-primary" type="button">Done</button>
        </div>
      </div>
    </section>
    </div>
  `
  els.studio = container.querySelector('.mx-studio')
  els.railList = container.querySelector('#mx-rail-list')
  els.railPreview = mountRailPreview(container.querySelector('#mx-rail-preview'))
  // Remix's play button on a group member row drives this same player
  // ('noctivago:remix-preview-sound'), and hears back which sound is playing.
  let lastPreviewId = null
  els.railPreview.subscribe(() => {
    const s = els.railPreview.get()
    const id = s.playing ? (s.target?.id ?? null) : null
    if (id === lastPreviewId) return
    lastPreviewId = id
    window.dispatchEvent(new CustomEvent('noctivago:remix-preview-state', { detail: { soundId: id } }))
  })
  els.railCount = container.querySelector('#mx-lib-count')
  els.railChips = [...container.querySelectorAll('.mx-chip')]
  els.railTagChip = container.querySelector('#mx-rail-tag')
  els.railSort = container.querySelector('#mx-rail-sort')
  els.railGroup = container.querySelector('#mx-rail-group')
  els.railSort.addEventListener('change', () => {
    state.sortMode = els.railSort.value
    renderRail()
  })
  els.railGroup.addEventListener('change', () => {
    state.groupMode = els.railGroup.value
    renderRail()
  })
  els.railTagChip.addEventListener('click', () => {
    state.railTag = null
    renderRail()
  })
  for (const chip of els.railChips) {
    chip.addEventListener('click', () => {
      state.railScope = chip.dataset.scope
      renderRail()
    })
  }
  container.querySelector('#mx-rail-search').addEventListener('input', (evt) => {
    state.railQuery = evt.target.value
    renderRail()
  })
  const setRailHidden = (hidden) => {
    state.railHidden = hidden
    renderRail()
    container.querySelector(hidden ? '#mx-rail-show' : '#mx-rail-hide').focus()
  }
  container.querySelector('#mx-rail-hide').addEventListener('click', () => setRailHidden(true))
  container.querySelector('#mx-rail-show').addEventListener('click', () => setRailHidden(false))
  // Below 860 px the library slides over the mix (main.css), so it starts
  // hidden there and comes back when the window grows past it again.
  const narrow = window.matchMedia('(max-width: 860px)')
  const fitRail = () => { state.railHidden = narrow.matches; renderRail() }
  narrow.addEventListener('change', fitRail)
  if (narrow.matches) fitRail()
  mountRecommendedPlugins(container.querySelector('#recommended-plugins'), window.noctivago)
  mountAddSound(container.querySelector('#add-sound-slot'))
  els.mixKind = container.querySelector('#mx-kind')
  els.mixTitle = container.querySelector('#mx-title')
  els.mixMeta = container.querySelector('#mx-meta')
  els.mixTabs = [...container.querySelectorAll('.mx-tab')]
  els.mixSort = container.querySelector('#mx-sort')
  els.bulkSelectToggle = container.querySelector('#bulk-select-toggle')
  els.bulkSelectBar = container.querySelector('#bulk-select-bar')
  els.bulkSelectCount = container.querySelector('#bulk-select-count')
  els.bulkSelectPreset = container.querySelector('#bulk-select-preset')
  els.bulkSelectDone = container.querySelector('#bulk-select-done')
  els.soundList = container.querySelector('#sound-list')
  els.emptyState = container.querySelector('#empty-state')
  els.emptyState.addEventListener('click', onEmptyStateClick)

  // Changing the arrangement lets the dimmed "just taken out" cards go, as the mock does.
  for (const tab of els.mixTabs) {
    tab.addEventListener('click', () => {
      state.mixArrange = tab.dataset.arrange
      state.mixLeaving.clear()
      render()
    })
  }
  els.mixSort.addEventListener('change', () => {
    state.mixSort = els.mixSort.value
    render()
  })
  // Head Undo/Redo follow the app-wide history (core/history.js); keys are in core/keymap.js.
  const undoBtn = container.querySelector('#mx-undo')
  const redoBtn = container.querySelector('#mx-redo')
  const syncHistoryButtons = () => {
    const labels = history.peekLabels()
    for (const [btn, can, label, word] of [[undoBtn, history.canUndo(), labels.undo, 'Undo'], [redoBtn, history.canRedo(), labels.redo, 'Redo']]) {
      btn.disabled = !can
      btn.title = can ? `${word} ${label}`.trim() : `Nothing to ${word.toLowerCase()}`
    }
  }
  undoBtn.addEventListener('click', () => history.undo())
  redoBtn.addEventListener('click', () => history.redo())
  history.onChange(syncHistoryButtons)
  syncHistoryButtons()
  document.addEventListener('mixer:delete-selected', deleteSelectedSounds)
  container.querySelector('#mx-save-new').addEventListener('click', async () => {
    await openPresetsModal()
    openPresetNameRow('save')
  })
  els.bulkSelectToggle.addEventListener('click', () => {
    state.selectMode = !state.selectMode
    if (!state.selectMode) state.selectedIds.clear()
    updateBulkSelectUI()
    render()
  })
  els.bulkSelectDone.addEventListener('click', () => {
    state.selectMode = false
    state.selectedIds.clear()
    updateBulkSelectUI()
    render()
  })
  els.bulkSelectPreset.addEventListener('change', async () => {
    const key = els.bulkSelectPreset.value
    els.bulkSelectPreset.value = ''
    if (!key) return
    await applyBulkFilterPreset(key === 'reset' ? BULK_NEUTRAL_FILTERS : BULK_FILTER_PRESETS[key])
  })
  updateBulkSelectUI()
  // One settings read up front, reused by all three startup steps below
  // instead of each re-fetching its own copy: restore the master volume
  // slider immediately (before anything can play), then restore whichever
  // preset's Sound Group/whole-mix processing was active, then (only then)
  // actually resume playback - see restoreLastActivePreset's own doc
  // comment for why the ordering matters.
  api.settings.get().then(async (settings) => {
    globalVolumeGain = settings.globalVolumeGain
    updateToolbar({ volumeGain: globalVolumeGain })
    applyGlobalVolume()
    presetAutosaveUserEnabled = settings.presetAutosaveEnabled
    els.presetAutosaveToggle.checked = presetAutosaveUserEnabled
    await refreshList()
    await restoreLastActivePreset(settings)
    // The mix is the restored one now - from here on, edits are the user's and
    // should autosave into the loaded preset, also while the sounds resume
    // (resuming adds none, so it saves nothing by itself).
    presetAutosaveReady = true
    await maybeResumeOnLaunch(settings)
  })
  // mount() only ever runs once (TabHost lazily mounts each tab a single
  // time), so this is a one-time listener registration, not a per-mount leak.
  window.noctivago.tray.onTogglePlayPause(toggleGlobalPlayback)
  // Lets a sound auto-imported by a watched folder show up immediately even
  // if the user never leaves the Mixer tab (onShow's refresh alone would
  // only catch it on the next tab switch).
  window.noctivago.library.onChanged(refreshList)
  // RecordDialog.js dispatches this on the document (rather than a direct
  // call) since it has no import path back into this module - same "core
  // module talks to the Mixer via a DOM event" pattern the Solo bridge below
  // already established.
  document.addEventListener('library:recorded', refreshList)
document.addEventListener('library:linked', refreshList)
// A sound being added from a link shows as a placeholder row in the rail (core/pendingAdd.js).
onPendingAdd(() => renderRail())
  // See applySolo's own comment for why this is a window event rather than a
  // direct call - Remix's Solo button dispatches { soundId, active }.
  window.addEventListener('noctivago:solo', (e) => {
    applySolo(e.detail.soundId, e.detail.active)
  })
  // The sleep timer (core/SleepTimer.js) dispatches this when its timer
  // elapses with the "stop all sounds" action - same DOM-event bridge, since
  // that core module has no import path into the Mixer's playback state.
  window.addEventListener('noctivago:stop-all-playback', pauseMix)
  // The Remix plugin's Sound mode dispatches this (debounced) whenever the
  // Fluctuation controls change, having already persisted the new value via
  // library.updateFluctuation. Patch the cached entry and reconcile just
  // that live source, so a sound already in the mix picks up the new drift
  // immediately rather than only on the next full tab-switch refresh -
  // matching how the whole-mix/group preview bridges keep the Mixer in sync.
  window.addEventListener('noctivago:sound-fluctuation-changed', (e) => {
    const { soundId, fluctuation } = e.detail ?? {}
    if (!soundId) return
    const entry = state.library.find((s) => s.id === soundId)
    if (!entry) return
    entry.fluctuation = fluctuation
    reconcileSource(entry)
  })
  // Per-preset sound overrides (planned 2026-09-12, "presets as primary
  // context") - the Remix plugin's Sound mode dispatches this after a
  // successful override save (see plugins/editor/index.js's performSave),
  // having already persisted it via presets:updateSoundOverride. Same
  // "patch the cache, reconcile just that source" pattern as the
  // fluctuation listener above, scoped to the active preset the same way
  // the whole-mix/group preview bridges already are.
  // BUG FIX (v0.1.194): the baked loop clip (getUserData()/clips/<id>.wav)
  // and its loopClipReady/Start/End/Filters/CrossfadeSeconds/SpeedPitch
  // bookkeeping always live on the *shared* baseline sound record (see
  // library.js's setLoopClipReady, called from the same audio:renderLoopClip
  // handler regardless of whether the edit that triggered it came from an
  // override or a baseline Save) - a per-preset override never gets its own
  // separate clip file. So patching only the override here (as this listener
  // used to) left state.baselineById's own loopClip* fields pointing at
  // whatever they were before the bake, which loopClipEligible then compared
  // the freshly-changed speedPitch/filters against and correctly found
  // stale - permanently falling back to stream mode (no live pitch-shift
  // there) instead of picking up the just-baked, already-correct clip. Both
  // listeners now funnel the event's `loopClip` payload through this same
  // helper so the shared baseline record - which every path's eligibility
  // check reads from - always reflects the bake that actually just happened.
  //
  // A pure field-mapper rather than a get-spread-set itself (self-review,
  // v0.1.196: the original shape did its own get+set here, then the
  // sound-baseline-changed listener below did a *second* get+set of the
  // same entry for its own `patch` fields - two full object clones and two
  // Map writes per event where one merged spread does) - each call site
  // folds this into its own single state.baselineById.set().
  const loopClipPatchFields = (loopClip) =>
    loopClip
      ? {
          loopClipReady: loopClip.ready,
          loopClipStart: loopClip.start,
          loopClipEnd: loopClip.end,
          loopClipFilters: loopClip.filters,
          loopClipCrossfadeSeconds: loopClip.crossfadeSeconds,
          loopClipSpeedPitch: loopClip.speedPitch
        }
      : {}
  window.addEventListener('noctivago:sound-override-changed', (e) => {
    const { presetId, soundId, overrides, loopClip } = e.detail ?? {}
    if (!soundId) return
    // BUG FIX (self-review, v0.1.196): this used to sit behind the
    // presetId !== state.activePresetId check below, so saving an override
    // for a preset that *isn't* the one currently loaded in the Mixer never
    // patched the baseline's own loopClip* bookkeeping - even though the
    // bake it describes always lands on the one shared clip file every
    // preset's override reads from (see patchBaselineLoopClip's own comment
    // above). Left unpatched, the baseline's stale loopClipSpeedPitch/
    // Filters could coincidentally still match whatever preset *is* active,
    // making loopClipEligible wrongly report the bake valid - so buffer mode
    // would play a clip that now actually contains a *different* preset's
    // baked settings, with no staleness indicator to catch it. The physical
    // file was overwritten regardless of which preset is active, so this
    // must run unconditionally; only the live-reconcile below (which only
    // matters for whatever's actually audible right now) stays gated on the
    // active preset.
    if (loopClip) {
      const overrideBaseline = state.baselineById.get(soundId)
      if (overrideBaseline) state.baselineById.set(soundId, { ...overrideBaseline, ...loopClipPatchFields(loopClip) })
    }
    if (presetId !== state.activePresetId) return
    // Remix edited a sound that is out of the mix: only its parked copy
    // changes (presets.js updatePresetSoundOverride), it stays out.
    if (e.detail.parked) {
      const parked = { ...state.activePresetRemovedOverrides }
      if (overrides) parked[soundId] = overrides
      else delete parked[soundId]
      state.activePresetRemovedOverrides = parked
      recomputeEffectiveLibrary()
      const parkedEntry = state.library.find((s) => s.id === soundId)
      if (parkedEntry) reconcileSource(parkedEntry)
      return
    }
    // Remix only writes an override for a sound the stored preset contains,
    // so a missing entry just means this copy is behind - add it rather than
    // drop the edit.
    const item = state.activePresetSounds.find((s) => s.soundId === soundId)
    if (item) item.overrides = overrides
    else {
      state.activePresetSounds = [
        ...state.activePresetSounds,
        { soundId, volume: state.volumes.get(soundId) ?? DEFAULT_VOLUME, overrides }
      ]
    }
    recomputeEffectiveLibrary()
    const entry = state.library.find((s) => s.id === soundId)
    if (entry) reconcileSource(entry)
  })
  // BUG FIX (reported directly): a Remix Sound-mode Save whose sound isn't a
  // member of the pinned preset writes straight to the shared baseline (see
  // plugins/editor/index.js's performSave, the `else` branch) instead of a
  // preset override - and unlike the override path above, that write had no
  // push channel back to an already-mounted Mixer at all. `library:changed`
  // (window.noctivago.library.onChanged, wired above) is watch-folder-only,
  // so a sound already playing kept using its old in-memory trim/filters/
  // crossfade/Speed-Pitch/play-mode/scatter/schedule until the next tab
  // switch happened to rerun refreshList(). Reported case: disabling a
  // scatter sound's pitch/speed range "still kept pitch randomized and also
  // speed" - the edit was saved correctly, it just never reached the sound
  // actually playing. Same "patch the cache, recompute, reconcile just that
  // source" shape as the override listener above, but patching
  // state.baselineById (the raw cache recomputeEffectiveLibrary rebuilds
  // state.library from) rather than an override, since there's no override
  // involved here.
  window.addEventListener('noctivago:sound-baseline-changed', (e) => {
    const { soundId, loopClip, ...patch } = e.detail ?? {}
    if (!soundId) return
    const baseline = state.baselineById.get(soundId)
    if (!baseline) return
    state.baselineById.set(soundId, { ...baseline, ...patch, ...loopClipPatchFields(loopClip) })
    recomputeEffectiveLibrary()
    const entry = state.library.find((s) => s.id === soundId)
    if (entry) reconcileSource(entry)
  })
  // The Remix plugin's Preset mode (plugins/editor/) dispatches this on
  // every control change while editing a preset, and once more with the
  // saved values when leaving that mode (so an unsaved preview reverts). Same
  // window-CustomEvent bridge as the Solo button - the plugin only has the
  // curated window.noctivago IPC surface, no line to this module's engine.
  // Only the currently-loaded preset's edits are applied, so editing preset A
  // while preset B is the live mix changes nothing you can hear.
  window.addEventListener('noctivago:whole-mix-preview', (e) => {
    if (!e.detail || e.detail.presetId !== state.activePresetId) return
    engine.wholeMix.set(e.detail.wholeMix ?? null)
  })
  // Sound Groups (see AudioEngine.js's SoundGroupChain) - same two-event
  // shape as whole-mix-preview above, split for the same reason: a live
  // filter/EQ drag needs no re-fetch (just forwarded straight to the
  // already-installed chain), while a structural change (create/delete/
  // membership, from either this Mixer's own context menu or the Preset
  // Remix plugin) needs a fresh copy of the preset's groups and every live
  // source re-routed to match.
  window.addEventListener('noctivago:sound-group-preview', (e) => {
    if (!e.detail || e.detail.presetId !== state.activePresetId) return
    engine.previewGroup(e.detail.groupId, e.detail.filters)
    const groupId = e.detail.groupId
    const before = groupDriftMemberKey(groupFluctuationForGroup(groupId))
    state.groupFilterPreviews.set(groupId, e.detail.filters ?? null)
    // Only a change to what the group hands its members (a per-sound axis's
    // settings, or the shared pan switch) needs the members reconciled.
    if (before !== groupDriftMemberKey(e.detail.filters?.fluctuation)) {
      for (const entry of state.library) reconcileSource(entry)
    }
  })
  window.addEventListener('noctivago:sound-groups-changed', async (e) => {
    if (!e.detail || e.detail.presetId !== state.activePresetId) return
    const presets = await api.presets.list()
    const preset = presets.find((p) => p.id === state.activePresetId)
    state.groups = preset?.groups ?? []
    state.groupFilterPreviews.clear()
    engine.setSoundGroups(state.groups)
    renderMixHead(libraryNow()) // the head counts groups
    // "Adding to group adds to mix" (owner request, 2026-09-17: a group's
    // sounds silently weren't in the mix at all, easy to miss since a
    // group's member checklist looks like membership on its own).
    // presets:updateGroups (src/main/presets.js) already adds a newly-joined
    // sound to the preset's own sounds[] and flips its shared `included`
    // flag - adoptActivePresetSounds picks up the sounds[] side. Only the
    // one soundId the dispatching call site says it just joined (not every
    // current group member) is auto-played here - scanning all members
    // instead could resurrect a sound the user deliberately removed from
    // the mix earlier but that's still listed as a group member (group
    // membership is sticky; mix membership isn't), if this event fires
    // again for an unrelated group edit before that removal's own autosave
    // has committed to disk.
    if (preset) adoptActivePresetSounds(preset)
    const joinedId = e.detail.joinedSoundId
    if (preset && joinedId && !state.included.has(joinedId)) {
      const entry = state.library.find((s) => s.id === joinedId)
      if (entry && entry.status !== 'missing') {
        mixPaused = false
        startPlayback(joinedId, entry).catch((err) => console.error('Failed to auto-play newly grouped sound', entry.name, err))
      }
    }
    for (const entry of state.library) reconcileSource(entry)
    for (const [id, source] of state.sources) engine.routeSound(id, source)
    // BUG FIX (self-review, v0.1.149): a group solo's own member snapshot
    // (applyGroupSolo's memberIds) is only ever captured at the moment
    // solo started - deleting the soloed group here (or editing its
    // membership) previously left state.soloedGroupId pointing at a group
    // that either no longer exists (its own sounds stay muted forever, with
    // no UI left to un-stick them since the group itself is gone) or has
    // stale members (added sounds stay muted, removed ones stay silenced).
    // Re-derive it from the freshly-fetched groups every time this fires.
    if (state.soloedGroupId) {
      const stillActive = state.groups.find((g) => g.id === state.soloedGroupId)
      if (stillActive) applyGroupSolo(stillActive.id, stillActive.soundIds)
      else releaseGroupSolo()
    }
    // v0.1.147: each Mixer row now shows a group-membership badge
    // (components/SoundRow.jsx's group badge), so a membership change needs to actually
    // re-render the list - previously this listener only ever fed the
    // right-click context menu (computed fresh on each open), so a missing
    // render() here was invisible.
    render()
  })
  // The merged Remix tab's live spectrogram, for Preset/Group mode: unlike
  // every other bridge above (one-way, core reacts to a plugin's edit), this
  // one is a synchronous request/response over the same window-CustomEvent
  // mechanism - the plugin dispatches with a mutable `detail` object and
  // reads `detail.node` right after dispatchEvent() returns, since listeners
  // run synchronously in the same tick. A real AnalyserNode reference (not
  // serialized data) is safe to hand across here because plugin code and
  // this module run in the same JS realm (both are plain renderer-process
  // code loaded into the same window - only the main-process/Node boundary
  // is actually sandboxed, see CLAUDE.md's Plugins section) - polling the
  // node every animation frame this way costs nothing extra per frame, no
  // recurring event traffic. Only ever resolves a node for whichever
  // preset/group is *actually the live one* (state.activePresetId /
  // engine.groupChains), same scoping every other whole-mix/group bridge
  // above already enforces - editing a preset/group that isn't loaded
  // correctly gets `null` back (nothing playing to visualize).
  window.addEventListener('noctivago:request-analyser', (e) => {
    const d = e.detail
    if (!d || d.presetId !== state.activePresetId) return
    if (d.kind === 'whole-mix') d.node = engine.wholeMix.analyser
    else if (d.kind === 'group') d.node = engine.groupChains.get(d.groupId)?.analyser ?? null
  })

  // The merged Remix tab's Preset/Group-mode Play button (v0.1.148) -
  // reported directly ("where's the play button for the preset and group?")
  // since Preset/Group mode previously only ever previewed live if that
  // preset already happened to be playing in the Mixer, with no way to
  // actually start it from Remix itself. Fire-and-forget, same window-
  // CustomEvent bridge as every other plugin/core crossing in this app -
  // loadPreset() is async (awaits engine.resume() + a startPlayback per
  // sound), so this can't be the same synchronous request/response shape
  // request-analyser uses; the plugin instead polls noctivago:request-
  // mixer-status (below) on its own tick loop to learn when the load lands.
  window.addEventListener('noctivago:remix-load-preset', async (e) => {
    const { presetId, soloGroupId } = e.detail ?? {}
    if (!presetId) return
    const presets = await api.presets.list()
    const preset = presets.find((p) => p.id === presetId)
    if (preset) await loadPreset(preset)
    // Optional: the Group-mode Solo button firing this when its preset
    // wasn't loaded yet - loadPreset() is async, so soloing has to wait
    // for it to actually land rather than firing as a separate, immediately
    // -dispatched event that would race ahead of the load and silently
    // no-op against a still-stale state.activePresetId.
    if (soloGroupId && state.activePresetId === presetId) {
      const group = state.groups.find((g) => g.id === soloGroupId)
      if (group) applyGroupSolo(soloGroupId, group.soundIds)
    }
  })
  window.addEventListener('noctivago:remix-toggle-playback', () => {
    toggleGlobalPlayback()
  })
  window.addEventListener('noctivago:remix-solo-group', (e) => {
    const { presetId, groupId } = e.detail ?? {}
    if (!presetId || presetId !== state.activePresetId) return
    const group = state.groups.find((g) => g.id === groupId)
    if (!group) return
    applyGroupSolo(groupId, group.soundIds)
  })
  window.addEventListener('noctivago:remix-unsolo-group', () => releaseGroupSolo())
  // Remix's Group/Preset player has a volume row (owner, 2026-11-11: it must
  // not disappear outside Sound mode). Those modes play through the Mixer, so
  // the row is the app's global volume, same as the toolbar slider. It sends
  // a slider position (0..1, middle = unity) so the plugin needs no copy of
  // the volume scale.
  window.addEventListener('noctivago:remix-set-volume', (e) => {
    const position = Number(e.detail?.position)
    if (Number.isFinite(position)) onGlobalVolumeInput(positionToGain(position))
  })
  window.addEventListener('noctivago:remix-toggle-mute', () => toggleGlobalMute())
  // Remix's library drill-in panel (group members, a preset's loose sounds)
  // sets one sound's volume in the loaded preset: the same path as that
  // card's slider here (live gain, library volume, preset autosave). The
  // card redraws once the drag settles. `applied` tells Remix not to write
  // the preset itself.
  let remixVolumeRender = null
  window.addEventListener('noctivago:remix-set-sound-volume', (e) => {
    const d = e.detail
    const volume = Number(d?.volume)
    if (!d?.soundId || d.presetId !== state.activePresetId || !Number.isFinite(volume)) return
    changeVolume(d.soundId, Math.max(0, volume))
    d.applied = true
    clearTimeout(remixVolumeRender)
    remixVolumeRender = setTimeout(render, 150)
  })
  window.addEventListener('noctivago:remix-preview-sound', (e) => {
    const { soundId, stop } = e.detail ?? {}
    if (stop) {
      els.railPreview?.stop()
      return
    }
    const entry = state.library.find((s) => s.id === soundId)
    if (!entry || !els.railPreview) return
    els.railPreview.previewSound({ id: entry.id, name: entry.name, meta: '' })
  })
  window.addEventListener('noctivago:remix-toggle-sound-mute', (e) => {
    if (e.detail?.soundId) toggleMute(e.detail.soundId)
  })
  // Synchronous request/response, same shape as request-analyser - the
  // Remix tab's Play/Pause icon and Group-mode Solo button need to reflect
  // real Mixer state (is anything playing, is this preset the active one,
  // is a group currently soloed) without holding a direct reference into
  // this module.
  window.addEventListener('noctivago:request-mixer-status', (e) => {
    const d = e.detail
    if (!d) return
    d.activePresetId = state.activePresetId
    d.isPlaying = state.playing.size > 0
    d.soloedGroupId = state.soloedGroupId
    d.volumePosition = gainToPosition(globalVolumeGain)
    d.muted = state.globalMuted
    // Per-sound state for Remix's drill-in panel.
    d.soundVolumes = Object.fromEntries(state.volumes)
    d.mutedSoundIds = [...state.mutedSounds]
    d.soloedSoundId = state.soloedSoundId ?? null
    const prev = els.railPreview?.get()
    d.previewSoundId = prev?.playing ? (prev.target?.id ?? null) : null
  })
}
