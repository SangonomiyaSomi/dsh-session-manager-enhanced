import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32, readArchive, writeArchive } from '../lib/archive.js'

const names = [
  'sessions/session-abc/session.v4.jsonl.zstd',
  'attachments/v1/objects/ab/' + 'ab'.repeat(32),
  `deep/${'segment/'.repeat(20)}file.txt`,
  `long/${'x'.repeat(300)}.bin`,
]

const entries = [
  { name: names[0], data: Buffer.from('header\nbody\n') },
  { name: names[1], data: Buffer.alloc(4096, 7) },
  { name: names[2], data: Buffer.from('nested') },
  { name: names[3], data: Buffer.from('long-name') },
]

for (const kind of ['zip', 'targz']) {
  test(`round-trips ${kind}`, () => {
    const archive = writeArchive(kind, entries)
    const restored = readArchive(archive)
    assert.equal(restored.length, entries.length)
    for (let i = 0; i < entries.length; i++) {
      assert.equal(restored[i].name, entries[i].name)
      assert.deepEqual(restored[i].data, entries[i].data)
    }
  })
}

test('crc32 matches the reference value', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xCBF43926)
})