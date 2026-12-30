// An export is written in a folder of its own beside its destination and moved into place when it is whole. Exporting a
// preset again at the same length gives the same file name, so writing straight to it lost the earlier export when the
// new one was cancelled or failed.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const STAGING_RE = /^\.unfinished-[0-9a-f]{8}$/
const LOCKED = new Set(['EPERM', 'EBUSY', 'EACCES'])
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function removeFolder(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
  } catch {
    // a file still held open; the next export to this folder removes it
  }
}

function freeName(filePath) {
  const { dir, name, ext } = path.parse(filePath)
  for (let n = 2; ; n++) {
    const candidate = path.join(dir, `${name} (${n})${ext}`)
    if (!fs.existsSync(candidate)) return candidate
  }
}

// Replaces `to`. A file open in a player can't be replaced: the new one then gets the next free name. A virus scan also
// holds a new file for a moment, so it tries a few times first.
async function moveInto(from, to, { tries, waitMs }) {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to)
      return to
    } catch (err) {
      if (!LOCKED.has(err.code)) throw err
      if (i < tries - 1) {
        await wait(waitMs)
        continue
      }
      const other = freeName(to)
      fs.renameSync(from, other)
      return other
    }
  }
}

export function stageExport(outputPath, { tries = 6, waitMs = 400 } = {}) {
  const destDir = path.dirname(outputPath)
  fs.mkdirSync(destDir, { recursive: true })
  // Left by an app that was closed in the middle of an export.
  for (const name of fs.readdirSync(destDir)) if (STAGING_RE.test(name)) removeFolder(path.join(destDir, name))

  const dir = path.join(destDir, `.unfinished-${crypto.randomBytes(4).toString('hex')}`)
  fs.mkdirSync(dir)
  return {
    outputPath: path.join(dir, path.basename(outputPath)),
    // Moves every file made; gives back where each one ended up, by its staged path.
    async commit() {
      const placed = new Map()
      for (const name of fs.readdirSync(dir)) {
        const from = path.join(dir, name)
        placed.set(from, await moveInto(from, path.join(destDir, name), { tries, waitMs }))
      }
      removeFolder(dir)
      return placed
    },
    discard: () => removeFolder(dir)
  }
}
