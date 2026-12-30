import { app } from 'electron'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { runFfmpegToFile, runFfmpegPipe, runFfmpegWithStdin, runFfmpegChain } from './runFfmpeg.js'
import { createVarispeedLooper } from './varispeedCore.js'
import { renderClipToPath, buildEqBandFilter, eqBandStageCount, buildEchoFilter, applyReverbPass, probeChannelCount } from './loopClip.js'
import { renderGainEnvelopeWav, hasVolumeFluctuation } from './gainEnvelope.js'
import { renderPitchCommandFile, pitchCommandFilter, hasPitchFluctuation, samplePitchRatios } from './pitchEnvelope.js'
import { hasPanFluctuation, panDriftGraph } from './panDrift.js'
import { renderPanEnvelopeWav } from './panEnvelope.js'
import { stereoPanMatrix, normalizePan } from '../../shared/pan.js'
import { buildPanFilter } from './panFilter.js'
import { effectiveMemberFluctuation, busFluctuation } from '../../shared/groupDrift.js'
import { resolveFfmpegPath } from './ffmpegPath.js'
import { renderVisualizationVideo } from './visualizationVideo.js'
import { renderImageLoopVideo } from './imageLoopVideo.js'
import { applyOcclusionToFilters, MAX_BUFFER_CLIP_SECONDS } from '../../shared/constants.js'
import { mapPool } from './mapPool.js'
import { planBatches, EVENT_BATCH_SIZE_VARIANTS, EVENT_BATCH_SIZE_LIGHT } from './batchPlan.js'
import { buildLaneGraph, clipTracksToWindow, LANE_SAMPLE_RATE } from './trackLanes.js'
import { mixToOpusInParallel, planWindows } from './segmentedEncode.js'
import { OPUS_RATE } from './oggOpus.js'

// "Export" (plugins/export/): bakes a whole preset down to one audio file of
// a chosen length/format, rather than playing it live. The renderer side
// (plugins/export/simulate.js) already worked out *when* each sound's shots
// would land over the export's duration - reusing the exact same
// randomization/scheduling math the real playback sources use, just run as
// a dry loop instead of a real audio-scheduling timer - and hands this
// module a plain event list per sound. This module only has to answer *how*
// to actually render that into audio.
//
// PIPELINE (rewritten for speed, see the task-list "MAKE MULTI-HOUR EXPORT
// AS FAST AS POSSIBLE" item - the old shape ran one full-export-duration
// ffmpeg pass *per sound per event-batch* plus a combine plus a final
// mixdown, ~2N+2 full-duration passes; a 3h export with a couple of Random
// Interval sounds churned through 100+ hours of audio):
//
// 1. One short "shot" clip per sound (reusing loopClip.js's bake, unchanged;
//    a loop sound's already-cached clip is reused directly when its
//    trim/filters/crossfade/speed still match - see cachedClipPath).
// 2. For a scatter/scheduled sound, one *sliced* batch track per
//    EVENT_BATCH_SIZE events, rendered over only that batch's real time span
//    (the events are chronological - verified in simulate.js - so a batch is
//    a contiguous slice), not padded to the whole export length. The sum of
//    every batch's span across every sound is ~1x the export duration total,
//    instead of nBatches x duration.
// 3. One final ffmpeg pass: every loop sound's short shot as a
//    `-stream_loop -1 -i` input through `volume`, every sliced batch track
//    `adelay`'d to its absolute offset, all `amix`ed together (normalize=0 -
//    honest summing, matching how the live Mixer's own AudioContext sums its
//    per-sound gains rather than auto-dividing by sound count), then the
//    whole-mix highpass/lowpass/gain and fade in/out applied *last* (the
//    owner's explicit ordering), then encoded. The rubberband pitch work all
//    happened already in the (short) sliced-batch renders, so this pass is
//    cheap PCM mixing + one encode even for a multi-hour output.
//
// Intermediates are FLAC (roughly halves the multi-GB temp I/O a long dense
// export writes; codec cost is negligible next to that) and forced to
// stereo/44.1k so the final `amix` never hits a channel-layout mismatch.
//
// Steps 1 and 2 are all mutually independent passes. By default they run one
// at a time (concurrency 1). With `fasterExport` (the export:run handler
// passes settings.fasterExport straight through) they run `concurrency` at a
// time via mapPool - bounded by core count and FASTER_EXPORT_CONCURRENCY_CAP
// - and rubberband switches to its faster pitch mode. Step 3 is one pass
// regardless, UNLESS `parallelMixdown` (Export Part B, a second/separate
// opt-in toggle) is also on - see tileLoopShotFull/renderFinalMixFromTracks
// below for why and how step 3 itself gets split into independent
// per-loop-sound passes in that case.

// Batch sizing (EVENT_BATCH_SIZE, EVENT_BATCH_SIZE_LIGHT, the span cap) and
// planBatches live in batchPlan.js.
// Below this a pitch shift is inaudible - skip the (expensive) rubberband
// node entirely, matching how eqNodeType elsewhere treats a true no-op as
// "skip the node," not "run it at neutral settings."
const IDENTITY_PITCH_EPSILON_SEMITONES = 0.02
// Below this a per-shot speed factor is inaudible (mirrors
// pitchStretch.js's IDENTITY_SPEED_EPSILON) - a batch of shots all within
// this of 1.0x, with no pitch variation either, needs no rubberband.
const IDENTITY_SPEED_EPSILON = 0.005

const INTERMEDIATE_EXT = 'flac'
const INTERMEDIATE_CODEC = ['-c:a', 'flac', '-ar', '44100', '-ac', '2']

// Windows caps a process command line at ~32,767 characters, and every
// "-i <temp path>" pair is ~95 of them. The final mixdown - and any combine
// pass - takes one input per piece it merges, so a big export (long
// duration, or a Random Interval / Scheduled sound firing very often) can
// produce enough sliced-batch tracks to blow that limit outright (reported:
// "Export failed: spawn ENAMETOOLONG"). Keep every pass's input count under
// this by pre-combining batch tracks in rounds before the final mixdown.
// 128 * ~100 chars = ~13 KB of command line, still a comfortable margin
// under the ~32,767 limit even with a long user profile path; a combine
// pass is just adelay + amix (no rubberband), so a wide one stays cheap and
// can't hit the v0.1.85 memory blowup. Raised from 32 (v0.1.136) so a dense
// export whose batch tracks were already thinned by EVENT_BATCH_SIZE_LIGHT
// usually skips the pre-combine ("Merging N track groups") round entirely.
const MAX_INPUTS_PER_PASS = 128

// BUG FIX (2026-09-16, root-caused from a real owner-reported "export takes
// too long" complaint via the per-step export-log.txt this pipeline already
// writes - see the "Merging N track groups…" comments on combineTracks and
// reduceTrackCount below for the actual mechanism). A real 245-track merge
// took 33m35s of a ~49-minute export - the single biggest phase by far.
// reduceTrackCount used to chunk tracks by raw array position, with no
// regard for their .offset (absolute position in the export timeline) - and
// batch tracks land in that array interleaved across every event sound's own
// full duration (mapPool processes across sound boundaries to keep the pool
// saturated, so completion order - and therefore array order - has no time
// locality at all). A ~120-track chunk drawn that way, from a timeline with
// many sounds' events spread across the whole export, ends up with offsets
// spanning nearly the *entire* duration, so combineTracks's own amix has to
// render an output nearly as long as the whole export just to hold a
// scattering of short real clips - exactly the "N x full duration" cost the
// v0.1.99 pipeline rewrite was built to eliminate in the first place, just
// reintroduced one level up. Chunking a *sorted-by-offset* copy into groups
// this much smaller than MAX_INPUTS_PER_PASS keeps each chunk's own time
// window narrow (many more, far cheaper chunks instead of few, enormous
// ones) - MAX_INPUTS_PER_PASS itself stays as the final pass's own hard
// command-line-length cap, unrelated to this.
const MERGE_CHUNK_SIZE = 32

// Shared rubberband options for every pitch/tempo pass in the export
// pipeline. BUG FIX + optimization (2026-09-16, benchmarked against the real
// bundled ffmpeg over repeated runs, both graph shapes this pipeline uses):
//
// - `pitchq=speed` was REMOVED. It had been applied only under "Faster
//   export", documented here as "rubberband's fast (slightly lower quality)
//   mode" - but measured, it is consistently ~38% *slower* on this ffmpeg
//   build (20-event batch: 3250ms plain vs 4485ms with it; whole-clip:
//   4900ms vs 5167ms; every repetition, both shapes). So the toggle meant to
//   speed exports up was paying a real time penalty *and* asking for lower
//   pitch quality. Nothing to trade off - dropping it is faster and better.
// - `channels=together` was ADDED. ~1.12x faster (rubberband processes the
//   stereo pair once instead of each channel independently) and it fixes the
//   same class of defect already fixed on the live-playback side in v0.1.112:
//   shifting L and R independently decorrelates them, producing stereo smear
//   / comb filtering when summed to mono. The ffmpeg path never got that
//   fix; this is it.
//
// Net on the hot per-event batch path vs what "Faster export" used to run:
// ~1.55x, at strictly better quality.
const RUBBERBAND_OPTS = 'channels=together'

// "Faster export" (settings.fasterExport, OFF by default, passed in by the
// export:run handler). When on, the independent short passes - every shot
// bake, every sliced batch - run several at a time instead of sequentially.
// OFF ⇒ concurrency 1 (the pre-toggle behavior, unchanged).
//
// Optimization (2026-09-16): this used to be a hard cap of 4 regardless of
// the machine, justified by "a single 20-event rubberband batch was measured
// at ~500 MB" plus the documented v0.1.85 "took all my RAM and never
// finished" bug. That 500 MB measurement predates the v0.1.99 rewrite, which
// made every batch graph `apad` only to its *own* span instead of the whole
// export length - the comment right above EVENT_BATCH_SIZE even notes peak
// memory per batch is now "meaningfully lower than even that measurement",
// but the cap itself was never revisited. Measured on the current shape: 12
// concurrent 20-event rubberband batches peaked at ~1.6 GB of ffmpeg RSS in
// TOTAL (~130 MB each, not 500), while cutting a fixed 12-batch workload
// from 15675ms at concurrency 4 to 7966ms at concurrency 12 - a 1.97x win
// that the old cap was leaving on the floor on any machine with more than 4
// cores. The v0.1.85 failure mode is still real, so this stays bounded, just
// by what the machine can actually take rather than a fixed guess: never
// more than one core short of the box, never more than MEMORY_BUDGET_FRACTION
// of total RAM at PER_PASS_MEMORY_BUDGET_MB each, and never above a sane
// ceiling. On a 12-core/16 GB machine this yields 11; on a 2-core/4 GB one it
// stays at 1-2, i.e. at or below the old behavior.
const CONCURRENCY_HARD_CEILING = 12
const PER_PASS_MEMORY_BUDGET_MB = 512
const MEMORY_BUDGET_FRACTION = 0.5

function resolveConcurrency() {
  const cores = Math.max(1, (os.cpus()?.length ?? 2) - 1)
  const memBudgetMb = (os.totalmem() / 1048576) * MEMORY_BUDGET_FRACTION
  const byMemory = Math.max(1, Math.floor(memBudgetMb / PER_PASS_MEMORY_BUDGET_MB))
  return Math.max(1, Math.min(cores, byMemory, CONCURRENCY_HARD_CEILING))
}

function exportTempDir() {
  return path.join(app.getPath('userData'), 'export-tmp')
}

function tempPath(ext) {
  return path.join(exportTempDir(), `${crypto.randomUUID()}.${ext}`)
}

async function cleanupFiles(paths) {
  for (const p of paths) {
    try {
      if (p && fs.existsSync(p)) fs.unlinkSync(p)
    } catch {
      // best-effort - a leftover temp file isn't worth failing the export over
    }
  }
}

// Reported directly ("temporary export files are taking up some space...
// verify if the cleanup after export should be more agile"). Every write
// path into export-tmp (this file's own cleanupFiles calls, ipc.js's
// Composite bake) is careful to remove its own files via try/finally on
// every controlled exit - but none of that runs if the whole process dies
// mid-export instead of unwinding normally (force-quit, a crash, Windows
// forcing a restart, a laptop losing power) - a real, ordinary way for a
// multi-hour export's intermediates (which can be sizeable: per-batch
// tracks, full-duration tiled loop renders, group buses) to survive past
// the run that created them with nothing left to ever clean them up.
// Anything still in export-tmp at the *next* launch is guaranteed orphaned
// - no export or Composite bake can span an app restart - so a full sweep
// on startup is always safe, mirroring presetPortable.js's own
// sweepImportSessions() for the exact same reason.
export function sweepExportTempDir() {
  try {
    fs.rmSync(exportTempDir(), { recursive: true, force: true })
  } catch {
    // best-effort
  }
}

