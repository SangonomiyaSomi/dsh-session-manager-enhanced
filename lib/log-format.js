/**
 * JSONL session-log codec shared by the host and the sync engine.
 *
 * A DSH session log is a header line followed by event lines. With zstd the
 * backend reads the first frame alone to obtain the header, so that frame must
 * contain exactly the header line; the rest is a continuation frame.
 */
import * as zlib from 'node:zlib'

const { constants } = zlib
const { zstdCompressSync, zstdDecompressSync } = zlib
export const ZSTD_MAGIC = 0xFD2FB528
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
export const GENERATION_LOG_RE = /^(session(?:\.v[1-9][0-9]*)?)\.jsonl(\.zstd)?$/

/** Encode one path segment the way the session store does. */
export function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** Map a workspace path to the bucket name used by the session store. */
export function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error('corrupt Zstandard session log: reserved frame-header bit')
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error('corrupt Zstandard session log: reserved block type')
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }
  return { frames }
}

export function decodeLog(raw, compressed) {
  if (!compressed) return raw.toString('utf8')
  const { frames } = scanZstdFrames(raw)
  if (frames.length === 0) throw new Error('empty Zstandard session log')
  return Buffer.concat(frames.map(f => zstdDecompressSync(raw.subarray(f.start, f.end)))).toString('utf8')
}

/** Read only the first line of a session log, without decoding the event body. */
export function readLogHeader(raw, compressed) {
  if (!compressed) {
    const newline = raw.indexOf(10)
    if (newline === -1) throw new Error('corrupt session log: header line missing')
    return JSON.parse(raw.subarray(0, newline).toString('utf8'))
  }
  const { frames } = scanZstdFrames(raw, 1)
  if (frames.length === 0) throw new Error('empty Zstandard session log')
  const text = zstdDecompressSync(raw.subarray(frames[0].start, frames[0].end)).toString('utf8')
  const newline = text.indexOf('\n')
  if (newline === -1) throw new Error('corrupt Zstandard session log: header frame has no line break')
  return JSON.parse(text.slice(0, newline))
}

export function encodeLog(plaintext, compressed) {
  if (!compressed) return Buffer.from(plaintext, 'utf8')
  const newline = plaintext.indexOf('\n')
  if (newline === -1) throw new Error('cannot encode a session log without a header line')
  const header = Buffer.from(plaintext.slice(0, newline + 1), 'utf8')
  const body = Buffer.from(plaintext.slice(newline + 1), 'utf8')
  const frames = [zstdCompressSync(header, CHECKSUM_OPTIONS)]
  if (body.length > 0) frames.push(zstdCompressSync(body, CHECKSUM_OPTIONS))
  return Buffer.concat(frames)
}

/** Rewrite the header line's cwd (and fill missing fields), keeping event bytes untouched. */
export function rewriteHeader(raw, changes, compressed) {
  if (!compressed) {
    const nl = raw.indexOf(10)
    if (nl === -1) throw new Error('corrupt session log: header line missing')
    const header = JSON.parse(raw.subarray(0, nl).toString('utf8'))
    Object.assign(header, changes)
    return Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), raw.subarray(nl + 1)])
  }
  const { frames } = scanZstdFrames(raw)
  if (frames.length === 0) throw new Error('empty Zstandard session log')
  const first = frames[0]
  const plaintext = zstdDecompressSync(raw.subarray(first.start, first.end)).toString('utf8')
  const nl = plaintext.indexOf('\n')
  if (nl === -1) throw new Error('corrupt Zstandard session log: header frame has no line break')
  const header = JSON.parse(plaintext.slice(0, nl))
  Object.assign(header, changes)
  const rest = plaintext.slice(nl + 1)
  const headerFrame = zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n'), CHECKSUM_OPTIONS)
  if (rest.length > 0) {
    return Buffer.concat([headerFrame, zstdCompressSync(Buffer.from(rest), CHECKSUM_OPTIONS), raw.subarray(first.end)])
  }
  return Buffer.concat([headerFrame, raw.subarray(first.end)])
}

export function sessionLogName(version, compression) {
  const generation = Number.isSafeInteger(version) && version > 0 ? `.v${version}` : ''
  return `session${generation}.jsonl${compression === 'zstd' ? '.zstd' : ''}`
}

export function logCompressionOf(name) {
  return name.endsWith('.jsonl.zstd') ? 'zstd' : 'none'
}
