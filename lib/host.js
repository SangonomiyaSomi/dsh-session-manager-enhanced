/**
 * dsh-session-manager-enhanced — Host half.
 *
 * Session management on top of the harness' own services: move a session
 * between workspaces, batch archive/unarchive and delete, export one or many
 * sessions as a portable .zip / .tar.gz package (with attachments and browser
 * draft), and import such a package back into a workspace.
 *
 * A Session belongs to a workspace through its header `cwd`. Moving therefore
 * relocates the artifact directory, rewrites the header line and re-indexes the
 * WorkspaceRegistry so the sidebar reflects the change without a restart.
 *
 * HTTP API (exact Fetch routes on the Connection carrier, owner only):
 *   POST /api/session-manager-enhanced/list    {}                                  -> { ok, sessions, workspaces, archivedSessionIds }
 *   POST /api/session-manager-enhanced/move    { ids, targetPath }                  -> { ok, results }
 *   POST /api/session-manager-enhanced/archive { ids, archived }                    -> { ok, results }
 *   POST /api/session-manager-enhanced/delete  { ids }                              -> { ok, results }
 *   POST /api/session-manager-enhanced/export  { ids, format, drafts }              -> binary archive
 *   POST /api/session-manager-enhanced/import  raw archive bytes (?targetPath=)     -> { ok, sessions, drafts }
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { cp, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import * as zlib from 'node:zlib'
import { readArchive, writeArchive } from './archive.js'

const { constants } = zlib
const { zstdCompressSync, zstdDecompressSync } = zlib
const ZSTD_MAGIC = 0xFD2FB528
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }
const GENERATION_LOG_RE = /^(session(?:\.v[1-9][0-9]*)?)\.jsonl(\.zstd)?$/
const ATTACHMENT_ID_RE = /"attachmentId"\s*:\s*"(sha256:[0-9a-f]{64})"/g
const ROUTE = '/api/session-manager-enhanced'
const MAX_IMPORT_BYTES = 1024 * 1024 * 1024
/** Session id -> { revision, title } from the last title read; titles are expensive. */
const TITLE_CACHE = new Map()

export const name = 'dsh-session-manager-enhanced'
export const inject = ['connection']