// Progress reporting for the Export tab's bar + verbose log. The rewrite has
// ~1 heavy full-duration pass (the final mix) plus many short ones (the
// sliced batches), so progress is weighted by *audio-seconds to process* -
// the sum of every batch's own span plus one full export duration for the
// final mix - rather than by "number of heavy passes" like the old shape.
// The cheap per-sound shot bakes aren't weighted, just announced via step().
//   { type:'step', label }            - a new phase started
//   { type:'tick', fraction }         - 0..1 across the whole export
function makeReporter(onProgress, totalWorkSeconds) {
  const total = Math.max(1, totalWorkSeconds)
  let doneSeconds = 0
  // Under "Faster export" several phases tick concurrently, so a raw
  // (doneSeconds + f) can briefly read lower than a previous tick when a
  // fresh batch starts. Clamp every reported fraction up to the highest one
  // emitted so far - the bar only ever moves forward.
  let maxFraction = 0
  const emit = (payload) => {
    if (!onProgress) return
    if (typeof payload.fraction === 'number') {
      maxFraction = Math.max(maxFraction, Math.min(1, payload.fraction))
      payload.fraction = maxFraction
    }
    try {
      onProgress(payload)
    } catch {
      // a progress-callback failure must never break the export
    }
  }
  return {
    step(label) {
      emit({ type: 'step', label, fraction: doneSeconds / total })
    },
    // progress within a phase `phaseSeconds` long; several may be running at
    // once under the faster-export toggle
    tick(secIntoPhase, phaseSeconds) {
      const f = Math.min(phaseSeconds, Math.max(0, secIntoPhase || 0))
      emit({ type: 'tick', fraction: Math.min(1, (doneSeconds + f) / total) })
    },
    completePhase(phaseSeconds) {
      doneSeconds += phaseSeconds
      emit({ type: 'tick', fraction: Math.min(1, doneSeconds / total) })
    }
  }
}

// True if any event in the list needs a rubberband pass (per-shot pitch or
// per-shot speed differs from neutral) - the same test eventBranchChain
// applies per event. A sound where this is false gets the big
// EVENT_BATCH_SIZE_LIGHT batches, since its branches are only volume/fade/
// adelay.
function eventsNeedRubberband(events) {
  return events.some((e) => eventVariant(e) !== null)
}

// Pitched/sped plays share pre-rendered versions of the shot. rubberband was
// ~85% of a placing batch's time (one pass per play), yet a sound's random
// pitch only spans a few semitones: rounded to 10 cents (at most 5 cents
// off a pitch that was random anyway) a ±1.5 semitone range leaves ~30
// versions however many plays there are. The owner's 9 h Beach export
// needed ~4,700 rubberband passes before, ~250 after. Speed rounds to its own no-op
// threshold (0.5%, a few ms on a shot's length).
const VARIANT_PITCH_STEP_SEMITONES = 0.1
const VARIANT_SPEED_STEP = IDENTITY_SPEED_EPSILON

// { key, pitch, speed } for a play that needs rubberband, null otherwise.
function eventVariant(evt) {
  const rawPitch = evt.pitchSemitones ?? 0
  const rawSpeed = evt.speedFactor ?? 1
  const pitchActive = Math.abs(rawPitch) >= IDENTITY_PITCH_EPSILON_SEMITONES
  const speedActive = Math.abs(rawSpeed - 1) >= IDENTITY_SPEED_EPSILON
  const pitchSteps = pitchActive ? Math.round(rawPitch / VARIANT_PITCH_STEP_SEMITONES) : 0
  const speedSteps = speedActive ? Math.round((rawSpeed - 1) / VARIANT_SPEED_STEP) : 0
  if (pitchSteps === 0 && speedSteps === 0) return null
  return {
    key: `${pitchSteps}/${speedSteps}`,
    pitch: pitchSteps * VARIANT_PITCH_STEP_SEMITONES,
    speed: 1 + speedSteps * VARIANT_SPEED_STEP
  }
}

// One rubberband pass over the shot -> float WAV, same settings the per-play
// branch used to run inline. Keeps the shot's channel count.
async function renderShotVariant(shotPath, variant) {
  const rb = []
  if (variant.pitch !== 0) rb.push(`pitch=${Math.pow(2, variant.pitch / 12).toFixed(6)}`)
  if (variant.speed !== 1) rb.push(`tempo=${variant.speed.toFixed(6)}`)
  rb.push(RUBBERBAND_OPTS)
  const outPath = tempPath('wav')
  await runFfmpegToFile(['-y', '-i', shotPath, '-af', `rubberband=${rb.join(':')}`, '-c:a', 'pcm_f32le', outPath])
  return outPath
}

// Renders one sound's [loopStart, loopEnd) as a single short FLAC shot clip.
// A loop sound whose already-baked cached clip still matches (cachedClipPath,
// resolved by the IPC handler via library.getLoopClipPathForId) skips the
// bake entirely and reuses that file - returned with owned:false so cleanup
// leaves it alone.
async function bakeShotClip(sound, { forLoop }) {
  if (forLoop && sound.cachedClipPath && fs.existsSync(sound.cachedClipPath)) {
    return { path: sound.cachedClipPath, owned: false }
  }
  // renderClipToPath always writes uncompressed pcm_s16le WAV regardless of
  // the path's extension, so name it .wav honestly rather than .flac. (Only
  // the sliced-batch tracks below, written via INTERMEDIATE_CODEC, are
  // actually FLAC - that's where the temp-I/O saving is.)
  const shotPath = tempPath('wav')
  const result = await renderClipToPath({
    inputPath: sound.inputPath,
    loopStart: sound.loopStart,
    loopEnd: sound.loopEnd,
    filters: sound.filters,
    // A scatter/scheduled shot is never looped back-to-back, so it's never
    // crossfaded/rotated against itself, and its per-event speed/pitch is
    // applied later, per placement - matching effectiveCrossfadeSeconds'
    // reasoning across the rest of the app.
    crossfadeSeconds: forLoop ? sound.crossfadeSeconds : 0,
    speedPitch: forLoop ? sound.speedPitch : null,
    outputPath: shotPath
  })
  if (!result.ok) {
    await cleanupFiles([shotPath])
    throw new Error(result.error ?? 'shot render failed')
  }
  return { path: shotPath, owned: true }
}

// Per-play pan (v0.1.218). A batch with any panned event makes every branch
// stereo itself (the usual convert-after-amix shortcut can't pan). For a
// mono shot, each branch's rows are summed (L = R = M) and scaled by -3 dB so
// an unpanned branch comes out exactly as loud as the batch's normal
// mono->stereo conversion does.
const PAN_EPSILON = 1e-4
function eventPanFilter(pan, channels) {
  const [[ll, lr], [rl, rr]] = stereoPanMatrix(pan ?? 0)
  const f = (n) => n.toFixed(8)
  if (channels === 1) {
    return `pan=stereo|c0=${f((ll + lr) * Math.SQRT1_2)}*c0|c1=${f((rl + rr) * Math.SQRT1_2)}*c0`
  }
  return `pan=stereo|c0=${f(ll)}*c0+${f(lr)}*c1|c1=${f(rl)}*c0+${f(rr)}*c1`
}

function batchHasPan(events) {
  return events.some((evt) => Math.abs(evt.panPosition ?? 0) > PAN_EPSILON)
}

// Per-play pitch/speed is already in the branch's input (renderShotVariant).
function eventBranchChain(evt, volume, batchStart, panChannels = null) {
  const gain = (evt.volumeScale ?? 1) * volume
  const parts = []
  parts.push(`volume=${gain.toFixed(6)}`)
  if (evt.fadeInMs > 0) parts.push(`afade=t=in:d=${(evt.fadeInMs / 1000).toFixed(3)}`)
  if (evt.fadeOutMs > 0 && Number.isFinite(evt.shotDurationSeconds)) {
    const start = Math.max(0, evt.shotDurationSeconds - evt.fadeOutMs / 1000)
    parts.push(`afade=t=out:st=${start.toFixed(3)}:d=${(evt.fadeOutMs / 1000).toFixed(3)}`)
  }
  if (panChannels != null) parts.push(eventPanFilter(evt.panPosition, panChannels))
  const delayMs = Math.max(0, Math.round((evt.offsetSeconds - batchStart) * 1000))
  parts.push(`adelay=delays=${delayMs}:all=1`)
  return parts.join(',')
}

// One sliced batch -> its own short FLAC track, plus the absolute offset it
// needs to sit at in the final mix. asplit+per-branch+amix(normalize=0) is
// written to a script file and passed via -filter_complex_script so a dense
// batch can't hit a command-line length limit.
async function renderSlicedBatch({ shotPath, variantPaths, batch, volume, channels = 2, reporter }) {
  const trackPath = tempPath(INTERMEDIATE_EXT)
  const scriptPath = tempPath('txt')
  const { events, start, span } = batch
  try {
    // One input per shot version the batch uses (plain shot = key null, or a
    // pitch/speed version), split to every play that uses it.
    const inputPaths = []
    const inputOf = new Map()
    const usesByInput = []
    events.forEach((evt, i) => {
      const key = eventVariant(evt)?.key ?? null
      if (!inputOf.has(key)) {
        inputOf.set(key, inputPaths.length)
        inputPaths.push(key === null ? shotPath : variantPaths.get(key))
        usesByInput.push([])
      }
      usesByInput[inputOf.get(key)].push(i)
    })
    // Optimization (2026-09-16): the stereo conversion used to sit here,
    // *before* the split - so a mono source file (very common for one-shot
    // SFX, and shot clips preserve their source's channel count since
    // renderClipToPath passes no -ac) was upconverted to stereo and then run
    // through every branch's rubberband/volume/fade at 2x the samples for no
    // benefit. Converting after the amix instead makes the whole per-event
    // stage run at the source's own channel count; measured ~1.5x faster on a
    // 20-event mono batch (2991ms -> 2000ms), and an exact no-op for an
    // already-stereo source. Safe for amix, whose inputs all come from this
    // one asplit and so always share a layout.
    const panChannels = batchHasPan(events) ? channels : null
    const head = panChannels != null && panChannels !== 1 ? 'aformat=channel_layouts=stereo,' : ''
    const parts = []
    usesByInput.forEach((uses, input) => {
      const labels = uses.map((i) => `[s${i}]`).join('')
      parts.push(uses.length === 1 ? `[${input}:a]${head}anull${labels};` : `[${input}:a]${head}asplit=${uses.length}${labels};`)
    })
    const n = events.length
    const mixLabels = []
    events.forEach((evt, i) => {
      parts.push(`[s${i}]${eventBranchChain(evt, volume, start, panChannels == null ? null : panChannels === 1 ? 1 : 2)}[d${i}];`)
      mixLabels.push(`[d${i}]`)
    })
    parts.push(
      `${mixLabels.join('')}amix=inputs=${n}:duration=longest:dropout_transition=0:normalize=0,` +
        `aformat=channel_layouts=stereo,apad=whole_dur=${span.toFixed(6)}[out]`
    )
    fs.writeFileSync(scriptPath, parts.join(''))

    await runFfmpegToFile(
      [
        '-y', ...inputPaths.flatMap((p) => ['-i', p]),
        '-filter_complex_script', scriptPath,
        '-map', '[out]',
        '-t', span.toFixed(6),
        ...INTERMEDIATE_CODEC, trackPath
      ],
      { onProgress: (sec) => reporter?.tick(sec, span) }
    )
    reporter?.completePhase(span)
    return { path: trackPath, offset: start, duration: span }
  } finally {
    await cleanupFiles([scriptPath])
  }
}

// adelay every track relative to the chunk's own earliest offset, then amix
// (honest sum, normalize=0 - matching the rest of the pipeline). One ffmpeg
// pass, graph via -filter_complex_script so the graph itself never touches
// the command line. Returns one track, positioned at the chunk's own
// earliest offset - NOT always 0 (see the BUG FIX below).
// BUG FIX (inbox 2026-09-14: a "fail log" pasted after an export sat on
// "Merging 243 track groups…" for 37 real minutes with the progress bar
// frozen solid): this amix pass runs real, potentially very long ffmpeg work
// - exactly the class of bug already fixed twice elsewhere in this file for
// the video re-encode and Sound Group passes (see their own "Percentage is
// stuck" comments) - but never had onProgress wired at all, so the reporter
// heard nothing until the whole pass was done. durationSeconds is a rough
// upper bound (every track combined here is bounded by the export length,
// same spirit as groupWorkSeconds' own estimate below), just enough to keep
// the bar visibly moving instead of stalling.
// BUG FIX (2026-09-16, real cost this time, not just the progress bar - see
// MERGE_CHUNK_SIZE's own comment for the full story): this used to delay
// every track by its raw absolute .offset and always return offset: 0 -
// meaning the combined output file literally started at t=0 regardless of
// how late the chunk's own earliest real content actually began, forcing
// ffmpeg to render (and this function's caller to then treat as "the whole
// export span") however much leading silence that implies. Delaying instead
// by each track's offset *relative to the chunk's own minimum* and
// returning that minimum as the result's real offset keeps the combined
// output bounded to just the chunk's own active time window - the same
// "positioned, not padded from 0" shape renderSlicedBatch's own tracks
// already have. Every consumer of a track's .offset (the final mixdown,
// combineTracks itself on a later round, renderGroupBuses) already adelays
// by whatever .offset says, so a real non-zero value here was already
// handled correctly - it just never used to reflect reality.
// `postChain` (filter fragments) runs on the sum in this same pass; with it
// the output always starts at 0 and is capped at durationSeconds - the shape
// of a Sound Group bus, so a group without reverb needs no separate
// full-length filter pass (see renderGroupBuses).
async function combineTracks(tracks, { durationSeconds, reporter, postChain = null } = {}) {
  const outPath = tempPath(INTERMEDIATE_EXT)
  const scriptPath = tempPath('txt')
  const minOffset = postChain ? 0 : Math.min(...tracks.map((t) => t.offset))
  // Tracks placed in lanes (see trackLanes.js) - amix sums only the lanes.
  const { graph, labels: mixLabels } = buildLaneGraph(tracks, tracks.map((_, i) => i), { baseOffset: minOffset })
  const allDated = tracks.every((t) => t.duration > 0)
  const duration = allDated ? Math.max(...tracks.map((t) => t.offset + t.duration)) - minOffset : undefined
  const post = postChain?.length ? `,${postChain.join(',')}` : ''
  graph.push(
    `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=0:normalize=0${post}[out]`
  )
  fs.writeFileSync(scriptPath, graph.join(';'))
  try {
    await runFfmpegToFile(
      [
        '-y',
        ...tracks.flatMap((t) => ['-i', t.path]),
        '-filter_complex_script', scriptPath,
        '-map', '[out]',
        ...(postChain ? ['-t', durationSeconds.toFixed(6)] : []),
        ...INTERMEDIATE_CODEC, outPath
      ],
      durationSeconds ? { onProgress: (sec) => reporter?.tick(sec, durationSeconds) } : undefined
    )
    if (postChain) return { path: outPath, offset: 0 }
    return { path: outPath, offset: minOffset, duration }
  } finally {
    await cleanupFiles([scriptPath])
  }
}

