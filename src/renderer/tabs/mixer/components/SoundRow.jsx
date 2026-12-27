import { useEffect, useRef, useState } from 'react'
import { formatMeta, playDetail, groupBadgeColors, sideScrollDelta, wheelPosition } from '../domain/soundRow.js'
import { SoundName } from './SoundName.jsx'
import { SoundTags } from './SoundTags.jsx'
import { KnobLine, MissingControls, MixFoot } from './SoundControls.jsx'
import { PLAY_TYPES, playTypeOf } from './VolumeKnob.jsx'
import { PlayIcon, TrashIcon } from '../../../components/icons.jsx'
import { SLIDER_STEPS } from '../../../../shared/volumeScale.js'
import { MockIcon } from '../../../components/mockIcons.jsx'

// A click on any of these keeps its own meaning; every other spot on the card
// flips it in or out of the mix (or ticks it, in Select mode).
const OWN_CLICK = 'button, input, select, textarea, a, label, .knob, .tag-chip, .level-meter, .sound-row-name-input, [contenteditable]'

// The source ("Freesound", "Composite") sits in the meta line; hovering it keeps the
// license attribution and the composite hint visible.
function sourceTitle(entry) {
  if (entry.compositeSource) return `Baked from ${entry.compositeSource.members.length} sounds - open the Composite tab to edit`
  if (entry.source?.type === 'freesound') {
    return `From Freesound.org, by ${entry.source.username || 'unknown'}${entry.source.license ? ` (${entry.source.license})` : ''}`
  }
  return undefined
}

// "● Group frogs": a quiet line under the sound info (not a chip, not a tag). The dot
// carries the group's own color. Clicking opens the same menu as right-clicking the row.
// ui/levelMeters.js turns it red when the group's bus clips and caches its title; keying
// on the name remounts it on rename so that cache can't go stale.
function GroupLine({ name, id, colorSlot, onOpenMenu }) {
  return (
    <button
      type="button"
      className="sound-row-group-line"
      title={`In the "${name}" sound group - click to change`}
      style={id ? { '--group-color': groupBadgeColors(id, colorSlot).color } : undefined}
      data-meter-group={id ?? undefined}
      onClick={(evt) => {
        evt.stopPropagation()
        onOpenMenu(evt)
      }}
    >
      <i aria-hidden="true" />
      <span><b>{name}</b></span>
    </button>
  )
}

// Corner buttons, shown on hover or focus: test shot top-left, remove top-right.
function RowCorners({ entry, callbacks }) {
  // Scatter and scheduled sounds only: fire one shot now to test the
  // settings, whether or not the sound is in the mix.
  const canTestFire = entry.status !== 'missing' && (entry.playMode === 'scatter' || entry.playMode === 'scheduled')
  return (
    <>
      <div className="sound-row-corner sound-row-corner-l">
        {canTestFire && (
          <button
            type="button"
            className="btn btn-small btn-svg-icon"
            title="Play one shot now (test this configuration)"
            aria-label="Play one shot now"
            onClick={() => callbacks.onTestFire(entry.id)}
          >
            <PlayIcon />
          </button>
        )}
      </div>
      <div className="sound-row-corner sound-row-corner-r">
        <button
          type="button"
          className="btn btn-small btn-svg-icon sound-row-remove"
          title="Remove from library"
          aria-label="Remove from library"
          onClick={() => callbacks.onRemove(entry.id)}
        >
          <TrashIcon />
        </button>
      </div>
    </>
  )
}

// Mix order drag: grab a card's empty spot (never a knob, button or field: those
// keep their own drag) and drop it on another card; the cursor's side of that
// card (left half = before, right half = after) shows as an accent bar.
const DRAG_TYPE = 'application/x-noctivago-mix-card'

function dropSideOf(evt) {
  const box = evt.currentTarget.getBoundingClientRect()
  return evt.clientX < box.left + box.width / 2 ? 'before' : 'after'
}

function useRowDrag(entry, draggable, callbacks) {
  const [dragging, setDragging] = useState(false)
  const [dropSide, setDropSide] = useState(null)
  const fromControl = useRef(false)
  if (!draggable) return { props: {}, dragging: false, dropSide: null }
  const ours = (evt) => evt.dataTransfer.types.includes(DRAG_TYPE)
  return {
    dragging,
    dropSide,
    props: {
      draggable: true,
      onPointerDown: (evt) => {
        fromControl.current = Boolean(evt.target.closest?.(OWN_CLICK))
      },
      onDragStart: (evt) => {
        if (fromControl.current) {
          evt.preventDefault()
          return
        }
        evt.dataTransfer.setData(DRAG_TYPE, entry.id)
        evt.dataTransfer.effectAllowed = 'move'
        setDragging(true)
      },
      onDragEnd: () => setDragging(false),
      onDragOver: (evt) => {
        if (!ours(evt) || dragging) return
        evt.preventDefault()
        evt.dataTransfer.dropEffect = 'move'
        const side = dropSideOf(evt)
        if (side !== dropSide) setDropSide(side)
      },
      onDragLeave: (evt) => {
        if (!evt.currentTarget.contains(evt.relatedTarget)) setDropSide(null)
      },
      onDrop: (evt) => {
        if (!ours(evt)) return
        evt.preventDefault()
        setDropSide(null)
        const draggedId = evt.dataTransfer.getData(DRAG_TYPE)
        if (draggedId && draggedId !== entry.id) callbacks.onReorderDrop(draggedId, entry.id, dropSideOf(evt))
      }
    }
  }
}