export const VERSION = (() => {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

// ---------------------------------------------------------------------------
// Path / format helpers (format-compatible with the JSONL session backend).
// ---------------------------------------------------------------------------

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

export function encodeLog(plaintext, compressed) {
  if (!compressed) return Buffer.from(plaintext, 'utf8')
  // The JSONL backend reads the first zstd frame alone to obtain the header, so
  // that frame may contain exactly one line. The remainder is one continuation
  // frame: decompression concatenates frames back into the same text.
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
  // Keep the header alone in the first frame: the JSONL backend reads that
  // frame by itself and rejects a log whose first frame carries more than the
  // header line. A legacy first frame that also carried body text is split.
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

function logCompressionOf(name) {
  return name.endsWith('.jsonl.zstd') ? 'zstd' : 'none'
}

// ---------------------------------------------------------------------------
// Service helpers.
// ---------------------------------------------------------------------------

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

const CLIENT_ERROR_STATUS = {
  'already-in-workspace': 409,
  'artifact-missing': 404,
  'backup-format-invalid': 400,
  'collision': 409,
  'import-invalid-package': 400,
  'import-target-invalid': 400,
  'no-cwd': 409,
  'session-id-required': 400,
  'session-not-found': 404,
  'session-running': 409,
  'target-invalid': 400,
  'target-not-dir': 400,
  'target-not-exists': 404,
  'target-required': 400,
  'unsafe-archive-member': 400,
  'nothing-selected': 400,
}

function errorStatus(code) {
  return CLIENT_ERROR_STATUS[code] || 500
}

function service(ctx, key) {
  return typeof ctx.get === 'function' ? ctx.get(key) : undefined
}

function persistenceOf(ctx) {
  const persistence = service(ctx, 'sessionPersistence')
  if (!persistence || typeof persistence.list !== 'function') {
    throw fail('persistence-unavailable', 'Session persistence service is unavailable')
  }
  return persistence
}

function registryOf(ctx) {
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry) throw fail('registry-unavailable', 'Workspace registry service is unavailable')
  return registry
}

function dshHomeDir() {
  const fromEnv = process.env.DSH_HOME
  return fromEnv && fromEnv.length > 0 ? resolve(fromEnv) : join(homedir(), '.dsh')
}

function sessionsRoot(ctx) {
  const persistence = ctx.get('sessionPersistence')
  const root = persistence && typeof persistence.root === 'string' ? persistence.root : undefined
  return root && root.length > 0 ? root : join(dshHomeDir(), 'sessions')
}

function localCompression(ctx) {
  const persistence = ctx.get('sessionPersistence')
  const compression = persistence && persistence.config && persistence.config.compression
  return compression === 'none' ? 'none' : 'zstd'
}

function isRunning(ctx, id) {
  const agents = service(ctx, 'agents')
  if (!agents || typeof agents.get !== 'function') return false
  const agent = agents.get(id)
  return Boolean(agent && agent.status === 'running')
}

function detachLive(ctx, id) {
  const agents = service(ctx, 'agents')
  if (agents && typeof agents.detachEntered === 'function') {
    try {
      const entry = agents.store && typeof agents.store.get === 'function' ? agents.store.get(id) : undefined
      if (entry !== undefined) agents.detachEntered(entry)
    } catch { /* best effort */ }
  }
  const sessions = service(ctx, 'sessions')
  if (!sessions) return
  try {
    const store = sessions.store
    const entry = store && typeof store.get === 'function' ? store.get(id) : undefined
    if (entry && typeof entry.detach === 'function') entry.detach()
  } catch { /* best effort */ }
}

function retargetProjectionCache(ctx, id, oldHeader, newCwd) {
  try {
    const cache = service(ctx, 'sessionProjectionCache')
    if (!cache || typeof cache.recordFor !== 'function' || typeof cache.put !== 'function') return
    const record = cache.recordFor(id, {
      formatVersion: oldHeader.version,
      createdAt: oldHeader.createdAt,
      cwd: oldHeader.cwd,
      isSeeded: Boolean(oldHeader.isSeeded),
      inheritedEventCount: 0,
    })
    if (record === undefined || record === null) return
    Promise.resolve(cache.put(id, { ...record.identity, cwd: newCwd }, record.rows)).catch(() => {})
  } catch { /* best effort */ }
}

async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

async function locateSession(ctx, id) {
  const persistence = persistenceOf(ctx)
  let snapshot
  try {
    snapshot = await persistence.stat(id)
  } catch {
    snapshot = undefined
  }
  if (!snapshot || !snapshot.header) throw fail('session-not-found', `No persisted session found: ${id}`)
  const logPath = snapshot.location && snapshot.location.kind === 'jsonl' ? snapshot.location.path : undefined
  if (typeof logPath !== 'string' || logPath.length === 0) throw fail('locate-failed', `Cannot locate the session log: ${id}`)
  return { header: snapshot.header, logPath, sizeBytes: snapshot.sizeBytes }
}

async function canonicalPath(target) {
  try {
    const resolved = await realpath(target)
    const info = await stat(resolved)
    if (!info.isDirectory()) throw fail('target-not-dir', `Not a directory: ${resolved}`)
    return resolved
  } catch (error) {
    if (error && error.code === 'target-not-dir') throw error
    if (error && error.code === 'ENOENT') throw fail('target-not-exists', `The destination does not exist: ${target}`)
    throw fail('target-invalid', `Cannot resolve the destination: ${target}`)
  }
}

async function resolveWorkspaceTarget(ctx, value) {
  if (typeof value !== 'string' || value.trim().length === 0) throw fail('target-required', 'A destination workspace is required')
  const registry = registryOf(ctx)
  let path = value.trim()
  const byId = typeof registry.get === 'function' ? registry.get(path) : undefined
  if (byId) path = byId.path
  const canonical = await canonicalPath(path)
  let entity = typeof registry.resolveByPath === 'function' ? await registry.resolveByPath(canonical) : undefined
  if (!entity && registry && typeof registry.create === 'function') {
    try {
      entity = await registry.create(canonical)
    } catch (error) {
      throw fail('target-register-failed', `Cannot register the destination as a workspace: ${error && error.message ? error.message : String(error)}`)
    }
  }
  return { canonical, entity }
}

function bucketsContaining(root, id) {
  return (async () => {
    const encoded = encodeSegment(id)
    const buckets = []
    let projects = []
    try {
      projects = await readdir(root, { withFileTypes: true })
    } catch {
      return buckets
    }
    for (const project of projects) {
      if (!project.isDirectory()) continue
      const dir = join(root, project.name, encoded)
      if (await exists(dir)) buckets.push(join(root, project.name))
    }
    return buckets
  })()
}

// ---------------------------------------------------------------------------
// Operations.
// ---------------------------------------------------------------------------

async function listSessions(ctx) {
  const persistence = persistenceOf(ctx)
  const registry = service(ctx, 'workspaceRegistry')
  const snapshots = await persistence.list()
  const archived = Array.isArray(registry && registry.archivedSessionIds) ? registry.archivedSessionIds : []
  const entities = []
  if (registry && registry.entities && typeof registry.entities.values === 'function') {
    for (const entity of registry.entities.values()) entities.push(entity)
  }
  const workspaces = entities.map(entity => ({
    id: entity.id,
    title: entity.title,
    path: entity.path,
    sessionCount: Array.isArray(entity.sessionIds) ? entity.sessionIds.length : undefined,
  }))
  const titles = await readSessionTitles(ctx, snapshots)
  const canonicalCache = new Map()
  const workspaceOf = async (cwd) => {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    let canonical = canonicalCache.get(cwd)
    if (canonical === undefined) {
      try { canonical = await realpath(cwd) } catch { canonical = cwd }
      canonicalCache.set(cwd, canonical)
    }
    return entities.find(entity => entity.path === canonical)
  }
  const sessions = []
  for (const snapshot of snapshots) {
    const header = snapshot.header || snapshot
    if (!header || typeof header.id !== 'string') continue
    const entity = await workspaceOf(header.cwd)
    sessions.push({
      id: header.id,
      title: titles.get(header.id) || null,
      cwd: header.cwd || null,
      createdAt: header.createdAt || 0,
      version: header.version,
      sizeBytes: snapshot.sizeBytes,
      formatStatus: snapshot.formatStatus,
      archived: archived.includes(header.id),
      running: isRunning(ctx, header.id),
      workspaceId: entity ? entity.id : undefined,
      workspaceTitle: entity ? entity.title : undefined,
    })
  }
  sessions.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  return { ok: true, version: VERSION, sessions, workspaces, archivedSessionIds: [...archived] }
}

/**
 * Fold the durable title of every listed session, reusing the last answer for
 * unchanged revisions (one read costs ~10 ms). Failures are best effort: a
 * session simply keeps the title-less presentation.
 */
async function readSessionTitles(ctx, snapshots) {
  const titles = new Map()
  const query = service(ctx, 'sessionQuery')
  if (!query || typeof query.readTitleSnapshots !== 'function') return titles
  const entries = []
  for (const snapshot of snapshots) {
    const header = snapshot && snapshot.header ? snapshot.header : snapshot
    const id = header && header.id
    if (typeof id !== 'string' || id.length === 0) continue
    entries.push({ id, revision: snapshot && snapshot.revision })
  }
  const stale = []
  for (const entry of entries) {
    const hit = TITLE_CACHE.get(entry.id)
    if (hit !== undefined && typeof hit.title === 'string' && hit.title.length > 0) titles.set(entry.id, hit.title)
    if (entry.revision === undefined || hit === undefined || hit.revision !== entry.revision) stale.push(entry.id)
  }
  if (stale.length > 0) {
    try {
      const results = await query.readTitleSnapshots(stale)
      const revisionById = new Map(entries.map(entry => [entry.id, entry.revision]))
      for (const result of results || []) {
        if (!result || typeof result.sessionId !== 'string' || result.status !== 'fulfilled') continue
        const value = result.value && result.value.title
        const title = value && typeof value.title === 'string' ? value.title : ''
        if (title.length > 0) titles.set(result.sessionId, title)
        TITLE_CACHE.set(result.sessionId, { revision: revisionById.get(result.sessionId), title })
      }
    } catch {
      // best effort
    }
  }
  const live = new Set(entries.map(entry => entry.id))
  for (const id of [...TITLE_CACHE.keys()]) if (!live.has(id)) TITLE_CACHE.delete(id)
  return titles
}

async function moveSessionFiles(oldLogPath, newCwd, id) {
  const logName = basename(oldLogPath)
  const oldDir = dirname(oldLogPath)
  const root = dirname(dirname(oldDir))
  const newDir = join(root, projectKey(newCwd), encodeSegment(id))
  const newLogPath = join(newDir, logName)
  const compressed = logName.endsWith('.zstd')
  if (newDir === oldDir) {
    // The log is already in the target bucket, but its header may still lack
    // `cwd` (an orphaned log) or disagree with the requested workspace.
    const current = await readFile(oldLogPath)
    const rewritten = rewriteHeader(current, { cwd: newCwd }, compressed)
    if (rewritten.equals(current)) return { moved: false, newLogPath }
    const samePlace = join(newDir, `.${logName}.move-${randomUUID().slice(0, 8)}.tmp`)
    await writeFile(samePlace, rewritten)
    await rm(oldLogPath, { force: true })
    await rename(samePlace, oldLogPath)
    return { moved: false, newLogPath }
  }
  if (await exists(newLogPath)) throw fail('collision', `A session folder already exists at the destination: ${newLogPath}`)
  const raw = await readFile(oldLogPath)
  const next = rewriteHeader(raw, { cwd: newCwd }, compressed)
  await mkdir(dirname(newDir), { recursive: true })
  try {
    await rename(oldDir, newDir)
  } catch (error) {
    if (!error || error.code !== 'EXDEV') throw error
    for (const entry of await readdir(oldDir, { withFileTypes: true })) {
      await cp(join(oldDir, entry.name), join(newDir, entry.name), { recursive: true, force: true })
    }
    await rm(oldDir, { recursive: true, force: true })
  }
  const tmp = join(newDir, `.${logName}.move-${randomUUID().slice(0, 8)}.tmp`)
  await writeFile(tmp, next)
  await rm(join(newDir, logName), { force: true })
  await rename(tmp, join(newDir, logName))
  return { moved: true, newLogPath }
}

async function updateRegistry(ctx, id, header, canonicalTarget, targetEntity) {
  const warnings = []
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry) return warnings
  const note = (stage, error) => warnings.push(`${stage}: ${error && error.message ? error.message : String(error)}`)
  try { registry.headers && registry.headers.set(id, header) } catch (error) { note('headers', error) }
  try { registry.sessionPaths && registry.sessionPaths.set(id, canonicalTarget) } catch (error) { note('sessionPaths', error) }
  // Attach before detaching: if accounting the new membership fails, the old
  // workspace keeps the session instead of both sides dropping it.
  if (targetEntity && typeof targetEntity.attachSession === 'function') {
    try { await targetEntity.attachSession(id) } catch (error) { note('attach', error) }
  }
  for (const entity of registry.entities ? registry.entities.values() : []) {
    if (entity.id === (targetEntity && targetEntity.id)) continue
    if (Array.isArray(entity.sessionIds) && !entity.sessionIds.includes(id)) continue
    try { await entity.detachSession(id) } catch (error) { note('detach', error) }
  }
  return warnings
}

async function moveOne(ctx, id, target) {
  if (typeof id !== 'string' || id.length === 0) throw fail('session-id-required', 'sessionId is required')
  if (isRunning(ctx, id)) throw fail('session-running', `Session is running and cannot be moved: ${id}`)
  const located = await locateSession(ctx, id)
  const header = located.header
  // A session may have no `cwd` (an old or orphaned log). It still has a home
  // bucket, so allow moving it into a workspace instead of making it
  // permanently unreachable in the manager.
  let oldCanonical
  if (typeof header.cwd === 'string' && header.cwd.length > 0) {
    try { oldCanonical = await realpath(header.cwd) } catch { oldCanonical = header.cwd }
  }
  const attachedToTarget = Boolean(target.entity
    && Array.isArray(target.entity.sessionIds)
    && target.entity.sessionIds.includes(id))
  if (oldCanonical === target.canonical && attachedToTarget) {
    throw fail('already-in-workspace', 'The session is already in that workspace')
  }
  if (!(await exists(located.logPath))) throw fail('artifact-missing', `The session log is missing: ${located.logPath}`)
  const result = await moveSessionFiles(located.logPath, target.canonical, id)
  detachLive(ctx, id)
  const nextHeader = { ...header, cwd: target.canonical }
  const warnings = await updateRegistry(ctx, id, nextHeader, target.canonical, target.entity)
  retargetProjectionCache(ctx, id, header, target.canonical)
  return { sessionId: id, moved: result.moved, from: oldCanonical, to: target.canonical, warnings: warnings.length > 0 ? warnings : undefined }
}

async function archiveOne(ctx, id, archived) {
  const registry = registryOf(ctx)
  if (isRunning(ctx, id)) throw fail('session-running', 'The session is running')
  await locateSession(ctx, id)
  if (archived) await registry.archiveSession(id)
  else await registry.unarchiveSession(id)
  return { sessionId: id, archived }
}

async function deleteOne(ctx, id) {
  if (isRunning(ctx, id)) throw fail('session-running', `Session is running and cannot be deleted: ${id}`)
  const located = await locateSession(ctx, id)
  const dir = dirname(located.logPath)
  detachLive(ctx, id)
  const registry = service(ctx, 'workspaceRegistry')
  try {
    if (registry && Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(id)) {
      await registry.unarchiveSession(id)
    }
  } catch { /* ignore */ }
  if (registry) {
    try { registry.headers && registry.headers.delete(id) } catch { /* ignore */ }
    try { registry.sessionPaths && registry.sessionPaths.delete(id) } catch { /* ignore */ }
    for (const entity of registry.entities ? registry.entities.values() : []) {
      try { entity.detachSession && entity.detachSession(id) } catch { /* ignore */ }
    }
  }
  await rm(dir, { recursive: true, force: true })
  return { sessionId: id, deleted: true }
}

async function runBatch(items, worker) {
  const results = []
  for (const item of items) {
    try {
      results.push({ id: item, ok: true, value: await worker(item) })
    } catch (error) {
      results.push({ id: item, ok: false, error: { code: error.code || 'failed', message: error.message || String(error) } })
    }
  }
  return results
}

// ---------------------------------------------------------------------------
// Archives.
// ---------------------------------------------------------------------------

function archiveEntries() {
  return Array.isArray(arguments[0]) ? arguments[0] : []
}

function attachmentStoreRoot() {
  return join(dshHomeDir(), 'attachments', 'v1')
}

function attachmentRelativePaths(hex) {
  const prefix = hex.slice(0, 2)
  return [`objects/${prefix}/${hex}`, `file-objects/${prefix}/${hex}`]
}

function collectAttachmentIds(raw) {
  const ids = new Set()
  const scan = (text) => {
    ATTACHMENT_ID_RE.lastIndex = 0
    let match
    while ((match = ATTACHMENT_ID_RE.exec(text)) !== null) ids.add(match[1])
  }
  if (raw.length >= 4 && raw.readUInt32LE(0) === ZSTD_MAGIC) {
    for (const frame of scanZstdFrames(raw).frames) {
      try { scan(zstdDecompressSync(raw.subarray(frame.start, frame.end)).toString('utf8')) } catch { /* torn frame */ }
    }
  } else {
    scan(raw.toString('utf8'))
  }
  return [...ids]
}

async function gatherFiles(dir, prefix) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name)
    const name = `${prefix}${entry.name}`
    if (entry.isDirectory()) out.push(...await gatherFiles(abs, `${name}/`))
    else if (entry.isFile()) out.push({ name, data: await readFile(abs) })
  }
  return out
}