// Reduce `tracks` to at most `target` entries by combining them in
// fixed-size chunks, repeatedly, until few enough remain to hand the final
// mixdown without overflowing the command line. Every intermediate created
// is pushed onto `ownPaths` for end-of-export cleanup.
//
// The chunk combines within one round are fully independent (each reads a
// disjoint slice, writes its own temp file), so they run `concurrency` at a
// time via mapPool - on a long dense export this "Merging N track groups"
// phase was measured as the single biggest chunk of wall-clock time
// (v0.1.136), and it was the one place still walking its passes one by one
// while every other phase already parallelized under Faster export /
// Parallel mixdown. concurrency 1 keeps the old exact sequential behavior.
//
// BUG FIX (2026-09-16): chunks now come from a copy of `tracks` sorted by
// .offset, split into MERGE_CHUNK_SIZE-sized groups rather than
// MAX_INPUTS_PER_PASS-sized ones - see MERGE_CHUNK_SIZE's own comment for
// why raw array-position chunking made every combine pass cost nearly a
// full export's worth of ffmpeg work regardless of how few tracks it held.
// Sorting is cheap even at a few thousand tracks and the array itself is
// never mutated (tracks may still be read elsewhere by the caller).
async function reduceTrackCount(tracks, target, ownPaths, reporter, concurrency = 1, durationSeconds = null) {
  let current = tracks
  while (current.length > target) {
    reporter?.step(`Merging ${current.length} track groups…`)
    const sorted = [...current].sort((a, b) => a.offset - b.offset)
    const chunkSize = Math.min(MERGE_CHUNK_SIZE, MAX_INPUTS_PER_PASS)
    const chunks = []
    for (let i = 0; i < sorted.length; i += chunkSize) {
      chunks.push(sorted.slice(i, i + chunkSize))
    }
    const nextRound = new Array(chunks.length)
    await mapPool(chunks, concurrency, async (chunk, idx) => {
      if (chunk.length === 1) {
        nextRound[idx] = chunk[0]
        return
      }
      const combined = await combineTracks(chunk, { durationSeconds, reporter })
      ownPaths.push(combined.path)
      nextRound[idx] = combined
    })
    current = nextRound
  }
  return current
}

// PARALLEL MIXDOWN (opt-in, `parallelMixdown` - Export Part B). The
// 2026-09-02 research pass found the final mixdown is the one remaining
// serial bottleneck: ffmpeg's audio filtergraph runs on one thread, so N
// loop-mode sounds each tiled for the *whole* export duration inside one
// shared renderFinalMixdown pass costs N x duration of serial processing,
// even though those N tilings are fully independent of each other.
// The shape first floated to the owner was literal time-chunking (split the
// timeline into pieces, render each in parallel, concat) - but that only
// pays off for a *stateless* per-sample operation; a loop shot's `-stream_
// loop -1` input can't be seeked into an arbitrary chunk without ffmpeg
// re-decoding everything before it, so time-chunking wouldn't actually
// speed up the layer the research identified as the real cost, and it adds
// a genuine seam-artifact risk at every chunk boundary.
// This instead parallelizes by SOUND: each loop sound's full-duration tile
// becomes its OWN ffmpeg process (tileLoopShotFull), several running at once
// via mapPool - directly parallelizing the N-independent-tilings bottleneck
// with zero seam risk (every sound's own track is still one continuous
// render, no time-domain split anywhere). renderFinalMixFromTracks is then
// a cheap tail: adelay+amix the pre-tiled tracks (loop + batch, same shape),
// apply whole-mix post-processing/fades last, encode - no per-sound tiling
// left to do in that final pass regardless of export length.
// Real cost of this trade: one full-duration intermediate file per loop
// sound gets written to temp disk (previously loop shots were tiled inline,
// never materialized past their short shot length) - more temp I/O/space on
// a long export with several loop layers, cleaned up like every other
// intermediate here.
async function tileLoopShotFull({ shot, durationSeconds, reporter }) {
  const outPath = tempPath(INTERMEDIATE_EXT)
  await runFfmpegToFile(
    [
      '-y', '-stream_loop', '-1', '-i', shot.path,
      '-af', `volume=${shot.volume.toFixed(6)}`,
      '-t', durationSeconds.toFixed(6),
      ...INTERMEDIATE_CODEC, outPath
    ],
    { onProgress: (sec) => reporter?.tick(sec, durationSeconds) }
  )
  reporter?.completePhase(durationSeconds)
  return { path: outPath, offset: 0 }
}

// Fluctuation baking (v0.1.171): multiplies one already-materialized,
// full-duration, offset-0 track by a rendered volume-drift control signal
// (see gainEnvelope.js) via ffmpeg's `amultiply`, producing a new offset-0
// track that drops into the mix like any other. Used for a fluctuating loop
// sound's own tiled track, a Sound Group's submix bus, and (folded into
// finalizeWholeMix, not here) the whole final mix. The envelope is
// generated at 1000 Hz and `aresample`d up to the mix rate here; both
// streams are forced to stereo fltp so amultiply never hits a format/
// channel/rate mismatch. Since fluctuation is attenuation-only (values
// 0..1), applying it after a track's own limiter - which is where a group
// bus / whole mix ends up - can't introduce clipping, so the exact node
// position (live: before the limiter) doesn't matter for the bake.
// v0.1.217: also applies a Sound Group's pan drift (panDrift.js) in the same
// pass, after the volume drift - the live SoundGroupChain's order.
// Group pan (owner, 2026-11-11): the whole bus placed left/right, after its
// filters and reverb and before its pan drift - the live SoundGroupChain
// order (staticPanStage, then panStage). Bus intermediates are stereo. A
// centered group skips the pass, so its render is unchanged.
async function applyStaticPanToTrack(track, pan, durationSeconds, reporter) {
  const filter = buildPanFilter(pan, 2)
  if (!filter) return track
  const outPath = tempPath(INTERMEDIATE_EXT)
  await runFfmpegToFile(
    ['-y', '-i', track.path, '-af', filter, '-t', durationSeconds.toFixed(6), ...INTERMEDIATE_CODEC, outPath],
    { onProgress: (sec) => reporter?.tick(sec, durationSeconds) }
  )
  return { path: outPath, offset: 0 }
}

async function applyBusDriftToTrack(track, fluctuation, durationSeconds, reporter) {
  const envPath = renderGainEnvelopeWav(fluctuation, durationSeconds)
  const panPath = renderPanEnvelopeWav(fluctuation, durationSeconds)
  if (!envPath && !panPath) return track
  const outPath = tempPath(INTERMEDIATE_EXT)
  try {
    await runFfmpegToFile(
      [
        '-y', '-i', track.path,
        ...driftOutputArgs('', envPath, panPath),
        '-t', durationSeconds.toFixed(6),
        ...INTERMEDIATE_CODEC, outPath
      ],
      { onProgress: (sec) => reporter?.tick(sec, durationSeconds) }
    )
    reporter?.completePhase(durationSeconds)
    return { path: outPath, offset: 0 }
  } finally {
    await cleanupFiles([envPath, panPath].filter(Boolean))
  }
}

// The input/-filter_complex/-map args that take input 0 through `preChain`
// (an -af style fragment, may be empty), then the volume envelope
// (amultiply) and then pan drift (panDriftGraph), each only when its control
// file exists - the same order as the live chain (fluctuationGain, then the
// drift PanStage). Input 0 must be 44100 Hz. With neither file it's a plain
// -af chain (or nothing).
function driftOutputArgs(preChain, envPath, panPath) {
  if (!envPath && !panPath) return preChain ? ['-af', preChain] : []
  const inputs = []
  const graph = [`[0:a]${preChain ? `${preChain},` : ''}aformat=channel_layouts=stereo:sample_fmts=fltp[dsig0]`]
  let cur = 'dsig0'
  let idx = 1
  if (envPath) {
    inputs.push('-i', envPath)
    graph.push(`[${idx}:a]aresample=44100,aformat=channel_layouts=stereo:sample_fmts=fltp[denv]`, `[${cur}][denv]amultiply[dsig1]`)
    cur = 'dsig1'
    idx++
  }
  if (panPath) {
    inputs.push('-i', panPath)
    graph.push(panDriftGraph(`${idx}:a`, cur, 'out'))
  } else {
    graph.push(`[${cur}]anull[out]`)
  }
  return [...inputs, '-filter_complex', graph.join(';'), '-map', '[out]']
}

// (Pitch Fluctuation baking, v0.1.179, used to live here as
// applyPitchEnvelopeToTrack alongside an applyLoopFluctuation that chained it
// with applyEnvelopeToTrack (now applyBusDriftToTrack). Both were folded
// into tileAndDriftLoopShot below in 2026-09-16's optimization pass, which
// does the tile and every drift axis in one ffmpeg invocation instead of
// three sequential full-duration ones.
// applyBusDriftToTrack above is still live - a Sound Group's own bus drift
// genuinely is a separate pass over an already-combined submix.)

// True when a loop sound needs pulling off renderFinalMixdown's cheap
// -stream_loop path onto a materialized full-duration track (either drift axis).
function hasBusFluctuation(fluctuation) {
  return hasVolumeFluctuation(fluctuation) || hasPanFluctuation(fluctuation)
}

// A looping member's effective drift under its Sound Group's rules (shared
// pan override, v0.1.217; "each sound on its own", v0.1.218) - the same
// src/shared/groupDrift.js rules the live Mixer uses.
function memberFluctuation(sound, groups) {
  const group = sound.groupId ? groups.find((g) => g.id === sound.groupId) : null
  return effectiveMemberFluctuation(sound.fluctuation ?? null, group?.filters?.fluctuation ?? null)
}

function hasLoopFluctuation(fluctuation) {
  return hasVolumeFluctuation(fluctuation) || hasPitchFluctuation(fluctuation) || hasPanFluctuation(fluctuation)
}

