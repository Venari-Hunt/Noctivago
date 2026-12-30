<!-- Part of Noctívago's docs. See ../CLAUDE.md for the map of what lives where. -->

## Community presets (v0.1.219)

Owner request: users upload presets from the app, and other users browse and import them. The owner made three decisions:
- **Audio:** "mix of both". Freesound sounds are re-downloaded by id, and everything else is uploaded.
- **Moderation:** a report button, with no approval queue.
- **Backend:** left to Claude.

**Backend: Cloudflare Worker + D1 + R2**, in `community/`. This is its own npm package with its own `wrangler`. Nothing in it is packaged into the app, because electron-builder only ships `out/**`.
- **Why Cloudflare:** R2 has 10 GB free and charges no egress. Supabase's free tier has 1 GB of storage and 5 GB of egress, and it pauses a project after a week of inactivity. Uploading audio made egress cost the deciding factor.
- **Identity:** no accounts. Each install generates a random 32-byte author key (`src/main/community/client.js`, stored in its own `community` electron-store) and sends it as `X-Author-Key`. The server stores only its SHA-256, and only that key can update or delete its own uploads.
- **Abuse limits:** 10 uploads and 30 reports per day, counted per salted IP hash (an IPv6 caller by its /64, so one home is one caller). After 3 distinct reporters, a preset is hidden automatically; Unhide starts that count again. `/v1/admin/*` routes (Bearer `ADMIN_TOKEN`) list, hide, unhide, or delete presets.
- **Upload caps:** 80 MB per preset since v0.1.271 (was 50 MB; a free-plan Worker can't receive a body over 100 MB, and its 128 MB of memory holds one upload, so the server stores the uploaded File straight to R2 without copying it). Stored bundles stay under 8 GB (`maxTotalBytes`, checked before any R2 write): since v0.1.271 an upload that would pass it deletes the oldest presets first, reported (hidden) ones before visible ones (`pickEvictions`, owner 2026-10-19: "nobody even uses this", so a hard pause made no sense). Only when deleting everything else isn't enough is the upload refused. R2 is the only part that can bill and has no spending cap; the owner explicitly worried about surprise charges, so this keeps it inside the 10 GB free tier. Workers and D1 are on the free plan, which just stops at its limits.
- **Deploy:** the owner does it once; steps are in `community/README.md`. Until then, `COMMUNITY_API_URL` (a repo *variable*, read at build time into `__COMMUNITY_API_URL__`) is empty, and the Community plugin doesn't register its tab.
- **Local server for unpackaged builds:** set `NOCTIVAGO_COMMUNITY_URL`.

**The transfer format is the existing `.ncvpreset`, with additive fields.** Old app versions ignore the new fields, and old files still import.
- **A preset file can come from anyone.** Its sound settings end up in ffmpeg commands, so `cleanSettings` (`presetPortableCore.js`) lets through only numbers, switches, the settings' own words and the text of tags and sync groups. A new setting that is free text has to be named in `FREE_TEXT` there, or imports drop it.
- **What was missing before:** `presetPortable.js` never exported Sound Groups or per-preset overrides, so any exported preset lost them. This was a pre-existing gap and is fixed for local exports too.
- **New fields:** `sounds[].overrides`, `sounds[].source` (the Freesound attribution), and `groups[]` with members stored as indexes into `sounds[]`. `presetPortableCore.js` (Electron-free, unit-tested) has `remapGroups`, which assigns fresh group ids and enforces one group per sound. `finalizeImport` is now async; it saves overrides and groups and returns `failedCount`.
- **Freesound sounds:** `buildPortableBundle(id, { skipFreesoundAudio })` omits their audio. On import, such a sound resolves in one of two ways:
  - It matches a library entry with the same `source.freesoundId`. The sender's overridable settings then become that preset's overrides, so the recipient's baseline is untouched.
  - Otherwise it's `fromFreesound`: the import downloads it with `freesound/client.js`'s new `getPreviewUrl(id)` plus the existing `addSoundFromFreesound`.
- **Size:** `community/bundle.js` re-encodes every uploaded sound to Opus 96k (`src/main/community/bundle.js`), up to 8 at once (cores - 1) through `ffmpeg/mapPool.js`, the export's pool (v0.1.256: 12 real files, 2.7 GB, 407 s -> 118 s). Loop points, envelopes and schedules are in seconds, so they stay valid. A 6-second WAV went from 1.0 MB to about 80 KB.
- **Upload progress and sizes (v0.1.253, Community plugin 1.1.0):** `community:publishProgress` events carry `{ message, phase, fraction, sounds }`. `fraction` is one 0..1 bar across both phases: compression fills the first 70%, weighted by each file's original size; the upload fills the rest (`uploadReport.js`, Electron-free and unit-tested). The upload shows real progress because `client.js` encodes the FormData up front and hands fetch a 256 KB-chunk stream with an explicit `content-length` (`duplex: 'half'`). `sounds` is `[{ name, freesound, beforeBytes, afterBytes }]`, returned on success and failure too. A preset over the 50 MB limit now compresses every sound before failing, so the error and the plugin's size list can name the three heaviest.
- **Cut to 15 s (v0.1.255, Community plugin 1.2.0):** after a too-large attempt, the plugin's size list shows a "Cut to 15 s" button next to each non-Freesound sound whose effective loop (override applied) is over 15.5 s. Marked indexes go back as `cutSounds` on the next publish; `bundle.js` then encodes only the 15 s centered on that loop (`-ss`/`-t`) and `cutClip.js` (Electron-free, unit-tested) moves the times: trim becomes 0..15 in settings and overrides that had one, the noise-reduction sample window shifts (turned off if it falls outside), the volume envelope is remapped onto the shorter loop. Only the upload is cut; the library sound is untouched. The plugin estimates the new size as whole-file Opus size × 15 / duration.
- **Phone copy (v0.1.270):** after compressing, `bundle.js` bakes the preset again with `bakePhoneLayer` (`phone/phoneBundle.js`, the Export for phone bake, Freesound audio included) and adds it as `phone/preset.json` + `phone/audio/*.opus`. The size check counts it. The bar: compression 0-50%, phone copy 50-75% (`phoneFraction`), upload the rest. If baking fails the share goes ahead without it (logged). The desktop import ignores `phone/` (`sanitizeAudioEntryName` only takes `audio/`); the phone app's Community tab plays only `phone/`.
- **Partial downloads (v0.1.271):** `GET /presets/:id/bundle` honours one `Range` (`parseRange`: `bytes=a-b`, `a-`, `-n`; 416 otherwise) and answers 206 with `content-range`. The phone reads the zip index from the end, then fetches only `phone/`. A download counts once: a whole-file read or a suffix read (`countsAsDownload`).
- **Shared import path:** `prepareImport(buffer)` does read → analyze → stash for both a local pick and a community download.

**App side.**
- The main process handles every server call (`src/main/community/client.js`, IPC `community:*`, preload `window.noctivago.community`). The renderer never talks to the server directly.
- The `plugins/community/` tab has three views: Browse (search, sort by newest or most downloaded, infinite scroll, Import, Report), My uploads (Update… re-publishes from any local preset, Delete), and Share (pick a preset, name, author, description, tags, and a required rights checkbox).
- Import reuses the Mixer's own dialog. The plugin dispatches a synchronous `noctivago:open-preset-import` event with the analysis. The Mixer sets `detail.handled` and later dispatches `noctivago:preset-import-finished`.
- The dialog shows a "Downloads from Freesound" status for those sounds.
- All server-provided text is rendered with `textContent`.

**Verified.**
- 134-test suite (new `test/presetPortableCore.test.js` and `community/test/validate.test.js`) and a clean build.
- A scripted API walkthrough against local `wrangler dev`:
  - Rejections: no author key, no rights confirmation, a non-zip file, and another author's update or delete.
  - Search and bundle: literal `%` search, tag search, no secret columns in responses, and a byte-exact bundle round-trip.
  - Counters and moderation: download counting, 3 distinct reporters hide a preset (a repeat reporter isn't double-counted), wrong admin token rejected, unhide, delete.
- The real built app in a throwaway `--user-data-dir` profile, driven via CDP (no playback). The Share UI refused to publish without the rights box, then showed each progress step and "1 sound uploaded, 1 linked from Freesound". The card rendered `<b>` in a tag as text. Import through the card opened the Mixer dialog ("Included in this file" / "In your library") and created a preset with its group, gain, volumes, overrides, and a `.opus` library file. Report, My uploads, Update (renamed on the server) and Delete all worked.

**Server went live (v0.1.220).** The owner deployed on 2026-09-17 with Claude driving wrangler: D1 `noctivago-community` (its id is in `wrangler.toml`), R2 bucket `noctivago-community`, and Worker URL `https://noctivago-community.noctivago-community.workers.dev`. `ADMIN_TOKEN` and `IP_SALT` are set as Worker secrets; the owner keeps the admin token. The `COMMUNITY_API_URL` repo variable is set, so v0.1.220 is the first build that shows the Community tab.

Deploying `community/` changes: run `npx wrangler deploy` from `community/` (already logged in on the owner's machine). Schema changes go through `npm run db:remote`.

Testing gotcha: Cloudflare rejects any request that sets `CF-Connecting-IP` itself (403). A multi-reporter hide can only be tested against local `wrangler dev`, not production.

The production API walkthrough passed (a single reporter is counted once and doesn't hide), and test data was cleaned up afterwards.

