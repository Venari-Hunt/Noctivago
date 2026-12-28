import fs from 'node:fs'
import zlib from 'node:zlib'

// A tiny, dependency-free ZIP reader/writer - just enough for the portable
// preset bundle (src/main/presetPortable.js): a handful of files packed into
// one .ncvpreset. Writing is "stored" (no compression) since preset audio is
// almost always an already-compressed format (mp3/ogg/opus/m4a/flac) and the
// manifest JSON is tiny; reading also understands DEFLATE so a bundle
// re-zipped by Explorer or 7-Zip still opens. Deliberately not a general ZIP
// library - no zip64, no encryption, no directory entries.
//
// A preset with long recordings is gigabytes, so files are copied in and out
// of the archive piece by piece (writeZipFile, extractZipEntry): they never
// sit in memory, and the app keeps answering between two pieces.

const LOCAL_SIG = 0x04034b50
// General-purpose flag bit 11: entry names are UTF-8. Without it, readers
// that follow the zip spec (the phone app's fflate, Windows Explorer) decode
// names as CP437/Latin-1, so a name like "Encampment ｜ Forest" or
// "picolé.opus" no longer matches the manifest.
const UTF8_NAMES = 0x0800
const CENTRAL_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50

// Sizes and offsets are 32-bit without zip64.
export const MAX_ZIP_BYTES = 0xffffffff
const PIECE_BYTES = 4 * 1024 * 1024
const breathe = () => new Promise((resolve) => setImmediate(resolve))

function localHeader(nameBuf, size, crc) {
  const local = Buffer.alloc(30)
  local.writeUInt32LE(LOCAL_SIG, 0)
  local.writeUInt16LE(20, 4) // version needed
  local.writeUInt16LE(UTF8_NAMES, 6) // flags
  local.writeUInt16LE(0, 8) // method: stored
  local.writeUInt16LE(0, 10) // mod time
  local.writeUInt16LE(0x21, 12) // mod date (1980-01-01, a valid placeholder)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(size, 18) // compressed size
  local.writeUInt32LE(size, 22) // uncompressed size
  local.writeUInt16LE(nameBuf.length, 26)
  local.writeUInt16LE(0, 28) // extra length
  return local
}

function centralHeader(nameBuf, size, crc, offset) {
  const central = Buffer.alloc(46)
  central.writeUInt32LE(CENTRAL_SIG, 0)
  central.writeUInt16LE(20, 4) // version made by
  central.writeUInt16LE(20, 6) // version needed
  central.writeUInt16LE(UTF8_NAMES, 8) // flags
  central.writeUInt16LE(0, 10) // method
  central.writeUInt16LE(0, 12) // mod time
  central.writeUInt16LE(0x21, 14) // mod date
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(size, 20)
  central.writeUInt32LE(size, 24)
  central.writeUInt16LE(nameBuf.length, 28)
  central.writeUInt16LE(0, 30) // extra
  central.writeUInt16LE(0, 32) // comment
  central.writeUInt16LE(0, 34) // disk number
  central.writeUInt16LE(0, 36) // internal attrs
  central.writeUInt32LE(0, 38) // external attrs
  central.writeUInt32LE(offset, 42) // local header offset
  return central
}

function endRecord(count, centralSize, centralOffset) {
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4) // disk number
  eocd.writeUInt16LE(0, 6) // disk with central directory
  eocd.writeUInt16LE(count, 8) // entries on this disk
  eocd.writeUInt16LE(count, 10) // total entries
  eocd.writeUInt32LE(centralSize, 12) // central directory size
  eocd.writeUInt32LE(centralOffset, 16) // central directory offset
  eocd.writeUInt16LE(0, 20) // comment length
  return eocd
}

// entries: [{ name: string, data: Buffer }] -> Buffer
export function createZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const crc = zlib.crc32(data)
    localParts.push(localHeader(nameBuf, data.length, crc), nameBuf, data)
    centralParts.push(centralHeader(nameBuf, data.length, crc, offset), nameBuf)
    offset += 30 + nameBuf.length + data.length
  }

  const centralBuf = Buffer.concat(centralParts)
  return Buffer.concat([...localParts, centralBuf, endRecord(entries.length, centralBuf.length, offset)])
}

// The same archive straight to disk. entries: [{ name, data: Buffer }] or
// [{ name, path }], a file copied in. Written beside the target and renamed at
// the end, so a failed write never leaves half a file under the real name.
export async function writeZipFile(outputPath, entries) {
  const partPath = `${outputPath}.part`
  const fd = fs.openSync(partPath, 'w')
  try {
    const centralParts = []
    let offset = 0
    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8')
      const dataStart = offset + 30 + nameBuf.length
      const { size, crc } = entry.data ? writeBuffer(fd, entry.data, dataStart) : await copyFileIn(fd, entry.path, dataStart)
      if (dataStart + size > MAX_ZIP_BYTES) throw new Error('A preset file cannot be larger than 4 GB.')
      // The header goes in last: the checksum is only known now.
      writeBuffer(fd, Buffer.concat([localHeader(nameBuf, size, crc), nameBuf]), offset)
      centralParts.push(centralHeader(nameBuf, size, crc, offset), nameBuf)
      offset = dataStart + size
    }
    const centralBuf = Buffer.concat(centralParts)
    writeBuffer(fd, Buffer.concat([centralBuf, endRecord(entries.length, centralBuf.length, offset)]), offset)
    fs.closeSync(fd)
    fs.renameSync(partPath, outputPath)
  } catch (err) {
    try {
      fs.closeSync(fd)
    } catch {
      // already closed: the rename failed
    }
    fs.rmSync(partPath, { force: true })
    throw err
  }
}