// Optimization (2026-09-16). Baking a drifting loop sound used to cost THREE
// sequential full-duration ffmpeg passes, each reading back the previous
// one's multi-GB intermediate: tileLoopShotFull (tile the short shot out to
// the export length) -> applyPitchEnvelopeToTrack (asendcmd+rubberband) ->
// applyEnvelopeToTrack (amultiply the volume envelope). On a real owner
// export this phase was 57% of the entire run (two sounds, 4m17s + 3m46s).
// All three are one linear chain over the same stream, so they fuse into a
// single invocation: -stream_loop feeds volume -> [pitch asendcmd/rubberband]
// -> [amultiply envelope] in one graph. Verified against the real bundled
// ffmpeg to be output-identical to the three-pass version (same length, same
// level at the same moment, pitch genuinely stepping, volume genuinely
// drifting) at 1.12x the speed - modest, because rubberband dominates the
// cost rather than the I/O, but it also stops writing two full-duration
// intermediates per drifting sound, which on a multi-hour export is real
// temp-disk and write-bandwidth savings. The bigger win is that callers can
// now run this per-sound work through mapPool instead of a sequential for.
// Signal order matches the live chain (detune ahead of fluctuationGain).
// Returns { track, newPaths }.
//
// Pitch drift is baked tape-style (varispeed) whenever the loop clip is short
// enough to hold in memory - see varispeedCore.js for why that's both what
// the live Mixer actually does and ~22x cheaper than the rubberband pass
// (measured on a 1-hour bake: 180.1s -> 8.2s, identical length). A clip
// longer than MAX_BUFFER_CLIP_SECONDS - which live playback can't hold in a
// buffer either - falls back to the fused rubberband pass below.
async function tileAndDriftLoopShot({ shot, durationSeconds, reporter }) {
  const fluctuation = shot.fluctuation
  const wantsPitch = hasPitchFluctuation(fluctuation)
  const envPath = hasVolumeFluctuation(fluctuation) ? renderGainEnvelopeWav(fluctuation, durationSeconds) : null
  // Pan drift (v0.1.217) rides the same pass, after the volume envelope.
  const panPath = hasPanFluctuation(fluctuation) ? renderPanEnvelopeWav(fluctuation, durationSeconds) : null
  const toCleanup = [envPath, panPath].filter(Boolean)
  const outPath = tempPath(INTERMEDIATE_EXT)
  // This one pass stands in for what the reporter budgeted as a tile plus
  // one pass per active axis (see fluctuationWorkSeconds / the tile counted
  // in groupedLoopSoundCount) - bank all of it so the bar still reaches 100%.
  const replacedPasses = 1 + (wantsPitch ? 1 : 0) + (envPath ? 1 : 0) + (panPath ? 1 : 0)
  try {
    if (wantsPitch) {
      const samples = await decodeClipToFloat32(shot.path, MAX_BUFFER_CLIP_SECONDS)
      if (samples) {
        await renderVarispeedDrift({ shot, samples, durationSeconds, envPath, panPath, outPath, reporter })
        reporter?.completePhase(durationSeconds * replacedPasses)
        return { track: { path: outPath, offset: 0 }, newPaths: [outPath] }
      }
    }

    const cmdPath = wantsPitch ? renderPitchCommandFile(fluctuation, durationSeconds) : null
    if (cmdPath) toCleanup.push(cmdPath)
    // No drift (or a config that generated nothing): plain tile, and
    // tileLoopShotFull does its own completePhase for the one pass it is.
    if (!cmdPath && !envPath && !panPath) {
      const tile = await tileLoopShotFull({ shot, durationSeconds, reporter })
      return { track: tile, newPaths: [tile.path] }
    }

    const sig = [`volume=${shot.volume.toFixed(6)}`]
    if (cmdPath) sig.push(pitchCommandFilter(cmdPath))
    const args = ['-y', '-stream_loop', '-1', '-i', shot.path, ...driftOutputArgs(sig.join(','), envPath, panPath)]
    args.push('-t', durationSeconds.toFixed(6), ...INTERMEDIATE_CODEC, outPath)
    await runFfmpegToFile(args, { onProgress: (sec) => reporter?.tick(sec, durationSeconds) })
    reporter?.completePhase(durationSeconds * replacedPasses)
    return { track: { path: outPath, offset: 0 }, newPaths: [outPath] }
  } catch (err) {
    // A failed render leaves a partial file nothing else would clean up.
    await cleanupFiles([outPath])
    throw err
  } finally {
    await cleanupFiles(toCleanup)
  }
}

const VARISPEED_SAMPLE_RATE = 44100
const CLIP_TOO_LONG = new Error('loop clip too long to hold in memory')

// Decodes a whole clip to interleaved stereo Float32 at VARISPEED_SAMPLE_RATE,
// or returns null if it's longer than maxSeconds (checked while streaming, so
// an unexpectedly huge clip is abandoned early instead of buffered).
async function decodeClipToFloat32(clipPath, maxSeconds) {
  const maxBytes = Math.ceil(maxSeconds * VARISPEED_SAMPLE_RATE) * 2 * 4
  const chunks = []
  let total = 0
  try {
    await runFfmpegPipe(
      ['-i', clipPath, '-vn', '-ac', '2', '-ar', String(VARISPEED_SAMPLE_RATE), '-f', 'f32le', 'pipe:1'],
      (chunk) => {
        total += chunk.length
        if (total > maxBytes) throw CLIP_TOO_LONG
        chunks.push(chunk)
      }
    )
  } catch (err) {
    if (err === CLIP_TOO_LONG) return null
    throw err
  }
  const samples = new Float32Array(Math.floor(total / 4))
  const bytes = new Uint8Array(samples.buffer)
  let offset = 0
  for (const chunk of chunks) {
    const n = Math.min(chunk.length, bytes.length - offset)
    bytes.set(chunk.subarray(0, n), offset)
    offset += n
  }
  return samples
}

// Generates the drifting loop in JS (varispeedCore.js) and pipes it straight
// into ffmpeg, which applies the volume envelope (if any) and encodes -
// replacing both the full-duration tile pass and the rubberband pass.
async function renderVarispeedDrift({ shot, samples, durationSeconds, envPath, panPath, outPath, reporter }) {
  const { ratios, stepSeconds } = samplePitchRatios(shot.fluctuation.pitch, durationSeconds)
  const looper = createVarispeedLooper({
    shot: samples,
    channels: 2,
    ratios,
    stepSeconds,
    sampleRate: VARISPEED_SAMPLE_RATE,
    gain: shot.volume
  })
  const args = [
    '-y', '-f', 'f32le', '-ar', String(VARISPEED_SAMPLE_RATE), '-ac', '2', '-i', 'pipe:0',
    ...driftOutputArgs('', envPath, panPath)
  ]
  args.push('-t', durationSeconds.toFixed(6), ...INTERMEDIATE_CODEC, outPath)

  const totalFrames = Math.ceil(durationSeconds * VARISPEED_SAMPLE_RATE)
  await runFfmpegWithStdin(
    args,
    async (write) => {
      for (let done = 0; done < totalFrames; ) {
        const count = Math.min(VARISPEED_SAMPLE_RATE, totalFrames - done)
        const block = looper.next(count)
        await write(Buffer.from(block.buffer, block.byteOffset, block.byteLength))
        done += count
        // Generation is synchronous JS on the main process - yield between
        // one-second blocks so IPC (progress updates, the rest of the app)
        // stays responsive, and so several drifting sounds interleave.
        await new Promise((resolve) => setImmediate(resolve))
      }
    },
    { onProgress: (sec) => reporter?.tick(sec, durationSeconds) }
  )
}

// Sound Groups (see AudioEngine.js's SoundGroupChain, and the Remix tab's
// Group mode / the Mixer's right-click "Add to group…") - BUG FIX (reported
// directly, "fix ASAP"): a group's own highpass/lowpass/EQ/gain sounds
// exactly right live but had zero effect on an export, since exportMix.js
// never knew groups existed at all (only a preset's own whole-mix filters,
// see buildWholeMixPostChain below, which predates Sound Groups). Mirrors
// SoundGroupChain's own node order (highpass -> lowpass -> eq bands ->
// gain -> limiter) and, like the live chain, always ends in the same
// brick-wall limiter regardless of whether the group boosts anything -
// several loud member sounds honestly summed together can genuinely clip
// with nothing else capping them.
// skipLimiter is used when a reverb pass will run right after this chain -
// applyReverbPass already bakes its own brick-wall limiter into its output,
// so the pre-reverb chain would otherwise be limited twice (harmless
// numerically, since limiting an already-limited signal at the same ceiling
// is a near no-op, but pointless work and a confusing thing to read).
function buildGroupFilterChain(filters, { skipLimiter = false } = {}) {
  const chain = []
  const f = filters ?? {}
  if ((f.highpassHz ?? 0) > 0) chain.push(`highpass=f=${f.highpassHz}`)
  if ((f.lowpassHz ?? 20000) > 0 && (f.lowpassHz ?? 20000) < 20000) chain.push(`lowpass=f=${f.lowpassHz}`)
  for (const band of f.eq ?? []) {
    const bandFilter = buildEqBandFilter(band)
    if (bandFilter) {
      for (let stage = 0; stage < eqBandStageCount(band); stage++) chain.push(bandFilter)
    }
  }
  if (Number(f.gainDb)) chain.push(`volume=${Number(f.gainDb)}dB`)
  // Echo (2026-09-06, the owner's own "Echo delay is NOT single-sound-
  // specific" direction) - same guard as loopClip.js's own per-sound
  // buildFilterChain, ordered last (post-EQ/gain) to match SoundGroupChain's
  // live parallel echo tap, which reads off the already-EQ'd/gained signal.
  if (f.echoDelayMs > 0 && f.echoDecay > 0) chain.push(buildEchoFilter(f.echoDelayMs, f.echoDecay))
  if (!skipLimiter) chain.push('alimiter=limit=0.95:level=disabled')
  return chain
}

// Applies one group's filter chain to its already-combined (single,
// offset-0, full-duration) submix track, producing a new track that's ready
// to drop straight into the outer final mix like any other pre-rendered
// track. Reverb (2026-09-06, same "not single-sound-specific" direction as
// Echo) needs its own isolated pass - afir needs a second ffmpeg *input*
// (the impulse response), which can't join this plain comma -af chain, so
// it can't just be one more fragment in buildGroupFilterChain the way HP/LP/
// EQ/Gain/Echo can. Mirrors loopClip.js's own per-sound doRender/
// applyReverbPass split: render everything up to (not including) the
// limiter to a WAV intermediate, then run the real reverb pass on it (which
// bakes its own limiter into its output) - skipped entirely, byte-path
// unchanged, whenever the group has no reverb set.
async function applyGroupFilters(track, filters, durationSeconds, reporter) {
  // Occlusion (v0.1.182) folded into the effective lowpass/reverb values
  // here, mirroring SoundGroupChain.js's live chain exactly (same shared
  // helper) - see src/shared/constants.js's applyOcclusionToFilters.
  const f = applyOcclusionToFilters(filters)
  const hasReverb = (f.reverbSizeMs ?? 0) > 0 && (f.reverbMix ?? 0) > 0
  // BUG FIX (v0.1.213): since v0.1.210, combineTracks returns a track
  // positioned at its chunk's earliest real offset rather than always 0, but
  // this function kept treating its input as starting at 0 and returning
  // offset 0 - so a group made only of Random Interval / Scheduled sounds was
  // pulled earlier by its first event's time (verified: shots meant for 30s
  // and 60s landed at 0s and 30s). Every output here is already a full-length,
  // offset-0 render, so the input's offset is folded in as leading silence in
  // this same pass - no extra ffmpeg work.
  const leadIn = track.offset > 0 ? [`adelay=delays=${Math.round(track.offset * 1000)}:all=1`] : []
  if (!hasReverb) {
    const outPath = tempPath(INTERMEDIATE_EXT)
    await runFfmpegToFile(
      [
        '-y', '-i', track.path,
        '-af', [...leadIn, ...buildGroupFilterChain(f)].join(','),
        '-t', durationSeconds.toFixed(6),
        ...INTERMEDIATE_CODEC, outPath
      ],
      { onProgress: (sec) => reporter?.tick(sec, durationSeconds) }
    )
    reporter?.completePhase(durationSeconds)
    return { path: outPath, offset: 0 }
  }

  const preReverbPath = tempPath('wav')
  const outPath = tempPath('wav')
  // A group with only Reverb set (no HP/LP/EQ/Gain/Echo) has a genuinely
  // empty pre-reverb chain (skipLimiter drops the one fragment that would
  // otherwise always be there) - '-af' with an empty filter string is an
  // invalid ffmpeg argument ("No filters specified in the graph
  // description"), so it's omitted entirely rather than passed empty.
  const preReverbChain = [...leadIn, ...buildGroupFilterChain(f, { skipLimiter: true })]
  try {
    await runFfmpegToFile([
      '-y', '-i', track.path,
      ...(preReverbChain.length ? ['-af', preReverbChain.join(',')] : []),
      '-t', durationSeconds.toFixed(6),
      ...RF64_AUTO, '-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2', preReverbPath
    ])
    await applyReverbPass(preReverbPath, outPath, f.reverbSizeMs, f.reverbMix)
    reporter?.completePhase(durationSeconds)
    return { path: outPath, offset: 0 }
  } finally {
    await cleanupFiles([preReverbPath])
  }
}

