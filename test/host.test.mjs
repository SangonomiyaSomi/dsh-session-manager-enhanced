import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as zlib from 'node:zlib'
import {
  decodeLog,
  encodeLog,
  encodeSegment,
  projectKey,
  rewriteHeader,
  scanZstdFrames,
  sessionLogName,
} from '../lib/host.js'

test('encodeSegment escapes outside the safe set', () => {
  assert.equal(encodeSegment('session-abc_1.2'), 'session-abc_1.2')
  assert.equal(encodeSegment('a b~c'), 'a~0020b~007Ec')
  assert.equal(encodeSegment('.'), '~002E')
  assert.equal(encodeSegment('..'), '~002E~002E')
})

test('projectKey matches the stored directory of a known workspace', () => {
  assert.equal(
    projectKey('D:\\Somi\\OneDrive\\Documents\\Deepseek Harness\\Workspace\\Vibe Coding'),
    '--D-Somi-OneDrive-Documents-Deepseek~0020Harness-Workspace-Vibe~0020Coding--',
  )
})

test('encodeLog keeps the header line in its own zstd frame', () => {
  const text = JSON.stringify({ id: 's', version: 4, cwd: 'C:\\x', createdAt: 1 }) + '\n{"seq":1}\n{"seq":2}\n'
  const raw = encodeLog(text, true)
  const { frames } = scanZstdFrames(raw)
  assert.equal(frames.length, 2)
  const first = zlib.zstdDecompressSync(raw.subarray(frames[0].start, frames[0].end)).toString('utf8')
  assert.equal(first, text.slice(0, text.indexOf('\n') + 1))
  assert.equal(decodeLog(raw, true), text)
  assert.equal(encodeLog(text, false).toString('utf8'), text)
})

test('sessionLogName carries version and compression', () => {
  assert.equal(sessionLogName(4, 'zstd'), 'session.v4.jsonl.zstd')
  assert.equal(sessionLogName(4, 'none'), 'session.v4.jsonl')
})

test('scanZstdFrames walks consecutive frames', () => {
  const a = zlib.zstdCompressSync(Buffer.from('one\n'))
  const b = zlib.zstdCompressSync(Buffer.from('two\n'))
  const { frames } = scanZstdFrames(Buffer.concat([a, b]))
  assert.equal(frames.length, 2)
  assert.equal(frames[1].end, a.length + b.length)
})

test('scanZstdFrames reports a torn trailing frame', () => {
  const frame = zlib.zstdCompressSync(Buffer.from('one\n'))
  const { frames, tornStart } = scanZstdFrames(Buffer.concat([frame, frame.subarray(0, 6)]))
  assert.equal(frames.length, 1)
  assert.equal(tornStart, frame.length)
})

test('rewriteHeader replaces cwd and keeps following event bytes', () => {
  const header = { type: 'session', version: 4, id: 'abc', cwd: 'C:\\old', createdAt: 1 }
  const body = '{"type":"event"}\n{"type":"event"}\n'
  for (const compressed of [false, true]) {
    const raw = encodeLog(JSON.stringify(header) + '\n' + body, compressed)
    const next = rewriteHeader(raw, { cwd: 'D:\\new' }, compressed)
    const text = decodeLog(next, compressed)
    const [first, ...rest] = text.split('\n')
    assert.equal(JSON.parse(first).cwd, 'D:\\new')
    assert.equal(JSON.parse(first).id, 'abc')
    assert.equal(rest.join('\n'), body)
    if (compressed) {
      // The JSONL backend reads the first frame alone: it must hold exactly the
      // rewritten header line, never the event body as well.
      const { frames } = scanZstdFrames(next)
      const headerLine = zlib.zstdDecompressSync(next.subarray(frames[0].start, frames[0].end)).toString('utf8')
      assert.equal(headerLine, JSON.stringify({ ...header, cwd: 'D:\\new' }) + '\n')
    }
  }
})

test('rewriteHeader splits a legacy first frame that carried body text', () => {
  const header = { type: 'session', version: 4, id: 'legacy', cwd: 'C:\\old', createdAt: 1 }
  const body = '{"type":"event"}\n{"type":"event"}\n'
  const legacy = zlib.zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n' + body))
  const next = rewriteHeader(legacy, { cwd: 'D:\\new' }, true)
  const { frames } = scanZstdFrames(next)
  assert.ok(frames.length >= 2)
  const first = zlib.zstdDecompressSync(next.subarray(frames[0].start, frames[0].end)).toString('utf8')
  assert.equal(first, JSON.stringify({ ...header, cwd: 'D:\\new' }) + '\n')
  assert.equal(decodeLog(next, true), JSON.stringify({ ...header, cwd: 'D:\\new' }) + '\n' + body)
})