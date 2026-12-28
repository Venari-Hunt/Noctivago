import { test, describe, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createZip, readZip, writeZipFile, openFileSource, readZipIndex, extractZipEntry } from '../src/main/zip.js'

// The phone app (fflate) and Windows Explorer read entry names as UTF-8 only
// when flag bit 11 is set; without it "｜" or "é" in a sound's file name
// broke the phone import (owner, 2026-10-18).
test('zip entry names are flagged as UTF-8 in both headers', () => {
  const name = 'audio/Encampment ｜ Forest picolé.opus'
  const zip = createZip([{ name, data: Buffer.from('abc') }])
  assert.equal(zip.readUInt16LE(6) & 0x0800, 0x0800)
  const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
  assert.equal(zip.readUInt16LE(central + 8) & 0x0800, 0x0800)
  assert.deepEqual(readZip(zip).map((e) => e.name), [name])
})

describe('archives straight to and from disk', () => {
  // One folder, written over by every run.
  const dir = path.join(os.tmpdir(), 'noctivago-zip-test')
  before(() => fs.mkdirSync(dir, { recursive: true }))
  const file = (name) => path.join(dir, name)

  // Longer than one 4 MB piece, no two pieces alike.
  const long = Buffer.alloc(9 * 1024 * 1024 + 16)
  for (let i = 0; i < long.length; i += 4) long.writeUInt32LE((i * 40503) >>> 0, i)

  test('writes the same bytes as the in-memory writer', async () => {
    fs.writeFileSync(file('long.wav'), long)
    const notes = Buffer.from('{"a":1}')
    await writeZipFile(file('out.zip'), [{ name: 'preset.json', data: notes }, { name: 'audio/long.wav', path: file('long.wav') }])
    const expected = createZip([{ name: 'preset.json', data: notes }, { name: 'audio/long.wav', data: long }])
    assert.equal(fs.readFileSync(file('out.zip')).equals(expected), true)
    assert.equal(fs.existsSync(file('out.zip.part')), false)
  })

  test('takes a file out again, checked', async () => {
    const source = openFileSource(file('out.zip'))
    try {
      const entry = readZipIndex(source).find((e) => e.name === 'audio/long.wav')
      await extractZipEntry(source, entry, file('back.wav'))
      assert.equal(fs.readFileSync(file('back.wav')).equals(long), true)
      await assert.rejects(extractZipEntry(source, { ...entry, crc: entry.crc ^ 1 }, file('bad.wav')), /Checksum/)
    } finally {
      source.close()
    }
  })

  test('a missing file leaves nothing behind and keeps what was there', async () => {
    fs.writeFileSync(file('kept.zip'), 'old')
    await assert.rejects(writeZipFile(file('kept.zip'), [{ name: 'audio/x.wav', path: file('gone.wav') }]), /ENOENT/)
    assert.equal(fs.readFileSync(file('kept.zip'), 'utf8'), 'old')
    assert.equal(fs.existsSync(file('kept.zip.part')), false)
  })

  test('reads an entry someone compressed, and stops one that claims to be smaller than it is', () => {
    const text = Buffer.from('rain '.repeat(2000))
    const packed = zlib.deflateRawSync(text)
    // Turn a stored archive of the packed bytes into a compressed one.
    const zip = createZip([{ name: 'a.txt', data: packed }])
    const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]))
    zip.writeUInt16LE(8, central + 10)
    zip.writeUInt32LE(zlib.crc32(text), central + 16)
    zip.writeUInt32LE(text.length, central + 24)
    assert.equal(readZip(zip)[0].data.equals(text), true)
    zip.writeUInt32LE(100, central + 24)
    assert.throws(() => readZip(zip))
  })

  test('a cut-off archive is refused', () => {
    const zip = createZip([{ name: 'a.wav', data: Buffer.alloc(1000, 1) }])
    assert.throws(() => readZip(zip.subarray(0, 500)), /Not a zip/)
    assert.throws(() => readZip(zip.subarray(200)))
  })
})