// Partitions every loop shot / batch track by which Sound Group (if any) its
// own sound belongs to, renders one fully-mixed-and-filtered submix per
// group actually in use, and hands back the remaining ungrouped tracks
// alongside those group buses - which the caller then treats exactly like
// any other pre-rendered track (offset 0, no further per-group processing
// needed). A grouped loop-mode sound is tiled to its full duration first
// (tileLoopShotFull, independent of the parallelMixdown toggle - a group
// submix needs real audio to combine, not a `-stream_loop` shorthand only
// the single-sound final mixdown can use). Zero groups in use (the common
// case - most exports have none) is a fast no-op: no ffmpeg call at all,
// and the returned arrays are byte-identical to the input, matching this
// pipeline's own "a plain export is untouched" guarantee.
async function renderGroupBuses({ loopShots, batchTracks, groups, durationSeconds, reporter, concurrency, ownPaths }) {
  const groupsById = new Map((groups ?? []).map((g) => [g.id, g]))
  const loopShotsByGroup = new Map()
  const ungroupedLoopShots = []
  for (const shot of loopShots) {
    if (shot.groupId && groupsById.has(shot.groupId)) {
      if (!loopShotsByGroup.has(shot.groupId)) loopShotsByGroup.set(shot.groupId, [])
      loopShotsByGroup.get(shot.groupId).push(shot)
    } else {
      ungroupedLoopShots.push(shot)
    }
  }
  const batchTracksByGroup = new Map()
  const ungroupedBatchTracks = []
  for (const track of batchTracks) {
    if (track.groupId && groupsById.has(track.groupId)) {
      if (!batchTracksByGroup.has(track.groupId)) batchTracksByGroup.set(track.groupId, [])
      batchTracksByGroup.get(track.groupId).push(track)
    } else {
      ungroupedBatchTracks.push(track)
    }
  }

  const groupIds = [...new Set([...loopShotsByGroup.keys(), ...batchTracksByGroup.keys()])]
  const groupBusTracks = []
  if (groupIds.length > 0) {
    reporter?.step(`Applying Sound Group processing (${groupIds.length} group${groupIds.length === 1 ? '' : 's'})…`)
    // Groups already run concurrently here, so the per-member tiling inside
    // each one gets a *share* of the budget rather than the full amount -
    // otherwise nesting two mapPools would allow concurrency^2 ffmpeg
    // processes at once (121 on an 11-wide machine), exactly the unbounded
    // fan-out FASTER_EXPORT_CONCURRENCY_CAP existed to prevent.
    const perGroupConcurrency = Math.max(1, Math.ceil(concurrency / Math.max(1, groupIds.length)))
    await mapPool(groupIds, concurrency, async (groupId) => {
      const memberLoopShots = loopShotsByGroup.get(groupId) ?? []
      const memberBatchTracks = batchTracksByGroup.get(groupId) ?? []

      // Optimization (2026-09-16): was a sequential `for`, so a group's member
      // loop sounds tiled strictly one after another. Each is independent, and
      // tileAndDriftLoopShot now also fuses what used to be up to three
      // full-duration passes per sound into one. Per-sound Fluctuation on a
      // grouped loop sound is applied to its tiled track *before* it's
      // combined into the group submix, matching the live signal order (a
      // sound's own detune / fluctuationGain sit ahead of its Sound Group
      // routing) - tileAndDriftLoopShot preserves that order internally.
      // Written by index so the submix's input order stays deterministic.
      const tiledLoops = new Array(memberLoopShots.length)
      await mapPool(memberLoopShots, perGroupConcurrency, async (shot, i) => {
        const { track, newPaths } = await tileAndDriftLoopShot({ shot, durationSeconds, reporter })
        ownPaths.push(...newPaths)
        tiledLoops[i] = track
      })

      const memberTracks = [...tiledLoops, ...memberBatchTracks]
      const bounded =
        memberTracks.length > MAX_INPUTS_PER_PASS
          ? await reduceTrackCount(memberTracks, MAX_INPUTS_PER_PASS, ownPaths, reporter, concurrency, durationSeconds)
          : memberTracks
      // combineTracks mixes the members into one track positioned at their
      // earliest offset (not necessarily 0, since v0.1.210); applyGroupFilters
      // below then folds that offset back in as leading silence so the group
      // bus comes out offset 0 like every other bus. A lone member needs no
      // combine at all - applyGroupFilters honors its offset directly.
      const groupFilters = groupsById.get(groupId)?.filters
      const effective = applyOcclusionToFilters(groupFilters)
      const hasReverb = (effective.reverbSizeMs ?? 0) > 0 && (effective.reverbMix ?? 0) > 0
      let bus
      if (bounded.length > 1 && !hasReverb) {
        // No reverb: the group's filter chain runs inside the combine pass
        // itself, saving one full-length read + write (measured on a 9 h
        // neutral group: combine 64 s + filter pass 81 s as two passes).
        bus = await combineTracks(bounded, { durationSeconds, reporter, postChain: buildGroupFilterChain(effective) })
        ownPaths.push(bus.path)
        // Both reserved chunks of the progress budget (combine + filter).
        reporter?.completePhase(durationSeconds)
        reporter?.completePhase(durationSeconds)
      } else {
        const combined =
          bounded.length === 1 ? bounded[0] : await combineTracks(bounded, { durationSeconds, reporter })
        if (combined !== bounded[0]) ownPaths.push(combined.path)
        // groupWorkSeconds (exportMix's own progress budget) already reserves
        // one durationSeconds' worth of work per group for exactly this combine
        // step - mark it spent here (flat, same as the budget itself is flat)
        // so the bar actually reflects that reserved chunk instead of leaving
        // it permanently un-banked while combineTracks's own ticks (above) do
        // the moment-to-moment moving.
        reporter?.completePhase(durationSeconds)
        bus = await applyGroupFilters(combined, groupFilters, durationSeconds, reporter)
        ownPaths.push(bus.path)
      }
      // The group's own volume and pan Fluctuation (Remix Group mode) - the
      // whole bus drifting, applied after its filter/limiter chain in one
      // pass (volume is attenuation only, so post-limiter is safe; live, the
      // pan stage sits just before the limiter - pan never adds more than
      // +3 dB to a channel and the limiter only catches overs).
      const groupPan = normalizePan(groupFilters?.pan ?? 0)
      if (groupPan !== 0) {
        bus = await applyStaticPanToTrack(bus, groupPan, durationSeconds, reporter)
        ownPaths.push(bus.path)
      }
      const busDrift = busFluctuation(groupFilters?.fluctuation)
      if (hasBusFluctuation(busDrift)) {
        bus = await applyBusDriftToTrack(bus, busDrift, durationSeconds, reporter)
        ownPaths.push(bus.path)
      }
      groupBusTracks.push(bus)
    })
  }

  return {
    ungroupedLoopShots,
    tracksForFinalMix: [...ungroupedBatchTracks, ...groupBusTracks]
  }
}

// Builds the whole-mix post-processing filter chain fragment, matching
// WholeMixChain.js's own live node order (highpass -> lowpass -> eq bands ->
// gain -> fade) so a preset's Preset Remix settings (2026-09-02: exportMix.js
// now inherits a preset's own wholeMix, applied last, over the whole export -
// see the plugins/export/index.js call site) sound the same baked into an
// export as they do live in the Mixer. Reuses loopClip.js's
// buildEqBandFilter/eqBandStageCount directly for the eq bands - same
// directory, no plugin-boundary duplication needed.
// NOT inherited on purpose: wholeMix.fadeInSeconds (Preset Remix's own
// "fade the live mix in when this preset loads" setting) - a different
// concept from the fadeInSeconds/fadeOutSeconds params here, which are the
// Export tab's own start/end fade for the whole rendered file. Only
// highpass/lowpass/gain/eq are shared between live and export.
// True whenever a whole-mix config's Reverb is actually active - shared by
// finalizeWholeMix (below) and plugins/export/index.js's own progress-budget
// estimate.
function wholeMixHasReverb(wholeMixFilters) {
  return (wholeMixFilters?.reverbSizeMs ?? 0) > 0 && (wholeMixFilters?.reverbMix ?? 0) > 0
}

// includeLimiter=false when Reverb is active (its own isolated pass, see
// finalizeWholeMix, already bakes a brick-wall limiter into its output).
// includeTail=false whenever a later pass runs (Reverb, or whole-mix volume
// Fluctuation) - the start/end fades have to be the very last thing done to
// the file, so they move to that final pass. Both true (the default, and
// the only path when neither Reverb nor Fluctuation is set) keeps this
// function's original single-pass behavior exactly, byte-path unchanged.
function buildWholeMixPostChain({ wholeMixFilters, durationSeconds, fadeInSeconds, fadeOutSeconds, includeLimiter = true, includeTail = true }) {
  const post = []
  if (wholeMixFilters?.highpassHz > 0) post.push(`highpass=f=${wholeMixFilters.highpassHz}`)
  if (wholeMixFilters?.lowpassHz > 0 && wholeMixFilters.lowpassHz < 20000) post.push(`lowpass=f=${wholeMixFilters.lowpassHz}`)
  for (const band of wholeMixFilters?.eq ?? []) {
    const bandFilter = buildEqBandFilter(band)
    if (bandFilter) {
      for (let stage = 0; stage < eqBandStageCount(band); stage++) post.push(bandFilter)
    }
  }
  if (Number(wholeMixFilters?.gainDb)) post.push(`volume=${Number(wholeMixFilters.gainDb)}dB`)
  // Echo (2026-09-06, the owner's own "Echo delay is NOT single-sound-
  // specific" direction) - same guard/ordering as buildGroupFilterChain's
  // identical addition just above.
  if (wholeMixFilters?.echoDelayMs > 0 && wholeMixFilters?.echoDecay > 0) {
    post.push(buildEchoFilter(wholeMixFilters.echoDelayMs, wholeMixFilters.echoDecay))
  }
  // Brick-wall safety limiter whenever whole-mix processing is doing anything -
  // its gain and EQ bands have no other ceiling (same exposure Composite's bake
  // had before v0.1.113). Matches the live WholeMixChain limiter so an export
  // sounds like the Mixer. Only reached when whole-mix settings exist; a plain
  // export leaves `post` empty and is untouched (keeps the blessed export
  // loudness, see the noctivago_feel_verdicts note).
  if (includeLimiter && post.length > 0) post.push('alimiter=limit=0.95:level=disabled')
  if (includeTail) post.push(...buildWholeMixTailChain({ durationSeconds, fadeInSeconds, fadeOutSeconds }))
  return post
}

// Fade in/out only - split out of buildWholeMixPostChain so the reverb path
// can apply these *after* its own pass instead of before it (a fade has to
// be the very last thing that happens to the file, same as it always was).
function buildWholeMixTailChain({ durationSeconds, fadeInSeconds, fadeOutSeconds }) {
  const tail = []
  if (fadeInSeconds > 0) tail.push(`afade=t=in:d=${fadeInSeconds.toFixed(3)}`)
  if (fadeOutSeconds > 0) {
    tail.push(`afade=t=out:st=${Math.max(0, durationSeconds - fadeOutSeconds).toFixed(3)}:d=${fadeOutSeconds.toFixed(3)}`)
  }
  return tail
}

// Shared tail for renderFinalMixdown/renderFinalMixFromTracks - both build
// their own `inputArgs`/`graph`/`mixLabels`/`idx` (the only real difference
// between them: loop-shot -stream_loop tiling vs. already-pre-tiled tracks),
// then hand off here for "apply whole-mix processing, encode" - previously
// duplicated in both, which would have meant writing the Reverb / Fluctuation
// isolated-pass logic below twice.
//
// Reverb (afir) and whole-mix volume Fluctuation (v0.1.171) both need a
// pass *after* the main filtergraph, so when either is active the main graph
// renders to a WAV intermediate instead of straight to the output file:
//   main graph -> [reverb pass, if any] -> [envelope multiply, if any] +
//   start/end fades + real format encode.
// The main graph keeps its own limiter unless Reverb is active (applyReverb
// Pass bakes its own); the fades always move to the final pass so they stay
// dead last. Skipped entirely, single-pass, byte-path unchanged when neither
// is set - matches the "blessed export loudness" guarantee every other
// whole-mix addition here has kept.
async function finalizeWholeMix({ buildMix, durationSeconds, wholeMixFilters, fadeInSeconds, fadeOutSeconds, outputPath, format, reporter, encodeConcurrency = 1 }) {
  const hasReverb = wholeMixHasReverb(wholeMixFilters)
  const hasFluct = hasVolumeFluctuation(wholeMixFilters?.fluctuation)
  const needsIntermediate = hasReverb || hasFluct
  const post = buildWholeMixPostChain({
    wholeMixFilters,
    durationSeconds,
    fadeInSeconds,
    fadeOutSeconds,
    includeLimiter: !hasReverb,
    includeTail: !needsIntermediate
  })
  const amixLine = (mixLabels, seconds, chain) =>
    `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=0:normalize=0,` +
    `apad=whole_dur=${seconds.toFixed(6)}${chain.length ? `,${chain.join(',')}` : ''}[out]`
  const { inputArgs, graph, mixLabels } = buildMix(null)
  graph.push(amixLine(mixLabels, durationSeconds, post))

  const scriptPath = tempPath('txt')
  fs.writeFileSync(scriptPath, graph.join(';'))
  const mainWavPath = needsIntermediate ? tempPath('wav') : null
  const targetPath = needsIntermediate ? mainWavPath : outputPath
  // RF64_AUTO: see FORMAT_CODECS.wav's own comment - this intermediate is
  // the same full-export-duration PCM WAV that can cross the classic WAV
  // format's ~4.29GiB ceiling on a long export.
  const targetCodecArgs = needsIntermediate ? [...RF64_AUTO, '-c:a', 'pcm_s16le'] : (FORMAT_CODECS[format] ?? FORMAT_CODECS.wav)
  const targetSampleRate = needsIntermediate ? 44100 : outputSampleRate(format)
  const toCleanup = [scriptPath]
  const mixArgs = ['-y', ...inputArgs, '-filter_complex_script', scriptPath, '-map', '[out]', '-t', durationSeconds.toFixed(6)]
  const onProgress = (sec) => reporter?.tick(sec, durationSeconds)
  try {
    if (!needsIntermediate && format === 'opus' && encodeConcurrency > 1 && windowsFit(durationSeconds, wholeMixFilters, fadeInSeconds, fadeOutSeconds, encodeConcurrency)) {
      // Faster export: the mix and encode cut into time windows, several at
      // once (see segmentedEncode.js). Each window gets the same whole-mix
      // chain, with the fades moved to where they fall in that window.
      const windowPost = buildWholeMixPostChain({ wholeMixFilters, durationSeconds, fadeInSeconds, fadeOutSeconds, includeTail: false })
      const mixArgsFor = (win) => {
        const startSample = (win.padStart * LANE_SAMPLE_RATE) / OPUS_RATE
        const endSample = (win.padEnd * LANE_SAMPLE_RATE) / OPUS_RATE
        const startSeconds = win.padStart / OPUS_RATE
        const seconds = (win.padEnd - win.padStart) / OPUS_RATE
        const built = buildMix({ startSample, endSample })
        const tail = buildWholeMixTailChain({ durationSeconds: durationSeconds - startSeconds, fadeInSeconds: startSeconds === 0 ? fadeInSeconds : 0, fadeOutSeconds })
        built.graph.push(amixLine(built.mixLabels, seconds, [...windowPost, ...tail]))
        const windowScript = tempPath('txt')
        toCleanup.push(windowScript)
        fs.writeFileSync(windowScript, built.graph.join(';'))
        return ['-y', ...built.inputArgs, '-filter_complex_script', windowScript, '-map', '[out]', '-t', seconds.toFixed(6)]
      }
      await mixToOpusInParallel({
        mixArgsFor,
        codecArgs: targetCodecArgs,
        durationSeconds,
        outputPath: targetPath,
        concurrency: encodeConcurrency,
        tempPath,
        onProgress
      })
    } else if (!needsIntermediate && format !== 'wav') {
      // Mix and encode in two piped processes (see runFfmpegChain): on the
      // owner's 9 h Beach export the Opus encode alone was ~5 of the final
      // step's 7.6 min, run after the mix instead of alongside it. NUT
      // carries float PCM with its own rate/layout and no size limit.
      await runFfmpegChain(
        [...mixArgs, '-c:a', 'pcm_f32le', '-ac', '2', '-f', 'nut', 'pipe:1'],
        ['-y', '-f', 'nut', '-i', 'pipe:0', ...targetCodecArgs, '-ar', String(targetSampleRate), '-ac', '2', targetPath],
        { onProgress }
      )
    } else {
      await runFfmpegToFile(
        [...mixArgs, ...targetCodecArgs, '-ar', String(targetSampleRate), '-ac', '2', targetPath],
        { onProgress }
      )
    }
    if (!needsIntermediate) {
      reporter?.completePhase(durationSeconds)
      return
    }

    let stageInPath = mainWavPath
    if (hasReverb) {
      const reverbWetPath = tempPath('wav')
      toCleanup.push(reverbWetPath)
      await applyReverbPass(stageInPath, reverbWetPath, wholeMixFilters.reverbSizeMs, wholeMixFilters.reverbMix)
      stageInPath = reverbWetPath
    }

    const tail = buildWholeMixTailChain({ durationSeconds, fadeInSeconds, fadeOutSeconds })
    const codecArgs = FORMAT_CODECS[format] ?? FORMAT_CODECS.wav
    if (hasFluct) {
      const envPath = renderGainEnvelopeWav(wholeMixFilters.fluctuation, durationSeconds)
      toCleanup.push(envPath)
      const filterComplex =
        '[1:a]aresample=44100,aformat=channel_layouts=stereo:sample_fmts=fltp[env];' +
        '[0:a]aformat=channel_layouts=stereo:sample_fmts=fltp[sig];' +
        `[sig][env]amultiply${tail.length ? `,${tail.join(',')}` : ''}[out]`
      await runFfmpegToFile([
        '-y', '-i', stageInPath, '-i', envPath,
        '-filter_complex', filterComplex,
        '-map', '[out]',
        '-t', durationSeconds.toFixed(6),
        ...codecArgs, '-ar', String(outputSampleRate(format)), '-ac', '2',
        outputPath
      ])
    } else {
      await runFfmpegToFile([
        '-y', '-i', stageInPath,
        ...(tail.length ? ['-af', tail.join(',')] : []),
        '-t', durationSeconds.toFixed(6),
        ...codecArgs, '-ar', String(outputSampleRate(format)), '-ac', '2',
        outputPath
      ])
    }
    reporter?.completePhase(durationSeconds)
  } finally {
    await cleanupFiles(mainWavPath ? [...toCleanup, mainWavPath] : toCleanup)
  }
}

