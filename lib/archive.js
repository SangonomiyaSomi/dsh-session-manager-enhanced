/**
 * Minimal archive codec: .zip (store + deflate) and .tar.gz (ustar + pax),
 * no third-party dependency. Entries are plain `{ name, data }` records with
 * forward-slash relative names.
 */
import * as zlib from 'node:zlib'

let CRC_TABLE
function crcTable() {
  if (CRC_TABLE) return CRC_TABLE
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  CRC_TABLE = table
  return table
}

export function crc32(buffer) {
  const table = crcTable()
  let crc = -1
  for (let i = 0; i < buffer.length; i++) crc = table[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

const ZIP_LOCAL = 0x04034b50
const ZIP_CENTRAL = 0x02014b50
const ZIP_EOCD = 0x06054b50
const ZIP_FLAG_UTF8 = 0x0800
const ZIP_METHOD_STORE = 0
const ZIP_METHOD_DEFLATE = 8
const U32_MAX = 0xFFFFFFFF

function dosDateTime(date) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  return { time, date: day }
}

function writeZip(entries, now) {
  const { time, date } = dosDateTime(now)
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = entry.data
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(ZIP_LOCAL, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(ZIP_FLAG_UTF8, 6)
    local.writeUInt16LE(ZIP_METHOD_STORE, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(ZIP_CENTRAL, 0)
    central.writeUInt16LE(0x031E, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(ZIP_FLAG_UTF8, 8)
    central.writeUInt16LE(ZIP_METHOD_STORE, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + data.length
  }
  const centralSize = centrals.reduce((sum, buffer) => sum + buffer.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(ZIP_EOCD, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, ...centrals, end])
}

function zipEntries(buffer) {
  let eocd = -1
  const floor = Math.max(0, buffer.length - 0xFFFF - 22)
  for (let i = buffer.length - 22; i >= floor; i--) {
    if (buffer.readUInt32LE(i) === ZIP_EOCD) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('The archive is not a valid zip file')
  const count = buffer.readUInt16LE(eocd + 10)
  let pointer = buffer.readUInt32LE(eocd + 16)
  const entries = []
  for (let index = 0; index < count; index++) {
    if (buffer.readUInt32LE(pointer) !== ZIP_CENTRAL) throw new Error('Corrupt zip central directory')
    const flags = buffer.readUInt16LE(pointer + 8)
    const method = buffer.readUInt16LE(pointer + 10)
    const compressedSize = buffer.readUInt32LE(pointer + 20)
    const size = buffer.readUInt32LE(pointer + 24)
    const nameLength = buffer.readUInt16LE(pointer + 28)
    const extraLength = buffer.readUInt16LE(pointer + 30)
    const commentLength = buffer.readUInt16LE(pointer + 32)
    const localOffset = buffer.readUInt32LE(pointer + 42)
    const rawName = buffer.subarray(pointer + 46, pointer + 46 + nameLength)
    const name = (flags & ZIP_FLAG_UTF8) !== 0 ? rawName.toString('utf8') : rawName.toString('latin1')
    if (buffer.readUInt32LE(localOffset) !== ZIP_LOCAL) throw new Error(`Corrupt zip entry: ${name}`)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + localNameLength + localExtraLength
    const payload = buffer.subarray(start, start + compressedSize)
    let data
    if (method === ZIP_METHOD_STORE) data = Buffer.from(payload)
    else if (method === ZIP_METHOD_DEFLATE) data = zlib.inflateRawSync(payload)
    else throw new Error(`Unsupported zip compression method ${method} for ${name}`)
    if (data.length !== size) throw new Error(`Corrupt zip entry size: ${name}`)
    if (!name.endsWith('/')) entries.push({ name, data })
    pointer += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

const TAR_BLOCK = 512

function tarHeader(name, size, mtimeSeconds, mode = 0o644, type = '0') {
  const header = Buffer.alloc(TAR_BLOCK)
  let shortName = name
  let prefix = ''
  if (Buffer.byteLength(name, 'utf8') > 100) {
    const cut = name.lastIndexOf('/', 155)
    if (cut > 0 && Buffer.byteLength(name.slice(cut + 1), 'utf8') <= 100 && Buffer.byteLength(name.slice(0, cut), 'utf8') <= 155) {
      prefix = name.slice(0, cut)
      shortName = name.slice(cut + 1)
    } else {
      shortName = name.slice(name.lastIndexOf('/') + 1).slice(0, 100)
    }
  }
  header.write(shortName, 0, 100, 'utf8')
  header.write(mode.toString(8).padStart(7, '0') + '\0', 100, 8, 'latin1')
  header.write('0000000\0', 108, 8, 'latin1')
  header.write('0000000\0', 116, 8, 'latin1')
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'latin1')
  header.write(mtimeSeconds.toString(8).padStart(11, '0') + '\0', 136, 12, 'latin1')
  header.write('        ', 148, 8, 'latin1')
  header.write(type, 156, 1, 'latin1')
  header.write('ustar\0', 257, 6, 'latin1')
  header.write('00', 263, 2, 'latin1')
  header.write('root', 265, 32, 'latin1')
  header.write('root', 297, 32, 'latin1')
  header.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (let i = 0; i < TAR_BLOCK; i++) sum += header[i]
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'latin1')
  return header
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`
  const bodyBytes = Buffer.byteLength(body, 'utf8')
  let digits = 1
  for (;;) {
    const total = bodyBytes + digits
    const actual = String(total).length
    if (actual === digits) return Buffer.from(`${total}${body}`, 'utf8')
    digits = actual
  }
}

function writeTar(entries, now) {
  const chunks = []
  const mtime = Math.floor(now.getTime() / 1000)
  for (const entry of entries) {
    const nameBytes = Buffer.byteLength(entry.name, 'utf8')
    const needsPax = nameBytes > 255
    if (needsPax) {
      const payload = paxRecord('path', entry.name)
      const header = tarHeader('PaxHeader', payload.length, mtime, 0o644, 'x')
      chunks.push(header, payload)
      const padding = (TAR_BLOCK - (payload.length % TAR_BLOCK)) % TAR_BLOCK
      if (padding > 0) chunks.push(Buffer.alloc(padding))
    }
    const data = entry.data
    const header = tarHeader(entry.name, data.length, mtime)
    chunks.push(header, data)
    const padding = (TAR_BLOCK - (data.length % TAR_BLOCK)) % TAR_BLOCK
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(TAR_BLOCK * 2))
  return zlib.gzipSync(Buffer.concat(chunks), { level: 6 })
}

function tarEntries(buffer) {
  const raw = zlib.gunzipSync(buffer)
  const entries = []
  let offset = 0
  let pending = {}
  while (offset + TAR_BLOCK <= raw.length) {
    const header = raw.subarray(offset, offset + TAR_BLOCK)
    if (header.every(byte => byte === 0)) break
    const magic = header.subarray(257, 262).toString('latin1')
    if (magic !== 'ustar') throw new Error('Corrupt tar archive: missing ustar magic')
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const size = parseInt(header.subarray(124, 136).toString('latin1').replace(/\0.*$/, '').trim(), 8)
    const type = header.subarray(156, 157).toString('latin1')
    const start = offset + TAR_BLOCK
    const data = raw.subarray(start, start + size)
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK
    const fullName = pending.path || (prefix ? `${prefix}/${name}` : name)
    pending = {}
    if (type === 'x') {
      const text = data.toString('utf8')
      let cursor = 0
      while (cursor < text.length) {
        const space = text.indexOf(' ', cursor)
        if (space < 0) break
        const length = Number(text.slice(cursor, space))
        if (!Number.isFinite(length) || length <= 0) break
        const inner = text.slice(space + 1, cursor + length)
        const equals = inner.indexOf('=')
        if (equals > 0) pending[inner.slice(0, equals)] = inner.slice(equals + 1).replace(/\n$/, '')
        cursor += length
      }
      continue
    }
    if (type === 'g' || type === 'K') continue
    if (type === '0' || type === '7' || type === '\0') {
      if (!fullName.endsWith('/')) entries.push({ name: fullName, data: Buffer.from(data) })
    }
  }
  return entries
}

export function writeArchive(kind, entries, now = new Date()) {
  return kind === 'zip' ? writeZip(entries, now) : writeTar(entries, now)
}

export function readArchive(buffer) {
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === ZIP_LOCAL) return zipEntries(buffer)
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return tarEntries(buffer)
  throw new Error('Unsupported archive: expected .zip or .tar.gz')
}