async function buildExport(ctx, ids, format, drafts) {
  if (!Array.isArray(ids) || ids.length === 0) throw fail('nothing-selected', 'No session selected')
  if (format !== 'zip' && format !== 'targz') throw fail('backup-format-invalid', 'The format must be zip or targz')
  const registry = service(ctx, 'workspaceRegistry')
  const archived = Array.isArray(registry && registry.archivedSessionIds) ? registry.archivedSessionIds : []
  const members = []
  const seenAttachments = new Set()
  const manifests = []
  for (const id of ids) {
    if (isRunning(ctx, id)) throw fail('session-running', `Session is running and cannot be exported: ${id}`)
    const located = await locateSession(ctx, id)
    const header = located.header
    const sourceDir = dirname(located.logPath)
    const logName = basename(located.logPath)
    const folder = `sessions/${encodeSegment(id)}`
    const raw = await readFile(located.logPath)
    const attachments = collectAttachmentIds(raw)
    const included = []
    const missing = []
    for (const attachmentId of attachments) {
      const hex = attachmentId.slice('sha256:'.length)
      let found = false
      for (const rel of attachmentRelativePaths(hex)) {
        const abs = join(attachmentStoreRoot(), ...rel.split('/'))
        if (!(await exists(abs))) continue
        found = true
        if (!seenAttachments.has(rel)) {
          seenAttachments.add(rel)
          members.push({ name: `attachments/v1/${rel}`, data: await readFile(abs) })
        }
        included.push(rel)
        break
      }
      if (!found) missing.push(attachmentId)
    }
    const draftRaw = drafts && typeof drafts[id] === 'string' ? drafts[id] : undefined
    members.push({ name: `${folder}/draft.json`, data: Buffer.from(draftRaw ?? '', 'utf8') })
    const manifest = {
      schema: 1,
      kind: 'dsh-session-export',
      sessionId: id,
      title: undefined,
      version: header.version,
      createdAt: header.createdAt,
      cwd: header.cwd ?? null,
      parentSession: header.parentSession ?? null,
      agentPreset: header.agentPreset ?? null,
      origin: header.origin ?? null,
      isSeeded: Boolean(header.isSeeded),
      delegationDepth: header.delegationDepth ?? 0,
      archived: archived.includes(id),
      logName,
      attachments: included,
      missingAttachments: missing,
      draftName: draftRaw === undefined ? null : 'draft.json',
      exportedAt: new Date().toISOString(),
    }
    manifests.push(manifest)
    const files = await gatherFiles(sourceDir, `${folder}/`)
    for (const file of files) if (file.name !== `${folder}/${logName}`) members.push(file)
    if (!members.some(file => file.name === `${folder}/${logName}`)) {
      members.push({ name: `${folder}/${logName}`, data: raw })
    }
    members.push({ name: `${folder}/manifest.json`, data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') })
  }
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const base = ids.length === 1 ? encodeSegment(ids[0]) : `dsh-sessions-${stamp}`
  const filename = `${base}.${format === 'zip' ? 'zip' : 'tar.gz'}`
  return { filename, data: writeArchive(format, members) }
}

function safeMember(name) {
  if (typeof name !== 'string' || name.length === 0) return false
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false
  return !name.split(/[\\/]/).some(segment => segment === '..' || segment === '')
}

function findSessionPackages(entries) {
  const manifests = []
  for (const entry of entries) {
    if (!safeMember(entry.name)) continue
    if (entry.name === 'manifest.json' || entry.name.endsWith('/manifest.json')) {
      const base = entry.name.slice(0, entry.name.length - 'manifest.json'.length)
      manifests.push({ base, manifest: entry })
    }
  }
  const packages = []
  for (const { base, manifest } of manifests) {
    let parsed
    try { parsed = JSON.parse(manifest.data.toString('utf8')) } catch { continue }
    if (!parsed || typeof parsed !== 'object') continue
    const log = entries.find(entry => entry.name.startsWith(base) && GENERATION_LOG_RE.test(basename(entry.name)))
    packages.push({ base, manifest: parsed, log })
  }
  if (packages.length > 0) return packages
  for (const entry of entries) {
    if (!safeMember(entry.name)) continue
    if (GENERATION_LOG_RE.test(basename(entry.name))) {
      packages.push({ base: entry.name.slice(0, entry.name.length - basename(entry.name).length), manifest: undefined, log: entry })
    }
  }
  return packages
}

async function importArchive(ctx, buffer, targetValue) {
  const target = await resolveWorkspaceTarget(ctx, targetValue)
  const kind = buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50 ? 'zip' : (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b ? 'targz' : undefined)
  if (!kind) throw fail('import-invalid-package', 'Not a .zip or .tar.gz archive')
  const entries = readArchive(buffer)
  const packages = findSessionPackages(entries)
  if (packages.length === 0) throw fail('import-invalid-package', 'No session log or manifest found in the archive')
  const root = sessionsRoot(ctx)
  const compression = localCompression(ctx)
  const registry = service(ctx, 'workspaceRegistry')
  const restored = []
  const drafts = []
  const attachmentsRoot = attachmentStoreRoot()
  for (const entry of entries) {
    if (!entry.name.startsWith('attachments/v1/') || !safeMember(entry.name)) continue
    const rel = entry.name.slice('attachments/v1/'.length)
    if (!rel) continue
    const destination = join(attachmentsRoot, ...rel.split('/'))
    await mkdir(dirname(destination), { recursive: true })
    if (!(await exists(destination))) await writeFile(destination, entry.data)
  }
  for (const pkg of packages) {
    if (!pkg.log) continue
    const plaintext = decodeLog(pkg.log.data, pkg.log.name.endsWith('.zstd'))
    const newline = plaintext.indexOf('\n')
    if (newline === -1) continue
    const header = JSON.parse(plaintext.slice(0, newline))
    const body = plaintext.slice(newline)
    let id = typeof header.id === 'string' && header.id.length > 0 ? header.id : randomUUID()
    const buckets = await bucketsContaining(root, id)
    if (buckets.length > 0) id = randomUUID()
    const nextHeader = {
      ...header,
      id,
      cwd: target.canonical,
      isSeeded: header.isSeeded === undefined ? true : header.isSeeded,
    }
    const logName = sessionLogName(nextHeader.version, compression)
    const dir = join(root, projectKey(target.canonical), encodeSegment(id))
    await mkdir(dir, { recursive: true })
    const nextText = JSON.stringify(nextHeader) + body
    await writeFile(join(dir, logName), encodeLog(nextText, compression === 'zstd'))
    for (const sibling of entries) {
      if (!sibling.name.startsWith(pkg.base) || sibling.name === pkg.log.name) continue
      if (sibling.name.endsWith('/manifest.json') || sibling.name.endsWith('/draft.json')) continue
      const rel = sibling.name.slice(pkg.base.length)
      if (!rel || !safeMember(rel)) continue
      const destination = join(dir, ...rel.split('/'))
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, sibling.data)
    }
    try { registry.headers && registry.headers.set(id, nextHeader) } catch { /* ignore */ }
    try { registry.sessionPaths && registry.sessionPaths.set(id, target.canonical) } catch { /* ignore */ }
    if (target.entity && typeof target.entity.attachSession === 'function') {
      try {
        const attached = target.entity.attachSession(id)
        if (attached && typeof attached.catch === 'function') await attached.catch(() => {})
      } catch { /* accounting best effort */ }
    }
    const manifest = pkg.manifest || {}
    if (manifest.archived === true) {
      try { await registry.archiveSession(id) } catch { /* optional */ }
    }
    const draftName = manifest.draftName || (entries.some(item => item.name === `${pkg.base}draft.json`) ? 'draft.json' : undefined)
    if (draftName) {
      const draft = entries.find(item => item.name === `${pkg.base}${draftName}`)
      if (draft && draft.data.length > 0) drafts.push({ sessionId: id, raw: draft.data.toString('utf8') })
    }
    restored.push({ sessionId: id, cwd: target.canonical, logName, archived: manifest.archived === true })
  }
  if (restored.length === 0) throw fail('import-invalid-package', 'The archive contained no readable session')
  return { ok: true, sessions: restored, drafts }
}

// ---------------------------------------------------------------------------
// HTTP routes.
// ---------------------------------------------------------------------------

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function failureResponse(error) {
  const code = error && error.code ? error.code : 'internal-error'
  return jsonResponse({ ok: false, error: { code, message: error && error.message ? error.message : String(error) } }, errorStatus(code))
}

async function readJsonBody(request) {
  const text = await request.text()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw fail('invalid-body', 'The request body is not valid JSON')
  }
}