// The lightweight tail once every track (pre-tiled loop tracks at offset 0 +
// sliced batch tracks at their own offsets, already reduced under
// MAX_INPUTS_PER_PASS) is ready: adelay each to its offset, amix, then
// finalizeWholeMix applies whole-mix processing + fades and encodes.
// Mirrors renderFinalMixdown's own track-gathering shape exactly, minus the
// -stream_loop tiling this version doesn't need to do inline anymore.
async function renderFinalMixFromTracks({ tracks, durationSeconds, wholeMixFilters, fadeInSeconds, fadeOutSeconds, outputPath, format, reporter, encodeConcurrency = 1 }) {
  const buildMix = (win) => buildMixInputs({ loopShots: [], tracks, win })
  await finalizeWholeMix({ buildMix, durationSeconds, wholeMixFilters, fadeInSeconds, fadeOutSeconds, outputPath, format, reporter, encodeConcurrency })
}

// The inputs and graph lines that place every loop shot (tiled from 0 with
// -stream_loop) and track (at its offset) for one amix. `win` = null places
// the whole export; { startSample, endSample } (44.1 kHz) only that window,
// re-based to start at 0: tracks outside it are left out, a track already
// playing is read from the right point (-ss, sample-exact on these files),
// and loop shots drop the part before the window.
function buildMixInputs({ loopShots, tracks, win }) {
  const inputArgs = []
  const graph = []
  const mixLabels = []
  let idx = 0
  for (const shot of loopShots) {
    inputArgs.push('-stream_loop', '-1', '-i', shot.path)
    // A loop repeats every `frames` samples, so only the phase inside one
    // loop needs skipping (shot.frames from wavFrameCount; unknown = skip all).
    const skipSamples = win ? (shot.frames ? Math.round(win.startSample) % shot.frames : win.startSample) : 0
    const skip = skipSamples > 0
      ? `aformat=sample_rates=${LANE_SAMPLE_RATE}:channel_layouts=stereo,atrim=start_sample=${skipSamples},asetpts=PTS-STARTPTS`
      : 'aformat=channel_layouts=stereo'
    graph.push(`[${idx}:a]${skip},volume=${shot.volume.toFixed(6)}[m${idx}]`)
    mixLabels.push(`[m${idx}]`)
    idx += 1
  }
  const placedTracks = win
    ? clipTracksToWindow(tracks, win.startSample, win.endSample)
    : tracks.map((track, index) => ({ index, seekSamples: 0, offset: track.offset, duration: track.duration }))
  if (placedTracks.length > 0) {
    const placed = buildLaneGraph(placedTracks, placedTracks.map((_, i) => idx + i))
    for (const p of placedTracks) {
      if (p.seekSamples > 0) inputArgs.push('-ss', (p.seekSamples / LANE_SAMPLE_RATE).toFixed(9))
      inputArgs.push('-i', tracks[p.index].path)
    }
    graph.push(...placed.graph)
    mixLabels.push(...placed.labels)
    idx += placedTracks.length
  }
  // Nothing plays (every sound was a scatter/scheduled one that never fires
  // here) - still produce a valid, correctly-long silent file.
  if (idx === 0) {
    inputArgs.push('-f', 'lavfi', '-i', `anullsrc=r=${LANE_SAMPLE_RATE}:cl=stereo`)
    graph.push('[0:a]anull[m0]')
    mixLabels.push('[m0]')
  }
  return { inputArgs, graph, mixLabels }
}

// Windowed mixing (see segmentedEncode.js) gives each window the whole-mix
// chain on its own. That matches one continuous pass only when the chain
// forgets the past within a window's 1 s lead-in (true for the filters and
// limiter, not for Echo's long repeats) and each fade stays inside the
// first or last window.
function windowsFit(durationSeconds, wholeMixFilters, fadeInSeconds, fadeOutSeconds, concurrency) {
  if (wholeMixFilters?.echoDelayMs > 0 && wholeMixFilters?.echoDecay > 0) return false
  const windows = planWindows(Math.round(durationSeconds * OPUS_RATE), concurrency)
  const first = windows[0]
  const last = windows[windows.length - 1]
  return (
    (fadeInSeconds ?? 0) <= first.end / OPUS_RATE &&
    (fadeOutSeconds ?? 0) <= durationSeconds - last.start / OPUS_RATE
  )
}

// BUG FIX (owner-reported, real 9-hour export): the classic WAV format's
// RIFF chunk sizes are 32-bit, a ~4.29GiB ceiling - past it, ffmpeg doesn't
// even error, it silently writes a wrapped/invalid size field ("Filesize
// ... invalid for wav, output file will be broken"), producing a WAV a
// player reads as truncated (or worse). Verified directly against the real
// bundled ffmpeg: an intentionally oversized plain WAV wrapped its own
// duration from 3200s down to ~2796s; the same write with -rf64 auto came
// back exact. -rf64 auto only switches the header to the extended RF64
// format once a file actually needs to exceed the classic limit - a normal
// export under ~4GiB gets a byte-identical plain WAV, so this is free.
const RF64_AUTO = ['-rf64', 'auto']
const FORMAT_CODECS = {
  wav: [...RF64_AUTO, '-c:a', 'pcm_s16le'],
  mp3: ['-c:a', 'libmp3lame', '-b:a', '192k'],
  opus: ['-c:a', 'libopus', '-b:a', '128k'],
  flac: ['-c:a', 'flac'],
  ogg: ['-c:a', 'libvorbis', '-b:a', '192k']
}

// BUG FIX (reported directly, 2026-09-02): every export to Opus format
// failed outright ("Specified sample rate 44100 is not supported by the
// libopus encoder") - the final encode step hardcoded -ar 44100 for every
// format, but libopus only accepts 8000/12000/16000/24000/48000 Hz, never
// 44100. Every other format here is fine at 44100; only libopus needs a
// different output rate. ffmpeg resamples automatically to whatever -ar the
// output side asks for, regardless of the mix's own internal 44100 rate, so
// this is a safe, isolated fix - nothing upstream of the final encode needs
// to change.
const OUTPUT_SAMPLE_RATES = { opus: 48000 }
function outputSampleRate(format) {
  return OUTPUT_SAMPLE_RATES[format] ?? 44100
}

// The one heavy pass: every loop shot tiled via -stream_loop through its own
// `volume`, every sliced batch track delayed to its absolute offset, all
// summed (normalize=0), then whole-mix highpass/lowpass/gain and fade in/out
// applied last, then encoded to the chosen format.
async function renderFinalMixdown({
  loopShots,
  batchTracks,
  durationSeconds,
  wholeMixFilters,
  fadeInSeconds,
  fadeOutSeconds,
  outputPath,
  format,
  reporter,
  encodeConcurrency = 1
}) {
  const shots = loopShots.map((shot) => ({ ...shot, frames: wavFrameCount(shot.path, LANE_SAMPLE_RATE) }))
  const buildMix = (win) => buildMixInputs({ loopShots: shots, tracks: batchTracks, win })
  await finalizeWholeMix({ buildMix, durationSeconds, wholeMixFilters, fadeInSeconds, fadeOutSeconds, outputPath, format, reporter, encodeConcurrency })
}