// One knob card, one centered column: corner buttons, mute / knob / solo,
// name, play type, length and size, badges and tags, In Mix and the level
// meter (see main.css's .sound-row).
export function SoundRow({ entry, state, draggable, callbacks, allTags, editRequest }) {
  const missing = entry.status === 'missing'
  const drag = useRowDrag(entry, draggable, callbacks)
  const className = [
    'sound-row',
    state.included && 'sound-row-on',
    state.muted && 'sound-row-muted',
    missing && 'sound-row-missing',
    state.selectMode && 'sound-row-selectable',
    state.selected && 'sound-row-selected',
    state.leaving && 'sound-row-leaving',
    draggable && 'sound-row-draggable',
    drag.dragging && 'dragging',
    drag.dropSide && `sound-row-drop-${drag.dropSide}`
  ]
    .filter(Boolean)
    .join(' ')
  const openMenu = (evt) => callbacks.onContextMenu(entry.id, evt)
  const ref = useRef(null)

  // Side-scroll (or Shift+scroll) anywhere on the card turns the volume. Native
  // listener: React's onWheel is passive and could not stop the list scrolling.
  useEffect(() => {
    const li = ref.current
    if (!li) return undefined
    const onWheel = (evt) => {
      const delta = sideScrollDelta(evt)
      const slider = li.querySelector('.sound-row-volume')
      if (!delta || !slider) return
      evt.preventDefault()
      const pos = wheelPosition(Number(slider.value) / SLIDER_STEPS, delta)
      slider.value = String(Math.round(pos * SLIDER_STEPS))
      slider.dispatchEvent(new Event('input', { bubbles: true }))
    }
    li.addEventListener('wheel', onWheel, { passive: false })
    return () => li.removeEventListener('wheel', onWheel)
  }, [])

  const onCardClick = (evt) => {
    // composedPath is taken at click time: pressing Mute swaps its icon, so by now
    // evt.target may be detached and closest() would miss the button (the click
    // then fell through and pulled the sound out of the mix).
    const path = evt.nativeEvent.composedPath?.() ?? [evt.target]
    if (path.some((node) => node.matches?.(OWN_CLICK))) return
    if (state.selectMode) callbacks.onToggleSelect(entry.id)
    // A double-click on the name renames; its two clicks must not pull the sound out of the mix.
    else if (path.some((node) => node.matches?.('.sound-row-name'))) return
    else if (!missing && !state.loading) callbacks.onToggleIncluded(entry.id)
  }
  const playType = PLAY_TYPES[playTypeOf(entry)]

  return (
    <li
      ref={ref}
      onClick={onCardClick}
      className={className}
      data-id={entry.id}
      onContextMenu={(evt) => {
        evt.preventDefault()
        openMenu(evt)
      }}
      {...drag.props}
    >
      {state.selectMode && (
        <label className="sound-row-select">
          <input type="checkbox" checked={state.selected} onChange={() => callbacks.onToggleSelect(entry.id)} />
        </label>
      )}
      {!missing && <RowCorners entry={entry} callbacks={callbacks} />}
      {missing ? (
        <div className="sound-row-lost-icon">
          <MockIcon name="triangle-alert" size={24} />
        </div>
      ) : (
        <KnobLine entry={entry} state={state} callbacks={callbacks} />
      )}
      <div className="sound-row-name-row">
        <SoundName
          name={entry.name}
          editToken={editRequest?.field === 'name' ? editRequest.token : 0}
          onRename={(name) => callbacks.onRename(entry.id, name)}
        />
      </div>
      {!missing && (
        <div className={'sound-row-mode sound-row-mode-' + playTypeOf(entry)}>
          <playType.Icon size={12} />
          <span>{playDetail(entry) ? `${playType.label} · ${playDetail(entry)}` : playType.label}</span>
        </div>
      )}
      <div className="sound-row-meta-line">
        {missing ? (
          <span className="sound-row-meta sound-row-lost-text" title={sourceTitle(entry)}>File not found. The rest of the mix keeps playing.</span>
        ) : (
          <span className="sound-row-meta" title={sourceTitle(entry)}>{formatMeta(entry)}</span>
        )}
        {state.error && <span className="sound-row-error">{state.error}</span>}
      </div>
      {!missing && state.groupName && (
        <GroupLine key={state.groupName} name={state.groupName} id={state.groupId} colorSlot={state.groupColorSlot} onOpenMenu={openMenu} />
      )}
      <div className="sound-row-info">
        <SoundTags
          tags={entry.tags ?? []}
          allTags={allTags}
          editToken={editRequest?.field === 'tags' ? editRequest.token : 0}
          onChange={(tags) => callbacks.onTagsChange(entry.id, tags)}
        />
      </div>
      {missing ? (
        <MissingControls onRelink={() => callbacks.onRelink(entry.id)} onRemove={() => callbacks.onRemove(entry.id)} />
      ) : (
        <MixFoot id={entry.id} state={state} callbacks={callbacks} />
      )}
    </li>
  )
}