async function readBodyBuffer(request) {
  if (!request.body) return Buffer.alloc(0)
  const chunks = []
  let total = 0
  for await (const chunk of request.body) {
    const buffer = Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_IMPORT_BYTES) throw fail('import-too-large', 'The package exceeds the 1 GiB import limit')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

function handle(ctx, path, handler, options = {}) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: `${ROUTE}/${path}`,
    methods: ['POST'],
    requestBody: options.streaming ? 'streaming' : 'buffered',
    fetch: async (request) => {
      try {
        return await handler(request)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-session-manager-enhanced: ${request.url} failed: ${error?.message || error}`)
        return failureResponse(error)
      }
    },
  }), `dsh-session-manager-enhanced: ${path} route`)
}

export function apply(ctx) {
  ctx.effect(() => () => {}, 'dsh-session-manager-enhanced: host')
  handle(ctx, 'list', async () => jsonResponse(await listSessions(ctx)))
  handle(ctx, 'move', async (request) => {
    const body = await readJsonBody(request)
    const ids = Array.isArray(body.ids) ? body.ids : []
    if (ids.length === 0) throw fail('nothing-selected', 'No session selected')
    const target = await resolveWorkspaceTarget(ctx, body.targetPath)
    const results = await runBatch(ids, id => moveOne(ctx, id, target))
    return jsonResponse({ ok: true, target: target.canonical, results })
  })
  handle(ctx, 'archive', async (request) => {
    const body = await readJsonBody(request)
    const ids = Array.isArray(body.ids) ? body.ids : []
    if (ids.length === 0) throw fail('nothing-selected', 'No session selected')
    const archived = body.archived !== false
    const results = await runBatch(ids, id => archiveOne(ctx, id, archived))
    return jsonResponse({ ok: true, archived, results, archivedSessionIds: [...(service(ctx, 'workspaceRegistry')?.archivedSessionIds || [])] })
  })
  handle(ctx, 'delete', async (request) => {
    const body = await readJsonBody(request)
    const ids = Array.isArray(body.ids) ? body.ids : []
    if (ids.length === 0) throw fail('nothing-selected', 'No session selected')
    const results = await runBatch(ids, id => deleteOne(ctx, id))
    return jsonResponse({ ok: true, results })
  })
  handle(ctx, 'export', async (request) => {
    const body = await readJsonBody(request)
    const ids = Array.isArray(body.ids) ? body.ids : []
    const format = body.format === 'targz' ? 'targz' : 'zip'
    const { filename, data } = await buildExport(ctx, ids, format, body.drafts || {})
    return new Response(data, {
      status: 200,
      headers: {
        'content-type': format === 'zip' ? 'application/zip' : 'application/gzip',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'cache-control': 'no-store',
      },
    })
  })
  handle(ctx, 'import', async (request) => {
    const targetPath = new URL(request.url).searchParams.get('targetPath')
    const buffer = await readBodyBuffer(request)
    const result = await importArchive(ctx, buffer, targetPath)
    return jsonResponse(result)
  }, { streaming: true })
  handle(ctx, 'ping', async () => jsonResponse({ ok: true, version: VERSION }))
}