// Frame count of a plain PCM WAV at `sampleRate`, read from its header, or
// null for anything else (other rate, RF64, not a WAV). Lets a windowed mix
// start a looped shot at its phase inside one loop instead of decoding every
// loop before the window (a late window of a 9 h export decoded ~8 h of each
// loop sound just to drop it).
function wavFrameCount(filePath, sampleRate) {
  let fd
  try {
    fd = fs.openSync(filePath, 'r')
    const head = Buffer.alloc(4096)
    const n = fs.readSync(fd, head, 0, head.length, 0)
    if (n < 12 || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null
    let pos = 12
    let blockAlign = 0
    let rate = 0
    while (pos + 8 <= n) {
      const id = head.toString('ascii', pos, pos + 4)
      const size = head.readUInt32LE(pos + 4)
      if (id === 'fmt ' && pos + 24 <= n) {
        rate = head.readUInt32LE(pos + 12)
        blockAlign = head.readUInt16LE(pos + 20)
      } else if (id === 'data') {
        if (rate !== sampleRate || !blockAlign) return null
        const dataBytes = Math.min(size, fs.fstatSync(fd).size - (pos + 8))
        const frames = Math.floor(dataBytes / blockAlign)
        return frames > 0 ? frames : null
      }
      pos += 8 + size + (size % 2)
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

// Optional companion output for the Export tab's video-mode choice
// ('video-only'/'both', see exportMix's own videoMode handling below) - the
// fallback shape when no loop video is chosen (see renderLoopedVideoFromFile
// below for that path). Ambient mixes get uploaded to YouTube, which needs a
// video track - a flat black frame is all that's wanted by default. Encoding a
// full-length black video would be per-frame work over hours; instead encode
// a 4-frame black clip once (instant) and -stream_loop it under the just-
// exported audio with -c copy - the mux is near-instant and the audio stays
// bit-identical. Container is .mkv: YouTube accepts it and, unlike .mp4, it
// carries any audio codec, so a copied Opus/Vorbis/FLAC/AAC stream just
// works. Video is 1 fps (fine for a static image, keeps the file near the
// size of the audio alone). `-t durationSeconds` caps the mux exactly:
// without it, `-stream_loop -1` + `-c copy` overshoots by whole loop
// iterations of the video read-ahead (measured ~10 s on a 20-min export);
// `-shortest` stays as a backstop. Returns the .mkv path.
async function renderBlackScreenVideo(audioPath, durationSeconds, reporter) {
  reporter?.step('Creating black-screen video for YouTube…')
  const clipPath = tempPath('mp4')
  const videoPath = audioPath.replace(/\.[^./\\]+$/, '') + '.mkv'
  try {
    await runFfmpegToFile([
      '-y',
      '-f', 'lavfi', '-i', 'color=c=black:s=1920x1080:r=1',
      '-t', '4',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-g', '1', '-keyint_min', '1', '-sc_threshold', '0',
      clipPath
    ])
    await runFfmpegToFile([
      '-y',
      '-stream_loop', '-1', '-i', clipPath,
      '-i', audioPath,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c', 'copy', '-shortest',
      '-t', durationSeconds.toFixed(3),
      videoPath
    ])
    return videoPath
  } finally {
    await cleanupFiles([clipPath])
  }
}

// Reads a video's own container duration straight out of ffmpeg's stderr
// (`ffmpeg -i <file>` prints "Duration: HH:MM:SS.xx" before erroring for
// lack of an output, which is fine - the error itself is never inspected,
// only the stream-info line printed on the way there) - same technique
// bandEnergy.js's probeSourceSampleRate already uses for its own "Stream
// #0:0: Audio: N Hz" line, just a different regex. Cheap: exits almost
// immediately, no decoding.
function probeVideoDurationSeconds(inputPath) {
  return new Promise((resolve) => {
    const child = spawn(resolveFfmpegPath(), ['-i', inputPath], { windowsHide: true })
    let stderr = ''
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.on('close', () => {
      const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
      resolve(match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : null)
    })
    child.on('error', () => resolve(null))
  })
}

// The Board's "associate a chosen video file to loop under the audio,
// instead of/alongside the black-screen option" (v0.1.141). Same overall
// shape as renderBlackScreenVideo above (mux the just-finished audio under a
// looped video track into one .mkv, `-c:a copy` so the audio stays
// bit-identical, `-t durationSeconds` pins the exact length rather than
// trusting `-shortest` alone) - the one real difference is the video itself
// has to be *re-encoded* (`-c:v libx264`), since an arbitrary user-supplied
// file could be any codec/container ffmpeg's `-c copy` mux might reject,
// unlike the black clip which was generated by this same function moments
// earlier and is known-good.
//
// Accepted limitation, not fixed here: if the chosen video is shorter than
// the export, `-stream_loop -1` repeats it with a hard cut at the seam - no
// crossfade/smoothing, unlike this app's audio loop clips. Real video
// crossfading (frame-accurate overlap via `xfade`) is meaningfully more
// ffmpeg-graph complexity than this feature's literal ask ("loop a video");
// shipping the plain loop first and picking up seam-smoothing later if it
// turns out to bother the owner in practice matches how this app has
// consistently shipped other tunables (ship simple, flag the tradeoff,
// iterate on real feedback rather than guessed-at polish). A video that
// already loops cleanly on its own (the common case for a "looping
// background" clip) won't show a seam at all regardless.
async function renderLoopedVideoFromFile(audioPath, durationSeconds, videoSourcePath, reporter) {
  reporter?.step(`Looping ${path.basename(videoSourcePath)} under the audio…`)
  const videoPath = audioPath.replace(/\.[^./\\]+$/, '') + '.mkv'
  const videoDuration = await probeVideoDurationSeconds(videoSourcePath)
  if (!videoDuration || videoDuration <= 0) {
    throw new Error(`Could not read the chosen video file (${path.basename(videoSourcePath)}).`)
  }
  const needsLoop = videoDuration < durationSeconds
  await runFfmpegToFile(
    [
      '-y',
      ...(needsLoop ? ['-stream_loop', '-1'] : []),
      '-i', videoSourcePath,
      '-i', audioPath,
      '-map', '0:v:0', '-map', '1:a:0',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      '-shortest',
      '-t', durationSeconds.toFixed(3),
      videoPath
    ],
    // BUG FIX (reported directly: "Percentage is stuck on 100%... if it's
    // 100% it means it's done"): this is a real -c:v libx264 re-encode
    // (unlike the near-instant -c copy black-screen mux), genuinely slow for
    // a long export duration - but totalWorkSeconds (below, in exportMix's
    // own reporter setup) never budgeted this phase at all, so the reporter
    // was already at fraction 1.0 by the time this ever started, and this
    // call reported zero progress during it (a plain fire-and-forget spawn).
    // Wired the same real-time ffmpeg-stderr-parsed progress the main
    // mixdown already gets.
    { onProgress: (sec) => reporter?.tick(sec, durationSeconds) }
  )
  reporter?.completePhase(durationSeconds)
  return videoPath
}

// Dispatches between the four companion-video shapes exportMix's own
// videoMode handling can produce: a real-time audio-reactive visualization
// (renderVisualizationVideo, see that module's own doc comment for the
// speed research behind it), a user-supplied video to loop
// (renderLoopedVideoFromFile), a looping still image with an optional
// spin/bounce animation (renderImageLoopVideo), or the original flat black
// screen (renderBlackScreenVideo) - the fallback whenever videoBackground is
// 'black', or 'file'/'image' was chosen but nothing has actually been picked
// yet. Kept as a separate dispatcher rather than folding the branch into any
// one of the four so every caller (video-only/both, see exportMix below)
// stays a single call site regardless of which shape actually runs.
function renderVideoOutput(audioPath, durationSeconds, videoBackground, loopVideoPath, visualization, imagePath, imageOptions, reporter) {
  if (videoBackground === 'visualization') {
    return renderVisualizationVideo(audioPath, durationSeconds, visualization, reporter)
  }
  if (videoBackground === 'file' && loopVideoPath) {
    return renderLoopedVideoFromFile(audioPath, durationSeconds, loopVideoPath, reporter)
  }
  if (videoBackground === 'image' && imagePath) {
    return renderImageLoopVideo(audioPath, durationSeconds, imagePath, imageOptions, reporter)
  }
  return renderBlackScreenVideo(audioPath, durationSeconds, reporter)
}

// sounds: [{ soundId, inputPath, cachedClipPath, name, playMode, loopStart,
//   loopEnd, filters, speedPitch, crossfadeSeconds, volume, groupId,
//   events }] - already fully resolved by the renderer + IPC handler
//   (library lookup, path resolution, event simulation). events is
//   null/empty for 'loop' mode, an array of { offsetSeconds, pitchSemitones,
//   volumeScale, speedFactor, fadeInMs, fadeOutMs, shotDurationSeconds } for
//   'scatter'/'scheduled' (shotDurationSeconds already reflects speedFactor).
//   groupId is the Sound Group (if any) this sound belongs to on this
//   preset - null/undefined plays exactly as before. groups: [{id, filters}]
//   - the preset's own Sound Groups, filters in the same shape as
//   wholeMixFilters minus fadeInSeconds (see presets.js's normalizeGroups).
export async function exportMix({ sounds, durationSeconds, format, wholeMixFilters, groups = [], fadeInSeconds, fadeOutSeconds, outputPath, onProgress, fasterExport = false, parallelMixdown = false, videoMode = 'audio-only', videoBackground = 'black', loopVideoPath = null, visualization = null, imagePath = null, imageMotion = 'none' }) {
  fs.mkdirSync(exportTempDir(), { recursive: true })
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })

  // Split sounds into loop vs. event-based, plan every batch up front, and
  // sum the total audio-seconds of work so progress can be weighted.
  const loopSounds = []
  const eventSounds = []
  for (const sound of sounds) {
    if ((sound.playMode ?? 'loop') === 'loop') {
      loopSounds.push(sound)
    } else {
      const events = sound.events ?? []
      if (events.length === 0) continue // never fires in this window - skip entirely
      const shotDur = Math.max(0.05, (sound.loopEnd ?? 0) - (sound.loopStart ?? 0))
      // Pitched plays read pre-rendered versions (renderShotVariant), so
      // their branches are light too; each version is one more input, so
      // those batches stay small enough for the command line.
      const batchSize = eventsNeedRubberband(events) ? EVENT_BATCH_SIZE_VARIANTS : EVENT_BATCH_SIZE_LIGHT
      eventSounds.push({ sound, batches: planBatches(events, shotDur, batchSize) })
    }
  }

  // Under parallelMixdown, every loop sound gets its own full-duration
  // tiling pass (see tileLoopShotFull) instead of sharing one - so the work
  // estimate is N x duration for that phase plus another duration for the
  // (now cheap) final combine, rather than just the one duration the
  // default single-pass mixdown costs.
  const mixdownWorkSeconds = parallelMixdown ? loopSounds.length * durationSeconds + durationSeconds : durationSeconds
  // BUG FIX (reported directly: "Percentage is stuck on 100%... this is
  // taking SUUUUUUUPER LONG"): a 'file' (loop your own video) or
  // 'visualization' background is a real -c:v libx264 re-encode across the
  // whole export duration - genuinely slow, but never budgeted into the
  // progress total, so the bar hit 100% the instant the *audio* finished
  // and then sat there with zero visible movement for the entire video
  // encode. 'black' stays unbudgeted - its own mux is a near-instant -c
  // copy, not a real encode (see renderBlackScreenVideo's own comment).
  const needsVideo = videoMode === 'video-only' || videoMode === 'both'
  // Mirrors renderVideoOutput's own dispatch condition exactly (self-review
  // finding: this used to check only videoBackground's *type*, not whether a
  // path was actually chosen) - 'file'/'image' with nothing picked yet falls
  // through to the near-instant black-screen mux there, which never calls
  // reporter.completePhase(), so budgeting a real encode's worth of work for
  // it left the reporter's fraction permanently capped below 1.0 for the
  // rest of the export (invisible in the Export tab only because it hides
  // the bar the instant the promise resolves, not because it actually
  // reached 100%).
  const videoNeedsRealEncode =
    needsVideo &&
    (videoBackground === 'visualization' ||
      (videoBackground === 'file' && Boolean(loopVideoPath)) ||
      (videoBackground === 'image' && Boolean(imagePath)))
  const videoWorkSeconds = videoNeedsRealEncode ? durationSeconds : 0
  // Sound Group processing (renderGroupBuses) adds real, full-duration
  // ffmpeg work that wasn't budgeted before groups were export-aware: one
  // tileLoopShotFull pass per grouped loop-mode sound, plus roughly one more
  // duration's worth per used group for the combine+filter passes (two more
  // if that group's own reverb is active - applyGroupFilters then runs a
  // pre-reverb pass and the real reverb pass instead of one plain -af pass).
  // A rough estimate (not exact, unlike the audio-seconds-of-work budgeting
  // above) - good enough to keep the bar visibly moving instead of
  // stalling, which is the actual bug this class of fix (v0.1.150) cares
  // about.
  const groupedLoopSoundCount = loopSounds.filter((s) => s.groupId).length
  const usedGroupIds = new Set(sounds.map((s) => s.groupId).filter(Boolean))
  const groupsWithReverbCount = [...usedGroupIds].filter((id) => {
    const g = groups.find((group) => group.id === id)
    // Occlusion (v0.1.182) can imply a reverb pass even when the group's own
    // reverbSizeMs/reverbMix are 0 - budget against the effective values.
    const f = applyOcclusionToFilters(g?.filters)
    return (f.reverbSizeMs ?? 0) > 0 && (f.reverbMix ?? 0) > 0
  }).length
  const groupWorkSeconds =
    (groupedLoopSoundCount + usedGroupIds.size * 2 + groupsWithReverbCount) * durationSeconds
  // Fluctuation baking (v0.1.171 volume, v0.1.179 pitch) adds full-duration
  // ffmpeg work not budgeted before: an ungrouped fluctuating loop sound
  // needs its own tile pass (2x duration) plus one pass per active axis
  // (volume multiply and/or pitch rubberband); a grouped one skips the tile
  // (already counted in groupedLoopSoundCount) but still needs its axis
  // pass(es); a group or the whole mix drifting needs one volume-multiply
  // pass each. Same rough-estimate spirit as groupWorkSeconds above.
  const loopAxisPasses = (s) => {
    const f = memberFluctuation(s, groups)
    return (hasVolumeFluctuation(f) ? 1 : 0) + (hasPitchFluctuation(f) ? 1 : 0) + (hasPanFluctuation(f) ? 1 : 0)
  }
  const fluctLoopUngrouped = loopSounds
    .filter((s) => !s.groupId)
    .reduce((sum, s) => sum + (loopAxisPasses(s) > 0 ? loopAxisPasses(s) + 1 : 0), 0)
  const fluctLoopGrouped = loopSounds.filter((s) => s.groupId).reduce((sum, s) => sum + loopAxisPasses(s), 0)
  const fluctGroupCount = [...usedGroupIds].filter((id) =>
    hasBusFluctuation(busFluctuation(groups.find((group) => group.id === id)?.filters?.fluctuation))
  ).length
  const wholeMixFluctSeconds = hasVolumeFluctuation(wholeMixFilters?.fluctuation) ? durationSeconds : 0
  const fluctuationWorkSeconds =
    (fluctLoopUngrouped + fluctLoopGrouped + fluctGroupCount) * durationSeconds + wholeMixFluctSeconds
  const totalWorkSeconds =
    mixdownWorkSeconds +
    eventSounds.reduce((sum, es) => sum + es.batches.reduce((s, b) => s + b.span, 0), 0) +
    videoWorkSeconds +
    groupWorkSeconds +
    fluctuationWorkSeconds
  const reporter = makeReporter(onProgress, totalWorkSeconds)

  if (sounds.length === 0) return { ok: false, error: 'No sounds to export' }

  // "Faster export" toggle: independent short passes (shot bakes, sliced
  // batches) run `concurrency` at a time. OFF ⇒ 1 ⇒ a plain sequential walk,
  // byte-for-byte the pre-toggle pipeline. ON ⇒ whatever the machine can
  // actually take, see resolveConcurrency.
  const concurrency = fasterExport ? resolveConcurrency() : 1
  // parallelMixdown's own concurrency, independent of fasterExport (see
  // exportMix.js's doc comment - "a second, separate opt-in toggle" per the
  // owner's own framing) - the whole point is parallelizing the final
  // mixdown's loop-tiling regardless of whether the earlier phases are sped
  // up too. Same resolution logic as fasterExport's.
  const mixdownConcurrency = parallelMixdown ? resolveConcurrency() : 1
  // The pre-combine ("Merging N track groups") rounds parallelize if *either*
  // opt-in toggle is on - each combine pass is a cheap adelay+amix, and this
  // phase was the biggest single time sink on the export that prompted
  // v0.1.136. Neither toggle => 1 => the old sequential walk, unchanged.
  const mergeConcurrency = Math.max(concurrency, mixdownConcurrency)

  const ownedShotPaths = [] // every owned shot clip - kept alive through the batch phase, cleaned at the very end
  const batchTrackPaths = []
  const tiledLoopTrackPaths = [] // parallelMixdown's per-sound full-duration tiles
  const groupBusPaths = [] // renderGroupBuses' own intermediates (tiles/combines/filtered buses)
  let driftJob = null // ungrouped drifting loop sounds' full-length tracks, see below
  try {
    if (fasterExport && concurrency > 1) {
      reporter.step(`Faster export on — up to ${concurrency} passes at once.`)
    }

    // Phase 1: bake every shot clip (loop + event sounds). All independent.
    reporter.step('Preparing sound clips…')
    const loopShots = []
    await mapPool(loopSounds, concurrency, async (sound) => {
      const shot = await bakeShotClip(sound, { forLoop: true })
      if (shot.owned) ownedShotPaths.push(shot.path)
      loopShots.push({
        path: shot.path,
        volume: sound.volume ?? 0.7,
        groupId: sound.groupId ?? null,
        fluctuation: memberFluctuation(sound, groups)
      })
    })

    // Ungrouped drifting loop sounds need only their own clip, so their
    // full-length drift render starts now and runs alongside the phases
    // below (awaited before the final mix). Same split as renderGroupBuses.
    const groupIdSet = new Set((groups ?? []).map((g) => g.id))
    const driftingLoopShots = loopShots.filter(
      (s) => !(s.groupId && groupIdSet.has(s.groupId)) && hasLoopFluctuation(s.fluctuation)
    )
    if (driftingLoopShots.length > 0) {
      reporter.step(
        `Baking drift into ${driftingLoopShots.length} loop sound${driftingLoopShots.length === 1 ? '' : 's'}…`
      )
    }
    driftJob = (async () => {
      const tracks = new Array(driftingLoopShots.length)
      await mapPool(driftingLoopShots, mergeConcurrency, async (shot, i) => {
        const { track, newPaths } = await tileAndDriftLoopShot({ shot, durationSeconds, reporter })
        tiledLoopTrackPaths.push(...newPaths)
        tracks[i] = track
      })
      return tracks
    })()
    // Awaited later; this only stops an early failure counting as unhandled.
    driftJob.catch(() => {})

    const eventShotPathBySound = new Map()
    await mapPool(eventSounds, concurrency, async ({ sound }) => {
      const shot = await bakeShotClip(sound, { forLoop: false })
      if (shot.owned) ownedShotPaths.push(shot.path)
      eventShotPathBySound.set(sound, shot.path)
    })

    // Phase 2: render every sliced batch across every event sound. Also all
    // independent (each reads its shot clip read-only, writes its own temp
    // track) - flattened into one job list so the pool stays saturated
    // across sound boundaries.
    // Per-play pan needs each panned sound's shot channel count (one quick probe).
    const shotChannelsBySound = new Map()
    await mapPool(
      eventSounds.filter(({ sound }) => batchHasPan(sound.events ?? [])),
      concurrency,
      async ({ sound }) => {
        shotChannelsBySound.set(sound, await probeChannelCount(eventShotPathBySound.get(sound)))
      }
    )
    // Every distinct pitch/speed version, rendered once (see eventVariant).
    const variantJobs = []
    const variantPathsBySound = new Map()
    for (const { sound } of eventSounds) {
      const byKey = new Map()
      for (const evt of sound.events ?? []) {
        const variant = eventVariant(evt)
        if (variant && !byKey.has(variant.key)) byKey.set(variant.key, variant)
      }
      const paths = new Map()
      variantPathsBySound.set(sound, paths)
      for (const variant of byKey.values()) variantJobs.push({ sound, variant, paths })
    }
    if (variantJobs.length > 0) reporter.step(`Pitching ${variantJobs.length} shot versions…`)
    await mapPool(variantJobs, concurrency, async ({ sound, variant, paths }) => {
      const variantPath = await renderShotVariant(eventShotPathBySound.get(sound), variant)
      ownedShotPaths.push(variantPath)
      paths.set(variant.key, variantPath)
    })

    const batchJobs = []
    for (const { sound, batches } of eventSounds) {
      const label = `"${sound.name ?? 'sound'}"`
      const plays = `${sound.events.length} play${sound.events.length === 1 ? '' : 's'}`
      batches.forEach((batch, b) => {
        batchJobs.push({
          sound,
          batch,
          shotPath: eventShotPathBySound.get(sound),
          channels: shotChannelsBySound.get(sound),
          stepLabel:
            batches.length > 1
              ? `Placing ${label}: batch ${b + 1} of ${batches.length}…`
              : `Placing ${label}'s ${plays}…`
        })
      })
    }

    const batchTracks = []
    await mapPool(batchJobs, concurrency, async (job) => {
      reporter.step(job.stepLabel)
      const track = await renderSlicedBatch({
        shotPath: job.shotPath,
        variantPaths: variantPathsBySound.get(job.sound),
        batch: job.batch,
        volume: job.sound.volume ?? 0.7,
        channels: job.channels,
        reporter
      })
      batchTrackPaths.push(track.path)
      batchTracks.push({ ...track, groupId: job.sound.groupId ?? null })
    })

    // Sound Groups: pull out every sound that belongs to one, render each
    // group's own fully-mixed-and-filtered submix, and treat the result as
    // one more pre-rendered track (offset 0) alongside the genuinely
    // ungrouped ones - a no-op (same arrays back, untouched) when nothing in
    // this export actually uses a group. See renderGroupBuses's own doc
    // comment for why a grouped loop sound has to be tiled to full duration
    // here regardless of parallelMixdown.
    const { ungroupedLoopShots, tracksForFinalMix } = await renderGroupBuses({
      loopShots,
      batchTracks,
      groups,
      durationSeconds,
      reporter,
      concurrency: mergeConcurrency,
      ownPaths: groupBusPaths
    })

    // Per-sound Fluctuation (v0.1.171 volume, v0.1.179 pitch): an ungrouped
    // loop sound with its own volume and/or pitch drift can't ride
    // renderFinalMixdown's cheap -stream_loop path - it needs a materialized
    // full-duration track to multiply the drift envelope against / step
    // rubberband over (same as a grouped one already gets inside
    // renderGroupBuses). Tile + apply the drift here, then it joins the final
    // mix as a plain offset-0 track. Loop sounds with no drift stay on the
    // fast path untouched.
    // Optimization (2026-09-16): this was a plain sequential `for`, so two
    // drifting loop sounds baked strictly one after the other (measured on a
    // real owner export: 4m17s then 3m46s, 57% of the whole run) even though
    // each is a wholly independent full-duration render. Every other phase in
    // this pipeline already goes through mapPool; this one never did. Now it
    // does, and each sound's three passes are fused into one
    // (tileAndDriftLoopShot). Results are written by index rather than pushed
    // so the mix order stays deterministic regardless of completion order.
    // (2026-10-17) Started back when the loop clips were baked, so it runs
    // alongside placing instead of after it (it used 2 of 11 cores on Beach).
    const plainLoopShots = ungroupedLoopShots.filter((s) => !hasLoopFluctuation(s.fluctuation))
    const fluctuatingLoopTracks = await driftJob
    const finalMixTracks = [...tracksForFinalMix, ...fluctuatingLoopTracks]

    // Keep the final mixdown's input count under the OS command-line limit
    // (see MAX_INPUTS_PER_PASS). Loop shots each take one input too and can't
    // be pre-combined (they're -stream_loop tiled), so the batch tracks get
    // whatever's left of the budget. Cheap no-op when the export is small
    // enough that everything already fits.
    const batchTrackBudget = Math.max(4, MAX_INPUTS_PER_PASS - plainLoopShots.length)
    const finalBatchTracks =
      finalMixTracks.length > batchTrackBudget
        ? await reduceTrackCount(finalMixTracks, batchTrackBudget, groupBusPaths, reporter, mergeConcurrency, durationSeconds)
        : finalMixTracks

    if (parallelMixdown && plainLoopShots.length > 0) {
      // Tile every loop sound to its own full-duration track, several at
      // once - the actual Part B win, see tileLoopShotFull's doc comment.
      reporter.step(
        `Parallel mixdown on — tiling ${plainLoopShots.length} loop sound${plainLoopShots.length === 1 ? '' : 's'} at once…`
      )
      const tiledLoopTracks = []
      await mapPool(plainLoopShots, mixdownConcurrency, async (shot) => {
        const track = await tileLoopShotFull({ shot, durationSeconds, reporter })
        tiledLoopTrackPaths.push(track.path)
        tiledLoopTracks.push(track)
      })

      const combinedTracks = [...tiledLoopTracks, ...finalBatchTracks]
      const mergedTracks =
        combinedTracks.length > MAX_INPUTS_PER_PASS
          ? await reduceTrackCount(combinedTracks, MAX_INPUTS_PER_PASS, groupBusPaths, reporter, mergeConcurrency, durationSeconds)
          : combinedTracks

      reporter.step('Final mixdown + whole-mix processing…')
      await renderFinalMixFromTracks({
        tracks: mergedTracks,
        durationSeconds,
        wholeMixFilters,
        fadeInSeconds,
        fadeOutSeconds,
        outputPath,
        format,
        reporter,
        encodeConcurrency: concurrency
      })
    } else {
      reporter.step('Final mixdown + whole-mix processing…')
      await renderFinalMixdown({
        loopShots: plainLoopShots,
        batchTracks: finalBatchTracks,
        durationSeconds,
        wholeMixFilters,
        fadeInSeconds,
        fadeOutSeconds,
        outputPath,
        format,
        reporter,
        encodeConcurrency: concurrency
      })
    }
    reporter.step(`Encoding to ${String(format || 'wav').toUpperCase()} — done.`)

    // The audio file is complete and safe at this point. Both 'video-only'
    // and 'both' need it muxed into the black-screen video (ffmpeg has to
    // read a real audio file, there's no in-memory shortcut) - the only
    // difference is 'video-only' then deletes the now-redundant standalone
    // audio file once the video safely exists. A video failure is never
    // fatal to an already-good audio export: 'both' just reports the error
    // alongside ok:true, and 'video-only' quietly falls back to keeping the
    // audio file rather than deleting the only output that succeeded.
    if (videoMode === 'video-only' || videoMode === 'both') {
      try {
        const videoPath = await renderVideoOutput(
          outputPath,
          durationSeconds,
          videoBackground,
          loopVideoPath,
          visualization,
          imagePath,
          { motion: imageMotion, fadeInSeconds, fadeOutSeconds },
          reporter
        )
        if (videoMode === 'video-only') {
          await cleanupFiles([outputPath])
          return { ok: true, videoPath, audioRemoved: true }
        }
        return { ok: true, videoPath }
      } catch (err) {
        console.error('export video render failed', err)
        return { ok: true, videoError: err.message }
      }
    }
    return { ok: true }
  } catch (err) {
    console.error('exportMix failed', err)
    // Reported directly: a real multi-hour export died with ENOSPC partway
    // through the final mixdown's own ffmpeg encode - renderFinalMixdown/
    // renderFinalMixFromTracks write straight to outputPath (no tmp-then-
    // rename the way loopClip.js's own renders do), so a mid-write failure
    // left a large, corrupt, half-written file sitting right at the
    // destination the user picked - confusing on its own (looks like a real,
    // if oddly short, result) and actively working against recovery from the
    // very failure that caused it (a disk that's already full stays full).
    // Best-effort: never let a cleanup problem mask the real error above.
    try {
      if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath)
    } catch (cleanupErr) {
      console.error('exportMix: failed to remove partial output after failure', cleanupErr)
    }
    return { ok: false, error: err.message }
  } finally {
    // A failure elsewhere can leave the drift job still writing; let it
    // finish so its files are in the list below.
    await driftJob?.catch(() => {})
    await cleanupFiles([...ownedShotPaths, ...batchTrackPaths, ...tiledLoopTrackPaths, ...groupBusPaths])
  }
}