function writeBuffer(fd, buffer, position) {
  let done = 0
  while (done < buffer.length) done += fs.writeSync(fd, buffer, done, buffer.length - done, position + done)
  return { size: buffer.length, crc: zlib.crc32(buffer) }
}

async function copyFileIn(fd, sourcePath, position) {
  const sourceFd = fs.openSync(sourcePath, 'r')
  try {
    const piece = Buffer.allocUnsafe(PIECE_BYTES)
    let size = 0
    let crc = 0
    for (;;) {
      const read = fs.readSync(sourceFd, piece, 0, PIECE_BYTES, size)
      if (read === 0) return { size, crc }
      const part = piece.subarray(0, read)
      crc = zlib.crc32(part, crc)
      writeBuffer(fd, part, position + size)
      size += read
      await breathe()
    }
  } finally {
    fs.closeSync(sourceFd)
  }
}

export function looksLikeZip(buf) {
  return buf && buf.length >= 4 && buf.readUInt32LE(0) === LOCAL_SIG
}

// What the reader reads from: { size, read(position, length) -> Buffer }.
export function bufferSource(buf) {
  return { size: buf.length, read: (position, length) => buf.subarray(position, position + length) }
}

// The same over a file that stays on disk. Close it when done.
export function openFileSource(filePath) {
  const fd = fs.openSync(filePath, 'r')
  return {
    size: fs.fstatSync(fd).size,
    read(position, length) {
      const buf = Buffer.allocUnsafe(length)
      let done = 0
      while (done < length) {
        const read = fs.readSync(fd, buf, done, length - done, position + done)
        if (read === 0) break
        done += read
      }
      return buf.subarray(0, done)
    },
    close: () => fs.closeSync(fd)
  }
}

// What the archive holds: [{ name, method, crc, compSize, size, dataStart }].
// Walks the central directory (the authoritative index) rather than scanning
// local headers. Throws on a malformed archive.
export function readZipIndex(source) {
  if (source.size < 22) throw new Error('Not a zip archive (too small)')

  // Find the End Of Central Directory record - normally the last 22 bytes,
  // but a trailing comment can push it back, so scan from the end.
  const tailStart = Math.max(0, source.size - 22 - 0xffff)
  const tail = source.read(tailStart, source.size - tailStart)
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG) {
      eocd = i
      break
    }
  }
  if (eocd === -1) throw new Error('Not a zip archive (no end-of-central-directory record)')

  const total = tail.readUInt16LE(eocd + 10)
  const centralSize = tail.readUInt32LE(eocd + 12)
  const central = source.read(tail.readUInt32LE(eocd + 16), Math.min(centralSize, source.size))
  let ptr = 0
  const out = []

  for (let n = 0; n < total; n++) {
    if (central.readUInt32LE(ptr) !== CENTRAL_SIG) throw new Error('Corrupt zip central directory')
    const method = central.readUInt16LE(ptr + 10)
    const crc = central.readUInt32LE(ptr + 16)
    const compSize = central.readUInt32LE(ptr + 20)
    const size = central.readUInt32LE(ptr + 24)
    const nameLen = central.readUInt16LE(ptr + 28)
    const extraLen = central.readUInt16LE(ptr + 30)
    const commentLen = central.readUInt16LE(ptr + 32)
    const localOffset = central.readUInt32LE(ptr + 42)
    const name = central.toString('utf8', ptr + 46, ptr + 46 + nameLen)
    ptr += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/')) continue // directory entry, no data
    if (method !== 0 && method !== 8) throw new Error(`Unsupported zip compression method ${method} for "${name}"`)
    if (method === 0 && compSize !== size) throw new Error(`Size mismatch for "${name}"`)

    // The local header repeats the name/extra with its own (possibly
    // different) extra length, so re-read it to find where the data starts.
    const local = source.read(localOffset, 30)
    if (local.readUInt32LE(0) !== LOCAL_SIG) throw new Error('Corrupt zip local header')
    const dataStart = localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
    if (dataStart + compSize > source.size) throw new Error(`"${name}" is cut off`)

    out.push({ name, method, crc, compSize, size, dataStart })
  }

  return out
}

// One entry's bytes, checked. For small entries: it is all in memory.
export function readZipEntry(source, entry) {
  const raw = source.read(entry.dataStart, entry.compSize)
  const data = entry.method === 0 ? Buffer.from(raw) : zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.size) })
  if (data.length !== entry.size) throw new Error(`Size mismatch for "${entry.name}"`)
  if (zlib.crc32(data) !== entry.crc) throw new Error(`Checksum mismatch for "${entry.name}"`)
  return data
}

// One entry to a file, checked. A stored one (every bundle the app writes) is
// copied piece by piece, whatever its size.
export async function extractZipEntry(source, entry, targetPath) {
  if (entry.method !== 0) {
    fs.writeFileSync(targetPath, readZipEntry(source, entry))
    return
  }
  const fd = fs.openSync(targetPath, 'w')
  try {
    let crc = 0
    for (let done = 0; done < entry.size; done += PIECE_BYTES) {
      const piece = source.read(entry.dataStart + done, Math.min(PIECE_BYTES, entry.size - done))
      crc = zlib.crc32(piece, crc)
      writeBuffer(fd, piece, done)
      await breathe()
    }
    if (crc !== entry.crc) throw new Error(`Checksum mismatch for "${entry.name}"`)
  } finally {
    fs.closeSync(fd)
  }
}

// Buffer -> [{ name, data: Buffer }], everything at once.
export function readZip(buf) {
  const source = bufferSource(buf)
  return readZipIndex(source).map((entry) => ({ name: entry.name, data: readZipEntry(source, entry) }))
}
