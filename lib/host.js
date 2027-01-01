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
 *   POST /api/session-manager-enhanced/import  raw archive bytes (?targetPath=)     -> { ok, sessions, drafts, warnings }
 *   POST /api/session-manager-enhanced/reveal  { id }                               -> { ok, revealed, directory, file }
 */
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as zlib from 'node:zlib'
import { readArchive, writeArchive } from './archive.js'
import { archiveEnvelope, convertLogText, legacyWorkspaceModel, modernWorkspaceModel } from './compat.js'
import { effectivePresetOf, mergeLogs, resolvePresetId, sessionTimeRange, timeRangesOverlap } from './merge.js'
import { buildTranscript, planUndo } from './conversation.js'
import { getStartupRepairReport } from './startup-repair.js'
import { getStartupSessionStorageRepairReport } from './session-storage-repair.js'
import { stopLiveSession } from './session-stop.js'
import {
  GENERATION_LOG_RE,
  ZSTD_MAGIC,
  decodeLog,
  encodeSegment,
  encodeLog,
  logCompressionOf,
  projectKey,
  readLogHeader,
  rewriteHeader,
  scanZstdFrames,
  sessionLogName,
} from './log-format.js'
import {
  appendLog,
  clearPendingPreferences,
  configFile,
  listOneDriveFolders,
  locatePendingDeletionArchive,
  readPendingPreferences,
  readConfig,
  runBackup,
  runRestore,
  saveLocalPreferencesFromView,
  storeToken,
  syncStatus,
  testConnection,
  writePendingPreferences,
  writeConfig as writeSyncConfig,
} from './sync.js'

// Re-exported for the host test-suite, which exercises the log codec through
// this module; the implementation lives in log-format.js so sync can share it.
export { decodeLog, encodeLog, encodeSegment, projectKey, rewriteHeader, scanZstdFrames, sessionLogName }

const { zstdDecompressSync } = zlib
const ATTACHMENT_ID_RE = /"attachmentId"\s*:\s*"(sha256:[0-9a-f]{64})"/g
const ROUTE = '/api/session-manager-enhanced'
const MAX_IMPORT_BYTES = 1024 * 1024 * 1024
/** Session id -> { revision, title } from the last title read; titles are expensive. */
const TITLE_CACHE = new Map()
/** Subagent context id -> { revision, stamp, info } from its durable descriptor. */
const SUBAGENT_CACHE = new Map()
/** Session id -> { stamp, preset } from the last effective-preset scan. */
const PRESET_CACHE = new Map()
/** Session id -> { stamp, available, targetTurn } from the last undo checkpoint scan. */
const UNDO_CACHE = new Map()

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
  'backend-unsupported': 501,
  'collision': 409,
  'context-move-failed': 500,
  'delete-busy': 409,
  'delete-failed': 500,
  'delete-unsupported': 501,
  'import-invalid-package': 400,
  'import-target-invalid': 400,
  'merge-invalid-request': 400,
  'merge-invalid-log': 400,
  'merge-preset-invalid': 400,
  'merge-subagent-missing': 400,
  'merge-write-failed': 500,
  'no-cwd': 409,
  'session-id-required': 400,
  'session-not-found': 404,
  'session-running': 409,
  'session-active': 409,
  'stop-confirm-required': 400,
  'stop-timeout': 409,
  'stop-busy': 409,
  'stop-unsupported': 501,
  'stop-failed': 500,
  'subagent-context': 409,
  'session-held': 409,
  'undo-confirm-required': 400,
  'undo-unavailable': 409,
  'undo-conflict': 409,
  'undo-write-failed': 500,
  'log-invalid': 409,
  'import-id-conflict': 409,
  'sessions-dir-invalid': 409,
  'sessions-dir-missing': 409,
  'sessions-dir-unreadable': 409,
  'sessions-empty': 409,
  'cache-dir-invalid': 409,
  'cache-dir-unreadable': 500,
  'target-invalid': 400,
  'target-ambiguous': 409,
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

function dshFamilyOf(ctx) {
  return isModernRegistry(service(ctx, 'workspaceRegistry')) ? 'modern' : 'legacy'
}

function owningWorkspaceEntityFor(ctx, id, cwd) {
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry) return undefined
  const entities = registryEntities(registry)
  const direct = entities.find(entity => workspaceAccountsSession(entity, id))
  if (direct) return direct
  if (!isModernRegistry(registry) && typeof cwd === 'string' && cwd.length > 0) {
    const wanted = comparableDirectory(cwd)
    return entities.find(entity => comparableDirectory(workspaceMainDirectory(registry, entity)) === wanted)
  }
  return undefined
}

// Portable modern (DSH 0.4) workspace model for exports. A legacy workspace is
// represented as a single saved environment with one directory resource.
function workspaceArchiveModel(ctx, entity) {
  if (!entity) return null
  const registry = service(ctx, 'workspaceRegistry')
  const dirs = workspaceDirectories(registry, entity)
  if (dirs.length === 0) return null
  // The workspace model describes where the exported sessions belong. It
  // deliberately omits the workspace's session id list: a single-session
  // export must not disclose unrelated sessions that were not selected.
  if (isModernRegistry(registry)) {
    const environmentId = typeof entity.defaultEnvironmentId === 'string' ? entity.defaultEnvironmentId : null
    let resources = []
    try {
      const environments = registry && registry.environments
      const environment = environments && typeof environments.get === 'function' && environmentId ? environments.get(environmentId) : undefined
      if (environment && Array.isArray(environment.resources)) {
        resources = environment.resources
          .filter(item => item && item.kind === 'dir' && typeof item.path === 'string' && item.path.length > 0)
          .map(item => ({ kind: 'dir', path: item.path }))
      }
    } catch { /* fall back to the directories resolved above */ }
    if (resources.length === 0) resources = dirs.map(path => ({ kind: 'dir', path }))
    return modernWorkspaceModel({ id: entity.id, title: entity.title, environmentId: environmentId || undefined, resources })
  }
  return legacyWorkspaceModel({ id: entity.id, title: entity.title, path: dirs[0] })
}

// ---------------------------------------------------------------------------
// Backend and workspace compatibility (DSH 0.3.x and 0.4.x-alpha).
// ---------------------------------------------------------------------------

// DSH 0.3 workspaces expose their directory as `entity.path`. DSH 0.4 moves
// directories into environment records and exposes `entity.accounts(id)` for
// durable accounting. Read both forms through these helpers only.
function registryEntities(registry) {
  if (!registry) return []
  try {
    if (typeof registry.list === 'function') {
      const listed = registry.list()
      if (Array.isArray(listed)) return listed
    }
  } catch { /* fall back to the entity map */ }
  try {
    if (registry.entities && typeof registry.entities.values === 'function') return [...registry.entities.values()]
  } catch { /* no readable entities */ }
  return []
}

function isModernWorkspace(entity) {
  return Boolean(entity && typeof entity.accounts === 'function')
}

function isModernRegistry(registry) {
  if (!registry) return false
  try { if (registry.environments && typeof registry.environments.mainDirectory === 'function') return true } catch { /* ignore */ }
  return registryEntities(registry).some(entity => isModernWorkspace(entity) || typeof entity.defaultEnvironmentId === 'string')
}

function workspaceEntityById(registry, requested) {
  if (typeof requested !== 'string' || requested.length === 0) return undefined
  for (const entity of registryEntities(registry)) {
    if (entity && entity.id === requested) return entity
  }
  try {
    const direct = registry && typeof registry.get === 'function' ? registry.get(requested) : undefined
    if (direct && direct.id === requested) return direct
  } catch { /* unknown workspace id */ }
  return undefined
}

// All local directories a workspace owns; DSH 0.4 allows several in its
// default environment. Prefer the live environment resources over any legacy
// `path`: 0.4 workspaces have no `path`, and a hybrid/test object's stale path
// must not hide directories that were added to or changed in the environment.
function workspaceDirectories(registry, entity) {
  if (!entity) return []
  const environments = registry && registry.environments
  const id = typeof entity.defaultEnvironmentId === 'string' ? entity.defaultEnvironmentId : ''
  if (environments && id.length > 0) {
    try {
      if (typeof environments.get === 'function') {
        const environment = environments.get(id)
        const resources = environment && Array.isArray(environment.resources) ? environment.resources : []
        const dirs = resources
          .filter(item => item && item.kind === 'dir' && typeof item.path === 'string' && item.path.length > 0)
          .map(item => item.path)
        if (dirs.length > 0) return dirs
      }
    } catch { /* fall through to the main directory accessor */ }
    try {
      if (typeof environments.mainDirectory === 'function') {
        const main = environments.mainDirectory(id)
        if (typeof main === 'string' && main.length > 0) return [main]
      }
    } catch { /* unknown environment */ }
    // The workspace names an environment but it exposes no readable directory.
    // Do not silently fall back to a stale legacy `path` for a 0.4 workspace.
    return []
  }
  if (typeof entity.path === 'string' && entity.path.length > 0) return [entity.path]
  return []
}

function workspaceMainDirectory(registry, entity) {
  const dirs = workspaceDirectories(registry, entity)
  return dirs.length > 0 ? dirs[0] : undefined
}

// The 0.4 JSONL backend reports `capabilities().delete === true`; SQLite
// reports false and keeps no per-session JSONL files. The 0.3 JSONL backend
// has no `capabilities()`. File-based features only run on JSONL.
function persistenceBackendKind(ctx) {
  const persistence = service(ctx, 'sessionPersistence')
  if (!persistence) return 'unavailable'
  try {
    if (typeof persistence.capabilities === 'function') {
      const capabilities = persistence.capabilities()
      if (capabilities && capabilities.delete !== true) return 'non-jsonl'
    }
  } catch { /* legacy backends have no capabilities */ }
  try {
    if (persistence.constructor && /sqlite/i.test(String(persistence.constructor.name || ''))) return 'non-jsonl'
  } catch { /* ignore */ }
  try {
    const root = typeof persistence.root === 'string' && persistence.root.length > 0 ? persistence.root : join(dshHomeDir(), 'sessions')
    if (existsSync(join(root, '.segments', 'sessions.sqlite'))) return 'non-jsonl'
  } catch { /* ignore probe failures */ }
  return 'jsonl'
}

function requireJsonlBackend(ctx) {
  if (persistenceBackendKind(ctx) !== 'jsonl') {
    throw fail('backend-unsupported', 'This prerelease supports the JSONL session backend only. A non-JSONL backend (for example SQLite) is active, so no session files were changed.')
  }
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

/**
 * Whether this DSH process still holds a live Agent or a published Session
 * for the id. An idle live session is not "running" but can keep its
 * persistence writer open, so deletion still needs an explicit release.
 */
function isLive(ctx, id) {
  const agents = service(ctx, 'agents')
  if (agents && typeof agents.get === 'function') {
    try {
      if (agents.get(id)) return true
    } catch { /* registry unavailable */ }
  }
  const sessions = service(ctx, 'sessions')
  if (sessions && typeof sessions.get === 'function') {
    try {
      if (sessions.get(id)) return true
    } catch { /* session store unavailable */ }
  }
  return false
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

/**
 * Explicitly stop one ordinary live Session at the user's confirmed request.
 * A dependent subagent/side context follows its parent's lifecycle and must
 * not be detached on its own.
 */
async function stopOne(ctx, id) {
  if (typeof id !== 'string' || id.length === 0) throw fail('session-id-required', 'sessionId is required')
  const located = await locateSession(ctx, id)
  const header = located.header || {}
  if (header.origin === 'subagent' || header.origin === 'side') {
    throw fail('subagent-context', 'This is a subagent or side context of its parent session; stop the parent session instead')
  }
  // Detaching the live Session emits session/disposed, and DSH turns that into
  // api-session/removed for the sidebar. The log is still on disk, so without a
  // cold re-announcement the row animates out and only returns after a page
  // refresh. Capture its summary while attached, then publish the same record
  // as cold (no Agent, not running) once the writer has been released.
  const sessions = service(ctx, 'sessions')
  const controller = service(ctx, 'sessionController')
  const listState = controller && controller.listState
  let attachedSummary = null
  try {
    const attached = sessions && typeof sessions.get === 'function' ? sessions.get(id) : undefined
    if (attached && listState && typeof listState.summaryFor === 'function') attachedSummary = listState.summaryFor(attached)
  } catch { /* compatibility: hosts without listState keep the previous behaviour */ }
  const result = await stopLiveSession(ctx, id)
  if (attachedSummary && typeof ctx.emit === 'function') {
    try {
      ctx.emit('api-session/added', { ...attachedSummary, agentAvailable: false, running: false, formatStatus: 'current' })
      result.sidebarRestored = true
    } catch (error) {
      result.warnings = [...(Array.isArray(result.warnings) ? result.warnings : []), `restore sidebar summary: ${error && error.message ? error.message : String(error)}`]
    }
  }
  return result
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

// The projection cache is a derived fold shortcut with one JSON file per
// session. Cleanup is deliberately narrow: it compares the cache directory
// with real session directories and unlinks only orphan *.json files that sit
// directly in the cache directory. It never touches session logs, session
// directories, the cache table, or any non-.json entry.
function projectionCacheRoot() {
  return join(dshHomeDir(), 'storages', 'session_projcache', 'sessions')
}

function isProjectionCacheFile(name) {
  return typeof name === 'string'
    && name.length > 5
    && name.endsWith('.json')
    && name === basename(name)
}

function snapshotHeader(snapshot) {
  return snapshot && snapshot.header ? snapshot.header : snapshot
}

// Collect the ids of real session directories. Sessions live one level below
// a workspace bucket (sessions/<bucket>/<id>), with a flat layout also
// recognised. A missing, unreadable, empty or non-directory sessions root
// throws before anything can be removed.
async function sessionDirectoryIds(ctx, snapshots) {
  const root = sessionsRoot(ctx)
  let rootInfo
  try {
    rootInfo = await lstat(root)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw fail('sessions-dir-missing', `Session directory does not exist: ${root}`)
    }
    throw fail('sessions-dir-unreadable', `Cannot read session directory: ${root}`)
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw fail('sessions-dir-invalid', `Session directory is not a plain directory: ${root}`)
  }
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    throw fail('sessions-dir-unreadable', `Cannot read session directory: ${root}`)
  }
  const sessionIds = new Set()
  const protectedIds = new Set()
  let directoryCount = 0
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    directoryCount += 1
    // A flat session directory is protected too, even if its name does not
    // match the UUID-shaped pattern below.
    protectedIds.add(entry.name)
    let children
    try {
      children = await readdir(join(root, entry.name), { withFileTypes: true })
    } catch {
      throw fail('sessions-dir-unreadable', `Cannot read workspace directory: ${join(root, entry.name)}`)
    }
    for (const child of children) {
      if (!child.isDirectory()) continue
      directoryCount += 1
      protectedIds.add(child.name)
      sessionIds.add(child.name)
    }
  }
  if (directoryCount === 0) {
    throw fail('sessions-empty', 'The session directory is empty; cache cleanup was not performed')
  }
  if (sessionIds.size === 0) {
    // Flat layout: sessions directly under the sessions root.
    for (const entry of entries) {
      if (entry.isDirectory() && /^(?:session-)?[0-9a-f-]{36}$/i.test(entry.name)) sessionIds.add(entry.name)
    }
  }
  if (sessionIds.size === 0) {
    throw fail('sessions-empty', 'No session directories were found; cache cleanup was not performed')
  }
  for (const snapshot of snapshots || []) {
    const header = snapshotHeader(snapshot)
    if (header && typeof header.id === 'string' && header.id.length > 0) protectedIds.add(header.id)
  }
  return { sessionsDir: root, sessionIds, protectedIds }
}

async function scanProjectionCache(ctx, snapshots) {
  const dir = projectionCacheRoot()
  let cacheInfo
  try {
    cacheInfo = await lstat(dir)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      const scan = await sessionDirectoryIds(ctx, snapshots)
      return {
        info: {
          dir,
          sessionsDir: scan.sessionsDir,
          available: true,
          sessionCount: scan.sessionIds.size,
          fileCount: 0,
          orphanCount: 0,
          keptCount: 0,
          skippedCount: 0,
        },
        orphans: [],
        dir,
        skippedCount: 0,
      }
    }
    throw fail('cache-dir-unreadable', `Cannot read cache directory: ${dir}`)
  }
  if (!cacheInfo.isDirectory() || cacheInfo.isSymbolicLink()) {
    throw fail('cache-dir-invalid', `Cache path is not a plain directory: ${dir}`)
  }
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    throw fail('cache-dir-unreadable', `Cannot read cache directory: ${dir}`)
  }
  const scan = await sessionDirectoryIds(ctx, snapshots)
  const orphans = []
  let fileCount = 0
  let skippedCount = 0
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !isProjectionCacheFile(entry.name)) {
      skippedCount += 1
      continue
    }
    fileCount += 1
    const id = entry.name.slice(0, -5)
    if (!scan.protectedIds.has(id)) orphans.push(entry.name)
  }
  return {
    info: {
      dir,
      sessionsDir: scan.sessionsDir,
      available: true,
      sessionCount: scan.sessionIds.size,
      fileCount,
      orphanCount: orphans.length,
      keptCount: fileCount - orphans.length,
      skippedCount,
    },
    orphans,
    dir,
    skippedCount,
  }
}

function publicProjectionCacheInfo(info) {
  return info
}

function cacheScanError(error) {
  return {
    dir: projectionCacheRoot(),
    available: false,
    sessionCount: 0,
    fileCount: 0,
    orphanCount: 0,
    keptCount: 0,
    skippedCount: 0,
    error: error && error.message ? error.message : String(error),
  }
}

async function cleanProjectionCache(ctx) {
  const persistence = persistenceOf(ctx)
  const snapshots = await persistence.list()
  // The scan validates both directories before any unlink is attempted.
  const scan = await scanProjectionCache(ctx, snapshots)
  const removed = []
  const failed = []
  for (const name of scan.orphans) {
    // Re-check every target immediately before unlinking: it must be a plain
    // .json file directly inside the cache directory.
    if (!isProjectionCacheFile(name) || basename(name) !== name) continue
    const target = join(scan.dir, name)
    if (dirname(target) !== scan.dir) continue
    try {
      const info = await lstat(target)
      if (!info.isFile() || info.isSymbolicLink()) continue
      await unlink(target)
      removed.push(name)
    } catch (error) {
      if (error && error.code === 'ENOENT') continue
      failed.push({ name, message: error && error.message ? error.message : String(error) })
    }
  }
  let cache
  try {
    cache = (await scanProjectionCache(ctx, snapshots)).info
  } catch (error) {
    cache = cacheScanError(error)
  }
  return {
    ok: failed.length === 0,
    removed: removed.length,
    removedFiles: removed.length,
    failed,
    cache,
  }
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

function revealCommand(logPath, platform = process.platform) {
  const absolute = resolve(logPath)
  if (platform === 'win32') return { command: 'explorer.exe', args: ['/select,', absolute] }
  if (platform === 'darwin') return { command: 'open', args: ['-R', absolute] }
  return { command: 'xdg-open', args: [dirname(absolute)] }
}

/**
 * Ask the operating system's file manager to reveal one already-located log.
 * The caller supplies only a session id; the executable and arguments never
 * come from request data. Waiting for `spawn` distinguishes a launcher that
 * could not start from a file manager that opened successfully.
 */
function launchReveal(logPath, options = {}) {
  const spec = revealCommand(logPath, options.platform || process.platform)
  const launch = options.spawnImpl || spawn
  return new Promise((resolvePromise, rejectPromise) => {
    let child
    try {
      child = launch(spec.command, spec.args, { detached: true, stdio: 'ignore', windowsHide: false })
    } catch (error) {
      rejectPromise(fail('reveal-failed', `Cannot open the file location: ${error && error.message ? error.message : String(error)}`))
      return
    }
    let settled = false
    const finish = error => {
      if (settled) return
      settled = true
      if (error) {
        rejectPromise(fail('reveal-failed', `Cannot open the file location: ${error && error.message ? error.message : String(error)}`))
        return
      }
      try { if (child && typeof child.unref === 'function') child.unref() } catch { /* detached launcher */ }
      resolvePromise(spec)
    }
    if (child && typeof child.once === 'function') {
      child.once('error', finish)
      child.once('spawn', () => finish())
    } else {
      finish()
    }
  })
}

async function revealSessionFile(ctx, body, options = {}) {
  const id = body && typeof body.id === 'string' ? body.id.trim() : ''
  if (!id) throw fail('session-id-required', 'sessionId is required')
  const located = await locateSession(ctx, id)
  const logPath = resolve(located.logPath)
  if (!existsSync(logPath)) throw fail('session-file-missing', `The session log no longer exists on disk: ${id}`)
  await launchReveal(logPath, options)
  return {
    ok: true,
    revealed: true,
    sessionId: id,
    file: basename(logPath),
    directory: dirname(logPath),
  }
}

/**
 * Reveal the local backup archive for one pending locally-deleted main
 * session. The request may contain only the session id; the archive must be
 * a real pending tombstone in the configured sync index and a regular file
 * inside that repository. The host never opens session data through this API.
 */
async function revealBackupArchiveFile(body, options = {}) {
  const id = body && typeof body.id === 'string' ? body.id.trim() : ''
  if (!id) throw fail('session-id-required', 'sessionId is required')
  const located = await locatePendingDeletionArchive(id, {
    config: options.config,
    configFile: options.configFile,
    env: options.env,
  })
  await launchReveal(located.filePath, options)
  return {
    ok: true,
    revealed: true,
    sessionId: id,
    provider: located.provider,
    file: basename(located.filePath),
    directory: dirname(located.filePath),
  }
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

async function resolveWorkspaceTarget(ctx, value, options = {}) {
  const requested = typeof value === 'string' ? value.trim() : ''
  const requestedWorkspaceId = typeof options.workspaceId === 'string' && options.workspaceId.trim().length > 0 ? options.workspaceId.trim() : ''
  if (requested.length === 0 && requestedWorkspaceId.length === 0) throw fail('target-required', 'A destination workspace is required')
  const registry = registryOf(ctx)
  const directoryOfEntity = async (entity, rawDirectory) => {
    const dirs = workspaceDirectories(registry, entity)
    if (dirs.length === 0) throw fail('target-invalid', `Cannot resolve a directory for the selected workspace: ${entity && entity.id ? entity.id : String(rawDirectory)}`)
    if (typeof rawDirectory !== 'string' || rawDirectory.length === 0) {
      const main = workspaceMainDirectory(registry, entity)
      if (typeof main !== 'string' || main.length === 0) throw fail('target-invalid', `Cannot resolve a directory for the selected workspace: ${entity.id}`)
      return await canonicalPath(main)
    }
    const canonical = await canonicalPath(rawDirectory)
    for (const dir of dirs) {
      let resolved
      try { resolved = await realpath(dir) } catch { resolved = dir }
      if (comparableDirectory(resolved) === comparableDirectory(canonical)) return canonical
    }
    throw fail('target-invalid', `The directory ${rawDirectory} is not part of the selected workspace: ${entity.id}`)
  }

  if (requestedWorkspaceId) {
    const entity = workspaceEntityById(registry, requestedWorkspaceId)
    if (!entity) throw fail('target-invalid', `Unknown destination workspace: ${requestedWorkspaceId}`)
    return { canonical: await directoryOfEntity(entity, requested), entity }
  }

  // A bare workspace id remains supported for existing API callers; it uses
  // the workspace's current main directory.
  const explicitEntity = workspaceEntityById(registry, requested)
  if (explicitEntity) {
    return { canonical: await directoryOfEntity(explicitEntity, ''), entity: explicitEntity }
  }

  const canonical = await canonicalPath(requested)
  const matches = []
  for (const candidate of registryEntities(registry)) {
    for (const dir of workspaceDirectories(registry, candidate)) {
      let resolved
      try { resolved = await realpath(dir) } catch { resolved = dir }
      if (comparableDirectory(resolved) === comparableDirectory(canonical)) {
        if (!matches.some(item => item.id === candidate.id)) matches.push(candidate)
        break
      }
    }
  }
  if (matches.length === 1) return { canonical, entity: matches[0] }
  if (matches.length > 1) {
    if (options.strictAmbiguity !== true) return { canonical, entity: matches[0] }
    throw fail('target-ambiguous', `The directory ${canonical} belongs to more than one workspace; select the destination workspace explicitly`)
  }
  let entity
  if (registry && typeof registry.resolveByPath === 'function') {
    try { entity = await registry.resolveByPath(canonical) } catch { entity = undefined }
  }
  if (!entity && registry && typeof registry.create === 'function') {
    try {
      entity = await registry.create(canonical)
    } catch (error) {
      throw fail('target-register-failed', `Cannot register the destination as a workspace: ${error && error.message ? error.message : String(error)}`)
    }
  }
  return { canonical, entity }
}

function recordedWorkspaceTitle(value) {
  if (typeof value !== 'string') return ''
  const title = value.trim()
  return title.length === 0 || title === '未关联工作区' ? '' : title
}

function workspacesAtDirectory(registry, canonical) {
  const wanted = comparableDirectory(canonical)
  const candidates = []
  for (const entity of registryEntities(registry)) {
    if (workspaceDirectories(registry, entity).some(dir => comparableDirectory(dir) === wanted)) candidates.push(entity)
  }
  return candidates
}

// Resolve a recorded workspace among the owners of one directory. Returns
// `ambiguous` separately so callers never treat two equally likely recorded
// workspaces as "missing" and create a third one. A manifest without identity
// keeps the old path-only behavior of using the first owner.
function matchWorkspaceAtDirectory(registry, canonical, hints = {}) {
  const candidates = workspacesAtDirectory(registry, canonical)
  const requestedId = typeof hints.workspaceId === 'string' && hints.workspaceId.trim().length > 0 ? hints.workspaceId.trim() : ''
  const requestedTitle = recordedWorkspaceTitle(hints.title)
  if (requestedId) {
    const byId = candidates.find(entity => entity.id === requestedId)
    if (byId) return { entity: byId, candidates, ambiguous: false }
  }
  if (requestedTitle) {
    const exact = candidates.filter(entity => recordedWorkspaceTitle(entity.title) === requestedTitle)
    if (exact.length === 1) return { entity: exact[0], candidates, ambiguous: false }
    if (exact.length > 1) return { entity: undefined, candidates, ambiguous: true }
    const wanted = requestedTitle.toLowerCase()
    const loose = candidates.filter(entity => recordedWorkspaceTitle(entity.title).toLowerCase() === wanted)
    if (loose.length === 1) return { entity: loose[0], candidates, ambiguous: false }
    if (loose.length > 1) return { entity: undefined, candidates, ambiguous: true }
    return { entity: undefined, candidates, ambiguous: false }
  }
  if (requestedId) return { entity: undefined, candidates, ambiguous: false }
  return { entity: candidates.length > 0 ? candidates[0] : undefined, candidates, ambiguous: false }
}

// DSH 0.4's registry.create(path) returns an existing workspace when `path` is
// already a main directory, ignoring the requested title. That must not rename
// or receive sessions from a different workspace recorded by a backup. Since
// environments.setResources allows several workspaces to share directories,
// create a genuinely new workspace at a private staging directory, point its
// default environment at the recorded directory, then remove the empty staging
// directory. Roll back the new workspace if any step fails. Existing owners
// are never renamed, re-resourced or attached to.
async function createRestoredWorkspace(registry, canonical, title, options = {}) {
  const owners = Array.isArray(options.owners) ? options.owners : []
  const modern = isModernRegistry(registry)
  const desiredTitle = recordedWorkspaceTitle(title) || basename(canonical) || canonical
  const existingIds = new Set(registryEntities(registry).map(entity => entity && entity.id).filter(Boolean))
  let staging = null
  let entity = null
  const createAt = async targetPath => {
    if (!registry || typeof registry.create !== 'function') {
      throw fail('target-register-failed', 'The workspace registry cannot create a workspace')
    }
    const created = await registry.create(targetPath, desiredTitle)
    if (!created || typeof created.id !== 'string' || created.id.length === 0 || existingIds.has(created.id)) {
      throw fail('target-ambiguous', `No separate workspace "${desiredTitle}" could be created; the directory is already owned by another workspace`)
    }
    return created
  }
  try {
    if (modern && owners.length > 0) {
      if (!registry.environments || typeof registry.environments.setResources !== 'function') {
        throw fail('target-ambiguous', `The workspace "${desiredTitle}" is missing locally and this DSH version cannot add a second workspace at ${canonical}`)
      }
      try {
        staging = await mkdtemp(join(tmpdir(), 'dsme-restore-workspace-'))
      } catch (error) {
        throw fail('target-register-failed', `Cannot prepare a separate workspace for "${desiredTitle}": ${errorMessageOf(error)}`)
      }
      entity = await createAt(staging)
      const environmentId = typeof entity.defaultEnvironmentId === 'string' ? entity.defaultEnvironmentId : ''
      if (environmentId.length === 0) {
        throw fail('target-register-failed', `The new workspace "${desiredTitle}" has no default environment`)
      }
      if (entity.title !== desiredTitle && typeof entity.setTitle === 'function') await entity.setTitle(desiredTitle)
      if (entity.title !== desiredTitle) {
        throw fail('target-register-failed', `Cannot name the restored workspace "${desiredTitle}"`)
      }
      await registry.environments.setResources(environmentId, [{ kind: 'dir', path: canonical }])
      const directories = workspaceDirectories(registry, entity)
      if (!directories.some(dir => comparableDirectory(dir) === comparableDirectory(canonical))) {
        throw fail('target-register-failed', `The restored workspace "${desiredTitle}" did not adopt ${canonical}`)
      }
      return entity
    }
    if (!modern && owners.length > 0) {
      throw fail('target-ambiguous', `The workspace "${desiredTitle}" is missing locally, and DSH 0.3 cannot create another workspace at ${canonical}`)
    }
    entity = await createAt(canonical)
    if (entity.title !== desiredTitle && typeof entity.setTitle === 'function') await entity.setTitle(desiredTitle)
    const directories = workspaceDirectories(registry, entity)
    if (!directories.some(dir => comparableDirectory(dir) === comparableDirectory(canonical))) {
      throw fail('target-register-failed', `The restored workspace "${desiredTitle}" did not adopt ${canonical}`)
    }
    return entity
  } catch (error) {
    if (entity && typeof registry.delete === 'function') {
      try { await registry.delete(entity.id) } catch { /* preserve the original failure */ }
    }
    if (error && (error.code === 'target-ambiguous' || error.code === 'target-register-failed')) throw error
    throw fail('target-register-failed', `Cannot register the restored workspace "${desiredTitle}" at ${canonical}: ${errorMessageOf(error)}`)
  } finally {
    if (staging) {
      try { await rm(staging, { recursive: true, force: true }) } catch { /* an empty temporary directory is harmless */ }
    }
  }
}

// Restore targets carry the workspace identity recorded in the backup. A path
// alone is ambiguous when several workspaces share a main directory, so match
// the recorded workspace id first, then its title among the owners of that
// directory. Never silently fall back to an unrelated workspace that happens
// to be first in registry order.
async function resolveRecordedWorkspaceTarget(ctx, value, options = {}) {
  const requested = typeof value === 'string' ? value.trim() : ''
  if (requested.length === 0) throw fail('target-required', 'A destination workspace is required')
  const registry = registryOf(ctx)
  const canonical = await canonicalPath(requested)
  const requestedId = typeof options.recordedWorkspaceId === 'string' && options.recordedWorkspaceId.trim().length > 0
    ? options.recordedWorkspaceId.trim()
    : ''
  const requestedTitle = recordedWorkspaceTitle(options.recordedWorkspaceTitle)
  const match = matchWorkspaceAtDirectory(registry, canonical, { workspaceId: requestedId, title: requestedTitle })
  if (match.entity) return { canonical, entity: match.entity }
  if (match.ambiguous) {
    throw fail('target-ambiguous', `Several local workspaces match the recorded workspace "${requestedTitle}" at ${canonical}; cannot tell where the backup belonged`)
  }
  if (!requestedTitle && requestedId && match.candidates.length > 0) {
    throw fail('target-ambiguous', `The recorded workspace id "${requestedId}" is not present locally, ${canonical} belongs to another workspace, and the backup carries no workspace title to identify or create it`)
  }
  let entity
  try {
    entity = await createRestoredWorkspace(registry, canonical, requestedTitle, { owners: match.candidates })
  } catch (error) {
    if (error && (error.code === 'target-ambiguous' || error.code === 'target-register-failed')) throw error
    throw fail('target-register-failed', `Cannot register the destination as a workspace: ${errorMessageOf(error)}`)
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
  const entities = registryEntities(registry)
  const modernRegistry = isModernRegistry(registry)
  const workspaces = entities.map(entity => {
    const dirs = workspaceDirectories(registry, entity)
    const row = {
      id: entity.id,
      title: entity.title,
      path: dirs[0],
      sessionCount: Array.isArray(entity.sessionIds) ? entity.sessionIds.length : undefined,
    }
    // DSH 0.4 workspaces may own several directories; `path` stays the main one.
    if (dirs.length > 1) row.directories = [...dirs]
    return row
  })
  const titles = await readSessionTitles(ctx, snapshots)
  const subagentInfos = await readSubagentInfos(ctx, snapshots)
  const headersById = new Map()
  for (const snapshot of snapshots) {
    const header = snapshot && snapshot.header ? snapshot.header : snapshot
    if (header && typeof header.id === 'string') headersById.set(header.id, header)
  }
  const canonicalCache = new Map()
  const workspaceByDirectory = async cwd => {
    if (typeof cwd !== 'string' || cwd.length === 0) return undefined
    let canonical = canonicalCache.get(cwd)
    if (canonical === undefined) {
      try { canonical = await realpath(cwd) } catch { canonical = cwd }
      canonicalCache.set(cwd, canonical)
    }
    const wanted = comparableDirectory(canonical)
    return entities.find(entity => workspaceDirectories(registry, entity).some(dir => comparableDirectory(dir) === wanted))
  }
  const sessions = []
  const accountWorkspace = id => entities.find(entity => workspaceAccountsSession(entity, id))
  for (const snapshot of snapshots) {
    const header = snapshot.header || snapshot
    if (!header || typeof header.id !== 'string') continue
    const subagent = header.origin === 'subagent'
    const parentSessionId = subagent && typeof header.parentSession === 'string' && header.parentSession.length > 0 ? header.parentSession : null
    const info = subagent ? subagentInfos.get(header.id) : undefined
    let entity
    if (modernRegistry) {
      // Membership of a top-level session is its durable workspace account.
      entity = accountWorkspace(header.id)
      if (!entity && subagent) {
        // Subagent contexts are deliberately outside every workspace account.
        // Follow the parent chain to the owning root, then fall back to the
        // recorded cwd only for this context log.
        let cursor = parentSessionId
        const seen = new Set()
        while (cursor && !seen.has(cursor)) {
          seen.add(cursor)
          entity = accountWorkspace(cursor)
          if (entity) break
          const ancestor = headersById.get(cursor)
          if (!ancestor) break
          cursor = typeof ancestor.parentSession === 'string' && ancestor.parentSession.length > 0 ? ancestor.parentSession : null
        }
        if (!entity) entity = await workspaceByDirectory(header.cwd)
      }
    } else if (subagent) {
      // DSH 0.3 maps sessions to workspaces by their directory. Parent
      // attribution is a fallback when the child recorded another cwd.
      let cursor = parentSessionId
      const seen = new Set()
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor)
        const ancestor = headersById.get(cursor)
        if (!ancestor) break
        entity = await workspaceByDirectory(ancestor.cwd)
        if (entity) break
        cursor = typeof ancestor.parentSession === 'string' && ancestor.parentSession.length > 0 ? ancestor.parentSession : null
      }
      if (!entity) entity = await workspaceByDirectory(header.cwd)
    } else {
      entity = await workspaceByDirectory(header.cwd)
    }
    const row = {
      id: header.id,
      title: titles.get(header.id) || null,
      cwd: header.cwd || null,
      createdAt: header.createdAt || 0,
      version: header.version,
      agentPreset: typeof header.agentPreset === 'string' && header.agentPreset.length > 0 ? header.agentPreset : null,
      sizeBytes: snapshot.sizeBytes,
      formatStatus: snapshot.formatStatus,
      archived: archived.includes(header.id),
      running: isRunning(ctx, header.id),
      live: isLive(ctx, header.id),
      origin: typeof header.origin === 'string' ? header.origin : null,
      subagent,
      parentSessionId,
      delegationDepth: typeof header.delegationDepth === 'number' && Number.isFinite(header.delegationDepth) ? header.delegationDepth : 0,
      subagentLabel: info && info.label ? info.label : null,
      subagentMode: info && info.mode ? info.mode : null,
      subagentProvider: info && info.provider ? info.provider : null,
      workspaceId: entity ? entity.id : undefined,
      workspaceTitle: entity ? entity.title : undefined,
    }
    sessions.push(row)
  }
  const byId = new Map(sessions.map(row => [row.id, row]))
  for (const row of sessions) {
    if (!row.subagent) continue
    const parent = row.parentSessionId ? byId.get(row.parentSessionId) : undefined
    row.parentExists = Boolean(parent)
    row.parentTitle = parent ? (parent.title || parent.subagentLabel || null) : null
    // Climb through subagent ancestors to the top-level conversation that owns
    // this context. A missing parent leaves this row as its own root.
    let root = row
    const seen = new Set([row.id])
    while (root.subagent && root.parentSessionId && !seen.has(root.parentSessionId)) {
      seen.add(root.parentSessionId)
      const next = byId.get(root.parentSessionId)
      if (!next) break
      root = next
    }
    row.rootSessionId = root.id
    row.rootTitle = root.title || null
  }
  sessions.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
  // An undo button must mean there is a real previous final answer to restore.
  // Decode ordinary, idle/held logs once per log revision and expose the plan
  // availability so the UI hides impossible actions (for example a session
  // with only one remaining turn after a previous undo).
  for (const row of sessions) {
    if (row.subagent || row.origin === 'side' || row.running) continue
    const stamp = `${row.sizeBytes}:${row.createdAt}:${row.version}`
    const cached = UNDO_CACHE.get(row.id)
    if (cached && cached.stamp === stamp) {
      row.undoAvailable = cached.available
      if (cached.targetTurn != null) row.undoTargetTurn = cached.targetTurn
      continue
    }
    try {
      const parsed = await readDecodedSession(ctx, row.id)
      const plan = planUndo(parsed.header, parsed.events)
      row.undoAvailable = Boolean(plan)
      if (plan) row.undoTargetTurn = plan.target.turn
      UNDO_CACHE.set(row.id, { stamp, available: row.undoAvailable, targetTurn: plan ? plan.target.turn : null })
    } catch {
      row.undoAvailable = false
      UNDO_CACHE.set(row.id, { stamp, available: false, targetTurn: null })
    }
  }
  const undoLive = new Set(sessions.map(row => row.id))
  for (const id of [...UNDO_CACHE.keys()]) if (!undoLive.has(id)) UNDO_CACHE.delete(id)
  let cache = null
  try {
    cache = publicProjectionCacheInfo((await scanProjectionCache(ctx, snapshots)).info)
  } catch (error) {
    cache = cacheScanError(error)
  }
  // Surface the one-shot startup repair report while the manager is open so
  // the browser can tell the user what was rewritten and where the backup is.
  const startupRepair = getStartupRepairReport()
  const storageRepair = getStartupSessionStorageRepairReport()
  return {
    ok: true,
    version: VERSION,
    sessions,
    workspaces,
    archivedSessionIds: [...archived],
    cache,
    startupRepair: startupRepair && startupRepair.status !== 'clean' && startupRepair.status !== 'absent' ? startupRepair : undefined,
    storageRepair: storageRepair && storageRepair.status !== 'clean' && storageRepair.status !== 'skipped' && storageRepair.status !== 'unsupported' && storageRepair.status !== 'absent' ? storageRepair : undefined,
  }
}

/** Extract the durable identity from the first subagent/descriptor event of a child log. */
function subagentDescriptorFromText(text) {
  const lines = text.split('\n')
  for (let index = 1; index < lines.length; index++) {
    if (lines[index].indexOf('"subagent/descriptor"') === -1) continue
    let event
    try { event = JSON.parse(lines[index]) } catch { continue }
    if (!event || event.type !== 'subagent/descriptor' || !event.data || typeof event.data !== 'object') continue
    return {
      label: typeof event.data.label === 'string' && event.data.label.trim().length > 0 ? event.data.label.trim() : null,
      mode: typeof event.data.mode === 'string' ? event.data.mode : null,
      provider: typeof event.data.provider === 'string' ? event.data.provider : null,
    }
  }
  return { label: null, mode: null, provider: null }
}

/**
 * Read the durable identity of every listed subagent context. DSH gives these
 * logs no session title; their first `subagent/descriptor` event is the
 * authoritative label and mode. Results are cached against the snapshot
 * revision, and a read failure never hides the context from the list.
 */
async function readSubagentInfos(ctx, snapshots) {
  const infos = new Map()
  const wanted = new Map()
  for (const snapshot of snapshots) {
    const header = snapshot && snapshot.header ? snapshot.header : snapshot
    if (!header || header.origin !== 'subagent' || typeof header.id !== 'string') continue
    wanted.set(header.id, { snapshot, header })
  }
  for (const [id, item] of wanted) {
    const revision = item.snapshot && item.snapshot.revision !== undefined ? item.snapshot.revision : undefined
    const stamp = `${item.snapshot && item.snapshot.sizeBytes !== undefined ? item.snapshot.sizeBytes : ''}:${revision === undefined ? '' : revision}:${item.header.createdAt || ''}`
    const cached = SUBAGENT_CACHE.get(id)
    if (cached && cached.stamp === stamp && cached.revision === revision) { infos.set(id, cached.info); continue }
    let info = { label: null, mode: null, provider: null }
    try {
      const located = await locateSession(ctx, id)
      const raw = await readFile(located.logPath)
      info = subagentDescriptorFromText(decodeLog(raw, located.logPath.endsWith('.zstd')))
    } catch { /* the context stays listed without a label */ }
    SUBAGENT_CACHE.set(id, { revision, stamp, info })
    infos.set(id, info)
  }
  for (const id of [...SUBAGENT_CACHE.keys()]) if (!wanted.has(id)) SUBAGENT_CACHE.delete(id)
  return infos
}

/**
 * Fold the durable title of every listed session, reusing the last answer for
 * unchanged revisions (one read costs ~10 ms). Failures are best effort: a
 * session simply keeps the title-less presentation.
 */
async function readSessionTitles(ctx, snapshots) {
  const titles = new Map()
  const query = service(ctx, 'sessionQuery')
  const entries = []
  for (const snapshot of snapshots) {
    const header = snapshot && snapshot.header ? snapshot.header : snapshot
    const id = header && header.id
    if (typeof id !== 'string' || id.length === 0) continue
    entries.push({ id, revision: snapshot && snapshot.revision })
  }
  if (query && typeof query.readTitleSnapshots === 'function') {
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
  }
  // A log written moments ago (a freshly merged session, for example) may
  // not be visible to the query service yet. Fall back to the durable title
  // recorded in the log itself, cached against the file's revision stamp.
  for (const entry of entries) {
    if (titles.has(entry.id)) continue
    const snapshot = snapshots.find(item => item && (item.header || item).id === entry.id)
    const header = snapshot && (snapshot.header || snapshot)
    const stamp = `${snapshot && snapshot.sizeBytes !== undefined ? snapshot.sizeBytes : ''}:${entry.revision}:${header && header.createdAt}`
    const cached = TITLE_CACHE.get(entry.id)
    if (cached && cached.stamp === stamp) {
      if (cached.title) titles.set(entry.id, cached.title)
      continue
    }
    try {
      const located = await locateSession(ctx, entry.id)
      const raw = await readFile(located.logPath)
      const text = decodeLog(raw, located.logPath.endsWith('.zstd'))
      const lines = text.split('\n')
      let title = ''
      for (let index = lines.length - 1; index >= 1; index--) {
        if (!lines[index].includes('"session/title"')) continue
        try {
          const event = JSON.parse(lines[index])
          if (event && event.type === 'session/title' && event.data && typeof event.data.title === 'string') { title = event.data.title; break }
        } catch { /* ignore a torn or unrelated line */ }
      }
      TITLE_CACHE.set(entry.id, { revision: entry.revision, stamp, title })
      if (title) titles.set(entry.id, title)
    } catch { /* best effort */ }
  }
  const live = new Set(entries.map(entry => entry.id))
  for (const id of [...TITLE_CACHE.keys()]) if (!live.has(id)) TITLE_CACHE.delete(id)
  return titles
}

function moveSessionDestination(oldLogPath, newCwd, id) {
  const logName = basename(oldLogPath)
  const oldDir = dirname(oldLogPath)
  const root = dirname(dirname(oldDir))
  const newDir = join(root, projectKey(newCwd), encodeSegment(id))
  const newLogPath = join(newDir, logName)
  const compressed = logName.endsWith('.zstd')
  return { oldDir, newDir, logName, newLogPath, compressed }
}

async function moveSessionFiles(oldLogPath, newCwd, id) {
  const { oldDir, newDir, logName, newLogPath, compressed } = moveSessionDestination(oldLogPath, newCwd, id)
  if (comparableDirectory(oldDir) === comparableDirectory(newDir)) {
    // The log is already in the target bucket, but its header may still lack
    // `cwd` (an orphaned log) or disagree with the requested workspace.
    const current = await readFile(oldLogPath)
    const rewritten = rewriteHeader(current, { cwd: newCwd }, compressed)
    if (rewritten.equals(current)) return { moved: false, updated: false, newLogPath }
    const samePlace = join(oldDir, `.${logName}.move-${randomUUID().slice(0, 8)}.tmp`)
    await writeFile(samePlace, rewritten)
    await rm(oldLogPath, { force: true })
    await rename(samePlace, oldLogPath)
    return { moved: false, updated: true, newLogPath }
  }
  if (await exists(newDir)) throw fail('collision', `A session folder already exists at the destination: ${newDir}`)
  const raw = await readFile(oldLogPath)
  const next = rewriteHeader(raw, { cwd: newCwd }, compressed)
  const updated = !next.equals(raw)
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
  return { moved: true, updated, newLogPath }
}

/**
 * Relocate one dependent subagent/side context together with its parent.
 * Dependent contexts are never workspace members, so only their log bucket,
 * header cwd and derived indexes change; workspace accounting stays untouched.
 */
async function moveContextArtifact(ctx, id, located, target) {
  const header = located.header
  let oldCanonical
  if (typeof header.cwd === 'string' && header.cwd.length > 0) {
    try { oldCanonical = await realpath(header.cwd) } catch { oldCanonical = header.cwd }
  }
  const result = await moveSessionFiles(located.logPath, target.canonical, id)
  detachLive(ctx, id)
  const nextHeader = { ...header, cwd: target.canonical }
  const warnings = []
  const registry = service(ctx, 'workspaceRegistry')
  if (registry) {
    try {
      if (registry.headers && typeof registry.headers.set === 'function') registry.headers.set(id, nextHeader)
    } catch (error) {
      warnings.push(`headers: ${error && error.message ? error.message : String(error)}`)
    }
    if (!isModernRegistry(registry)) {
      try {
        if (registry.sessionPaths && typeof registry.sessionPaths.set === 'function') registry.sessionPaths.set(id, target.canonical)
      } catch (error) {
        warnings.push(`sessionPaths: ${error && error.message ? error.message : String(error)}`)
      }
    }
  }
  retargetProjectionCache(ctx, id, header, target.canonical)
  return {
    sessionId: id,
    moved: result.moved,
    updated: result.updated === true,
    from: oldCanonical,
    to: target.canonical,
    warnings: warnings.length > 0 ? warnings : undefined,
  }
}

// WorkspaceEntity.sessionIds is a getter that only returns ids whose recorded
// path matches the entity's workspace (candidateMatches). Once sessionPaths
// points at the destination, the old entity hides a moved id even though its
// persisted record still accounts for it. Read the persisted record directly
// when it is available (DSH 0.3.0-rc.5 keeps it in `entity.record`), falling
// back to the public getter for other implementations.
function storedSessionIds(entity) {
  try {
    const record = entity && entity.record
    if (record && Array.isArray(record.sessionIds)) return record.sessionIds
  } catch { /* private field may be absent on other versions */ }
  return undefined
}

function workspaceAccountsSession(entity, id) {
  if (!entity) return false
  // DSH 0.4 exposes durable accounting directly, independent of the header
  // index that `sessionIds` filters.
  if (typeof entity.accounts === 'function') {
    try { return entity.accounts(id) === true } catch { /* fall back to the record */ }
  }
  const stored = storedSessionIds(entity)
  if (stored !== undefined) return stored.includes(id)
  try { return Array.isArray(entity.sessionIds) && entity.sessionIds.includes(id) } catch { return false }
}

function registryKnowsSession(registry, id) {
  if (!registry) return false
  for (const index of [registry.headers, registry.sessionPaths]) {
    try { if (index && typeof index.has === 'function' && index.has(id)) return true } catch { /* ignore */ }
  }
  return false
}

async function updateRegistry(ctx, id, header, canonicalTarget, targetEntity) {
  const warnings = []
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry) return warnings
  const note = (stage, error) => warnings.push(`${stage}: ${error && error.message ? error.message : String(error)}`)
  const modern = isModernRegistry(registry) || isModernWorkspace(targetEntity)
  try { registry.headers && registry.headers.set(id, header) } catch (error) { note('headers', error) }
  if (!modern) {
    try { registry.sessionPaths && registry.sessionPaths.set(id, canonicalTarget) } catch (error) { note('sessionPaths', error) }
  }
  const others = registryEntities(registry).filter(entity => entity.id !== (targetEntity && targetEntity.id))
  if (modern) {
    // DSH 0.4 refuses to attach a session that another workspace still
    // accounts for (WorkspaceSessionOwnedError), so release the previous
    // owners first. detachSession is idempotent where nothing is accounted.
    const previousHolders = others.filter(entity => workspaceAccountsSession(entity, id))
    for (const entity of others) {
      if (typeof entity.detachSession !== 'function') continue
      try { await entity.detachSession(id) } catch (error) { note('detach', error) }
    }
    if (targetEntity && typeof targetEntity.attachSession === 'function') {
      try {
        await targetEntity.attachSession(id)
      } catch (error) {
        note('attach', error)
        // Leave the session owned rather than orphaned when the attach fails.
        for (const entity of previousHolders) {
          if (typeof entity.attachSession !== 'function') continue
          try { await entity.attachSession(id) } catch (rollbackError) { note('attach-rollback', rollbackError) }
        }
      }
      try {
        if (!workspaceAccountsSession(targetEntity, id)) note('attach-check', `workspace ${targetEntity.id} does not account for session ${id}`)
      } catch { /* best-effort verification */ }
    }
  } else {
    // DSH 0.3: attach before detaching so a failed attach leaves the old
    // workspace accounting for the session. Never gate the detach loop on
    // `entity.sessionIds`: that getter filters by sessionPaths too.
    if (targetEntity && typeof targetEntity.attachSession === 'function') {
      try { await targetEntity.attachSession(id) } catch (error) { note('attach', error) }
    }
    for (const entity of others) {
      if (typeof entity.detachSession !== 'function') continue
      try { await entity.detachSession(id) } catch (error) { note('detach', error) }
    }
  }
  for (const entity of others) {
    try {
      if (workspaceAccountsSession(entity, id)) note('detach-check', `workspace ${entity.id} still records session ${id}`)
    } catch { /* best-effort verification */ }
  }
  return warnings
}

async function moveOne(ctx, id, target) {
  if (typeof id !== 'string' || id.length === 0) throw fail('session-id-required', 'sessionId is required')
  if (isRunning(ctx, id)) throw fail('session-running', `Session is running and cannot be moved: ${id}`)
  const located = await locateSession(ctx, id)
  const header = located.header
  if (header && followsParentLifecycle(header)) {
    throw fail('subagent-context', header.origin === 'side'
      ? 'This is a side context of its parent session; it follows the parent and cannot be moved on its own'
      : 'This is a subagent context of its parent session; it follows the parent and cannot be moved on its own')
  }
  // A session may have no `cwd` (an old or orphaned log). It still has a home
  // bucket, so allow moving it into a workspace instead of making it
  // permanently unreachable in the manager.
  let oldCanonical
  if (typeof header.cwd === 'string' && header.cwd.length > 0) {
    try { oldCanonical = await realpath(header.cwd) } catch { oldCanonical = header.cwd }
  }
  const registry = service(ctx, 'workspaceRegistry')
  const attachedToTarget = workspaceAccountsSession(target.entity, id)
  const sameLocation = typeof oldCanonical === 'string' && oldCanonical.length > 0 &&
    comparableDirectory(oldCanonical) === comparableDirectory(target.canonical)
  if (!(await exists(located.logPath))) throw fail('artifact-missing', `The session log is missing: ${located.logPath}`)

  // DSH keeps dependent subagent/side contexts out of workspace accounting,
  // but their logs still live in a cwd-derived storage bucket. They follow
  // their parent session, so moving a root must move its whole context tree.
  // Ordinary forks also record parentSession but remain independent sessions.
  const descendantIds = collectDependentDescendants(id, await storedSessionHeaders(ctx, { strict: true }))
  const contexts = []
  for (const childId of descendantIds) {
    let childLocated
    try {
      childLocated = await locateSession(ctx, childId)
    } catch (error) {
      throw fail('context-move-failed', `Cannot move session ${id}: cannot locate its dependent context ${childId}: ${error && error.message ? error.message : String(error)}`)
    }
    if (!followsParentLifecycle(childLocated.header)) {
      throw fail('context-move-failed', `Cannot move session ${id}: stored entry ${childId} is not a dependent context`)
    }
    const destination = moveSessionDestination(childLocated.logPath, target.canonical, childId)
    const dirDiffers = comparableDirectory(destination.oldDir) !== comparableDirectory(destination.newDir)
    const cwdDiffers = typeof childLocated.header.cwd !== 'string' || childLocated.header.cwd.length === 0 ||
      comparableDirectory(childLocated.header.cwd) !== comparableDirectory(target.canonical)
    contexts.push({ id: childId, located: childLocated, destination, needsAction: dirDiffers || cwdDiffers })
  }
  const pendingContexts = contexts.filter(item => item.needsAction)
  const rootDestination = moveSessionDestination(located.logPath, target.canonical, id)
  // DSH 0.4 membership is the workspace account, not header.cwd. A session
  // already accounted to the target workspace may still move to another
  // directory of that workspace (for example after its directories changed);
  // only the same workspace + same directory is normally a no-op.
  const rootNeedsAction = !(attachedToTarget && sameLocation)

  // A root that an older version moved may still own contexts stranded in the
  // previous bucket. A repeat explicit move request finishes that relocation.
  if (!rootNeedsAction && pendingContexts.length === 0) {
    throw fail('already-in-workspace', 'The session is already in that workspace')
  }

  // Preflight every context before touching the root. A running subagent or a
  // destination collision must not leave the tree half moved.
  for (const item of contexts) {
    if (isRunning(ctx, item.id)) {
      throw fail('session-running', `Subagent context ${item.id} is still running; stop session ${id} before moving it`)
    }
    if (!(await exists(item.located.logPath))) {
      throw fail('artifact-missing', `The dependent context log is missing: ${item.located.logPath}`)
    }
  }
  const planned = [{ id, destination: rootDestination, needsAction: rootNeedsAction }, ...contexts]
  for (const item of planned) {
    if (!item.needsAction) continue
    const { oldDir, newDir } = item.destination
    if (comparableDirectory(oldDir) === comparableDirectory(newDir)) continue
    if (await exists(newDir)) throw fail('collision', `A session folder already exists at the destination: ${newDir}`)
  }

  const warnings = []
  let result = { moved: false, updated: false, newLogPath: located.logPath }
  if (rootNeedsAction) {
    result = await moveSessionFiles(located.logPath, target.canonical, id)
    detachLive(ctx, id)
    const nextHeader = { ...header, cwd: target.canonical }
    warnings.push(...await updateRegistry(ctx, id, nextHeader, target.canonical, target.entity))
    retargetProjectionCache(ctx, id, header, target.canonical)
  }

  const contextResults = []
  for (const item of contexts) {
    if (!item.needsAction) {
      contextResults.push({
        sessionId: item.id,
        moved: false,
        updated: false,
        from: typeof item.located.header.cwd === 'string' ? item.located.header.cwd : null,
        to: target.canonical,
      })
      continue
    }
    try {
      const moved = await moveContextArtifact(ctx, item.id, item.located, target)
      const contextWarnings = moved.warnings || []
      const entry = { ...moved }
      delete entry.warnings
      contextResults.push(entry)
      for (const warning of contextWarnings) warnings.push(`${item.id}: ${warning}`)
    } catch (error) {
      throw fail('context-move-failed', `Session ${id} was moved, but dependent context ${item.id} could not be moved: ${error && error.message ? error.message : String(error)}. Retry the move to finish the remaining contexts.`)
    }
  }
  const contextsMoved = contextResults.filter(item => item.moved || item.updated).length
  return {
    sessionId: id,
    moved: result.moved,
    from: oldCanonical,
    to: target.canonical,
    workspaceId: target.entity ? target.entity.id : undefined,
    contexts: contextResults.length > 0 ? contextResults : undefined,
    contextsMoved,
    warnings: warnings.length > 0 ? warnings : undefined,
  }
}

async function archiveOne(ctx, id, archived) {
  const registry = registryOf(ctx)
  if (isRunning(ctx, id)) throw fail('session-running', 'The session is running')
  const located = await locateSession(ctx, id)
  if (located.header && located.header.origin === 'subagent') {
    throw fail('subagent-context', 'This is a subagent context of its parent session; archive or unarchive the parent session instead')
  }
  if (archived) {
    try {
      await registry.archiveSession(id)
    } catch (error) {
      // DSH 0.4.0-alpha.2 asks host activity providers before archiving and
      // refuses a session that still has running work (agents, jobs, subagent
      // descendants, schedules). Do not stop that work implicitly: report it.
      const code = error && typeof error.code === 'string' ? error.code : ''
      const active = Boolean(error && (error.activity !== undefined || /active|activity/i.test(code)))
      if (active) {
        // DSH 0.4.0-alpha.2 lists activity by family as entries with `kind`
        // (or an object keyed by family, depending on the provider merge).
        // Accept both shapes when naming the active families in the error.
        const activity = error.activity
        let kinds = []
        if (Array.isArray(activity)) {
          kinds = activity.map(entry => entry && typeof entry.kind === 'string' ? entry.kind : null).filter(Boolean)
        } else if (activity && typeof activity === 'object') {
          kinds = Object.keys(activity).filter(key => Array.isArray(activity[key]) ? activity[key].length > 0 : Boolean(activity[key]))
        }
        const detail = kinds.length > 0 ? ` (${kinds.join(', ')})` : ''
        throw fail('session-active', `The session still has active work${detail}; stop it in DSH before archiving it`)
      }
      throw fail('archive-failed', `Cannot archive session ${id}: ${error && error.message ? error.message : String(error)}`)
    }
  } else {
    await registry.unarchiveSession(id)
  }
  return { sessionId: id, archived }
}

// Decode a complete JSONL session log for read-only preview or undo planning.
// The decoder keeps header on line 0; every following non-empty line must be a
// complete JSON event. A damaged log is refused rather than partially shown
// or truncated at an uncertain checkpoint.
async function readDecodedSession(ctx, id) {
  const located = await locateSession(ctx, id)
  const raw = await readFile(located.logPath)
  const compressed = located.logPath.endsWith('.zstd')
  let text
  try { text = decodeLog(raw, compressed) } catch (error) {
    throw fail('log-invalid', `Cannot decode the session log: ${error && error.message ? error.message : String(error)}`)
  }
  const lines = text.split('\n')
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  if (lines.length === 0) throw fail('log-invalid', 'The session log is empty')
  let header
  const events = []
  try {
    header = JSON.parse(lines[0])
    for (let index = 1; index < lines.length; index += 1) {
      if (lines[index].trim() === '') throw new Error(`blank event line ${index}`)
      events.push(JSON.parse(lines[index]))
    }
  } catch (error) {
    throw fail('log-invalid', `The session log contains an invalid record: ${error && error.message ? error.message : String(error)}`)
  }
  if (!header || typeof header !== 'object' || typeof header.id !== 'string') {
    throw fail('log-invalid', 'The session log has no valid header')
  }
  return { located, raw, compressed, lines, header, events }
}

function lastTitleEvent(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event && event.type === 'session/title' && event.data && typeof event.data.title === 'string') return event.data.title
  }
  return null
}

/**
 * Read-only transcript preview. It never unarchives, resumes, releases or
 * rewrites anything; archived logs are decoded directly from disk.
 */
async function previewSession(ctx, body) {
  const id = body && typeof body.id === 'string' ? body.id.trim() : ''
  if (!id) throw fail('session-id-required', 'sessionId is required')
  const parsed = await readDecodedSession(ctx, id)
  const registry = service(ctx, 'workspaceRegistry')
  const archivedIds = Array.isArray(registry && registry.archivedSessionIds) ? registry.archivedSessionIds : []
  const preview = buildTranscript(parsed.header, parsed.events)
  return {
    ok: true,
    session: {
      id: parsed.header.id,
      title: preview.title || lastTitleEvent(parsed.events),
      archived: archivedIds.includes(id),
      running: isRunning(ctx, id),
      live: isLive(ctx, id),
      origin: typeof parsed.header.origin === 'string' ? parsed.header.origin : null,
      parentSessionId: typeof parsed.header.parentSession === 'string' ? parsed.header.parentSession : null,
      sizeBytes: parsed.raw.length,
      logName: basename(parsed.located.logPath),
    },
    preview,
  }
}

export { previewSession, undoSession }

/**
 * Undo the newest turn by restoring the log to the checkpoint right after the
 * previous completed assistant final answer. The original compressed bytes
 * are backed up next to the log before an atomic replacement. Running or live
 * held sessions are refused because their in-memory writer could overwrite the
 * rewritten log; an archived, idle log can be rewritten without unarchiving it.
 */
async function undoSession(ctx, body) {
  const id = body && typeof body.id === 'string' ? body.id.trim() : ''
  if (!id) throw fail('session-id-required', 'sessionId is required')
  const parsed = await readDecodedSession(ctx, id)
  if (parsed.header.origin === 'subagent' || parsed.header.origin === 'side') {
    throw fail('subagent-context', 'Undo applies only to an ordinary session, not a dependent subagent or side context')
  }
  const plan = planUndo(parsed.header, parsed.events)
  if (!plan) {
    throw fail('undo-unavailable', 'There is no previous completed assistant final answer to restore')
  }
  const registry = service(ctx, 'workspaceRegistry')
  const archivedIds = Array.isArray(registry && registry.archivedSessionIds) ? registry.archivedSessionIds : []
  const archived = archivedIds.includes(id)
  const keptEvents = parsed.events.slice(0, plan.keptEvents)
  const session = {
    id,
    title: lastTitleEvent(keptEvents),
    archived,
    running: isRunning(ctx, id),
    live: isLive(ctx, id),
  }
  const blockedReason = session.running ? 'session-running' : session.live ? 'session-held' : null
  if (body.dryRun === true) {
    return { ok: true, dryRun: true, session, plan, blockedReason, canReleaseHold: blockedReason === 'session-held' }
  }
  if (body.confirm !== true) {
    throw fail('undo-confirm-required', 'Undoing a session requires explicit confirmation')
  }
  if (blockedReason === 'session-running') {
    throw fail('session-running', 'The session is running; stop it before undoing')
  }
  let releasedHold = null
  if (blockedReason === 'session-held') {
    if (body.releaseHold !== true) {
      throw fail('session-held', 'The session is still held by this DSH process; confirm releasing its hold and undoing in one step')
    }
    const released = await stopOne(ctx, id)
    if (!released || released.released === false || released.wasRunning === true) {
      throw fail('session-held', 'The session hold could not be fully released; nothing was rewritten')
    }
    if (isRunning(ctx, id) || isLive(ctx, id)) {
      throw fail('session-held', 'The session is still held after the release attempt; nothing was rewritten')
    }
    releasedHold = {
      mode: released.releaseMode || null,
      alreadyInactive: released.alreadyInactive === true,
      warnings: Array.isArray(released.warnings) ? released.warnings : [],
    }
    session.running = false
    session.live = false
  }

  // A concurrent write between planning and replacement must not be lost.
  const before = await readFile(parsed.located.logPath)
  if (!before.equals(parsed.raw)) {
    throw fail('undo-conflict', releasedHold
      ? 'The session was released from its hold, but its log changed while planning the undo; nothing was rewritten. Refresh and confirm again.'
      : 'The session log changed while planning the undo; refresh and try again')
  }
  const keptPlaintext = parsed.lines.slice(0, plan.keptEvents + 1).join('\n') + '\n'
  let nextBytes
  try { nextBytes = encodeLog(keptPlaintext, parsed.compressed) } catch (error) {
    throw fail('undo-write-failed', `Cannot encode the restored session log: ${error && error.message ? error.message : String(error)}`)
  }
  const stamp = new Date().toISOString().replace(/[-:.]/g, '')
  let backupPath = `${parsed.located.logPath}.undo-backup-${stamp}.bak`
  for (let attempt = 1; existsSync(backupPath); attempt += 1) {
    backupPath = `${parsed.located.logPath}.undo-backup-${stamp}-${attempt}.bak`
  }
  const tempPath = join(dirname(parsed.located.logPath), `.${basename(parsed.located.logPath)}.undo-${randomUUID().slice(0, 8)}.tmp`)
  let replaced = false
  let rolledBack = false
  try {
    await writeFile(backupPath, parsed.raw, { flag: 'wx', mode: 0o600 })
    await writeFile(tempPath, nextBytes, { flag: 'wx', mode: 0o600 })
    await rename(tempPath, parsed.located.logPath)
    replaced = true
    const verifyRaw = await readFile(parsed.located.logPath)
    const verifyText = decodeLog(verifyRaw, parsed.compressed)
    const verifyLines = verifyText.split('\n')
    while (verifyLines.length > 0 && verifyLines[verifyLines.length - 1].trim() === '') verifyLines.pop()
    if (verifyLines.length !== plan.keptEvents + 1) throw new Error('restored event count does not match the checkpoint')
    const verifyHeader = JSON.parse(verifyLines[0])
    if (!verifyHeader || verifyHeader.id !== parsed.header.id) throw new Error('restored header identity does not match')
  } catch (error) {
    try { await rm(tempPath, { force: true }) } catch { /* best effort */ }
    if (replaced) {
      try {
        const restoreTemp = join(dirname(parsed.located.logPath), `.${basename(parsed.located.logPath)}.undo-rollback-${randomUUID().slice(0, 8)}.tmp`)
        await writeFile(restoreTemp, parsed.raw, { flag: 'wx', mode: 0o600 })
        await rename(restoreTemp, parsed.located.logPath)
        rolledBack = true
      } catch { /* reported below */ }
    }
    const detail = error && error.message ? error.message : String(error)
    throw fail('undo-write-failed', `Cannot rewrite the session log: ${detail}${rolledBack ? ' (original restored)' : replaced ? ' (rollback failed; original backup retained)' : ''}`)
  }
  forgetSessionCaches(id)
  const warnings = [...(releasedHold ? releasedHold.warnings : [])]
  let runtimeSession = null
  if (!archived) {
    const controller = service(ctx, 'sessionController')
    if (controller && typeof controller.resolveAgent === 'function') {
      try {
        const resolved = await controller.resolveAgent(id)
        if (resolved && resolved.error) {
          const message = resolved.error.message || String(resolved.error)
          runtimeSession = { announced: false, error: message }
          warnings.push(`announce restored session ${id}: ${message}`)
        } else {
          runtimeSession = { announced: true, live: Boolean(resolved && resolved.agent) }
        }
      } catch (error) {
        const message = error && error.message ? error.message : String(error)
        runtimeSession = { announced: false, error: message }
        warnings.push(`announce restored session ${id}: ${message}`)
      }
    }
  }
  return {
    ok: true,
    dryRun: false,
    session: { ...session, title: session.title || parsed.header.id },
    plan,
    backupPath,
    releasedHold,
    runtimeSession,
    warnings: warnings.length > 0 ? warnings : undefined,
  }
}

function forgetSessionCaches(id) {
  TITLE_CACHE.delete(id)
  SUBAGENT_CACHE.delete(id)
  PRESET_CACHE.delete(id)
  UNDO_CACHE.delete(id)
}

function headerOfSnapshot(snapshot) {
  return snapshot && snapshot.header ? snapshot.header : snapshot
}

/** Whether a header names a context that follows its creator's lifecycle. */
function followsParentLifecycle(header) {
  return Boolean(header && (header.origin === 'subagent' || header.origin === 'side'))
}

function deletionErrorMessage(error) {
  return error && error.message ? error.message : String(error)
}

/**
 * Every stored Session header. Deleting a parent must see the whole persisted
 * set, not only the registry's header cache: a freshly materialized child or a
 * legacy orphan may be missing from that cache. An unreadable listing yields
 * an empty set here; the registry path still validates the real outcome.
 */
async function storedSessionHeaders(ctx, options = {}) {
  try {
    const persistence = persistenceOf(ctx)
    const snapshots = await persistence.list()
    if (!Array.isArray(snapshots)) {
      if (options && options.strict === true) throw new Error('session persistence returned no session list')
      return []
    }
    return snapshots.map(headerOfSnapshot).filter(header => header && typeof header.id === 'string')
  } catch (error) {
    if (options && options.strict === true) {
      throw fail('context-move-failed', `Cannot inspect dependent contexts before moving: ${error && error.message ? error.message : String(error)}`)
    }
    return []
  }
}

/**
 * Transitive subagent/side descendants of `rootId`, in breadth-first order
 * without the root. Ordinary forks also record a parentSession but are
 * independent sessions and never belong to the deletion set.
 */
function collectDependentDescendants(rootId, headers) {
  const childrenByParent = new Map()
  for (const header of headers) {
    if (!followsParentLifecycle(header)) continue
    const parentId = header.parentSession
    if (typeof parentId !== 'string' || parentId.length === 0) continue
    const siblings = childrenByParent.get(parentId)
    if (siblings) siblings.push(header.id)
    else childrenByParent.set(parentId, [header.id])
  }
  const descendants = []
  const seen = new Set([rootId])
  const queue = [rootId]
  for (let index = 0; index < queue.length; index += 1) {
    for (const childId of childrenByParent.get(queue[index]) || []) {
      if (seen.has(childId)) continue
      seen.add(childId)
      descendants.push(childId)
      queue.push(childId)
    }
  }
  return descendants
}

/** Check persistence directly: a registry header cache may lag behind a deletion. */
async function storedSessionExists(ctx, id) {
  if (typeof id !== 'string' || id.length === 0) return false
  const persistence = service(ctx, 'sessionPersistence')
  if (!persistence || typeof persistence.stat !== 'function') return false
  try {
    return Boolean(await persistence.stat(id))
  } catch {
    return false
  }
}

function normalizeDeletedIds(deleted) {
  if (!Array.isArray(deleted)) return []
  return [...new Set(deleted.map(item => (item && typeof item === 'object' && typeof item.id === 'string' ? item.id : String(item))))]
}

function mapRegistryDeleteError(id, error) {
  const name = error && error.name ? String(error.name) : ''
  const message = deletionErrorMessage(error)
  if (/DeleteOrigin/.test(name) || /deleted only with the session that created it/i.test(message)) {
    return fail('subagent-context', `Cannot delete session ${id}: a subagent context is deleted only together with the session that created it`)
  }
  if (/Unsupported/.test(name)) return fail('delete-unsupported', `Cannot delete session ${id}: ${message}`)
  if (/ReleaseTimeout|AlreadyOwned|already owned|held/i.test(name + ' ' + message)) return fail('delete-busy', `Cannot delete session ${id}: ${message}`)
  return fail('delete-failed', `Cannot delete session ${id}: ${message}`)
}

/**
 * Best-effort removal of lookup and membership references for members already
 * confirmed gone after a registry deletion. A healthy registry.deleteSession
 * has normally done this itself; this repairs the case where persistence was
 * removed before the registry update failed, so a stale account or pin cannot
 * keep pointing at a missing log.
 */
async function forgetRegistryReferences(ctx, goneIds) {
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry) return
  for (const goneId of goneIds) {
    try { if (registry.headers && typeof registry.headers.delete === 'function') registry.headers.delete(goneId) } catch { /* index best effort */ }
    try { if (registry.sessionPaths && typeof registry.sessionPaths.delete === 'function') registry.sessionPaths.delete(goneId) } catch { /* legacy index best effort */ }
    for (const entity of registryEntities(registry)) {
      try {
        if (typeof entity.detachSession === 'function' && workspaceAccountsSession(entity, goneId)) await entity.detachSession(goneId)
      } catch { /* accounting repair best effort */ }
    }
    try {
      if (Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(goneId) && typeof registry.unarchiveSession === 'function') {
        await registry.unarchiveSession(goneId)
      }
    } catch { /* archive repair best effort */ }
    try {
      if (Array.isArray(registry.pinnedSessionIds) && registry.pinnedSessionIds.includes(goneId) && typeof registry.unpinSession === 'function') {
        await registry.unpinSession(goneId)
      }
    } catch { /* pin repair best effort */ }
  }
}

/** Attach cascade/residual details to a successful deletion result. */
function withDeletionDetails(value, cleanup) {
  const cascadedIds = value.deletedIds.filter(memberId => memberId !== value.sessionId)
  if (cascadedIds.length > 0) value.cascadedIds = cascadedIds
  if (cleanup && cleanup.residual.length > 0) value.residualIds = [...cleanup.residual]
  if (cleanup && cleanup.warnings.length > 0) value.warnings = [...cleanup.warnings]
  return value
}

/**
 * Remove one stored context artifact (a subagent/side descendant or an orphan
 * subagent root). Contexts are never part of workspace accounting, archive or
 * pin membership, so only their own log, their registry index entries and the
 * plugin caches have to go. Prefer the persistence deletion reservation (it
 * takes the write lock and notifies derived indexes); DSH 0.3 falls back to
 * removing the context directory.
 */
async function deleteContextArtifact(ctx, id, located) {
  const registry = service(ctx, 'workspaceRegistry')
  const persistence = service(ctx, 'sessionPersistence')
  const dir = dirname(located.logPath)
  detachLive(ctx, id)
  if (persistence && typeof persistence.reserveDeletion === 'function') {
    let capabilities
    try { capabilities = typeof persistence.capabilities === 'function' ? persistence.capabilities() : undefined } catch { capabilities = undefined }
    if (capabilities && capabilities.delete !== true) {
      throw fail('delete-unsupported', `The active session backend does not support deleting stored sessions: ${id}`)
    }
    let reservation
    try {
      reservation = await persistence.reserveDeletion(id)
    } catch (error) {
      const message = deletionErrorMessage(error)
      if (error && error.code === 'SESSION_DELETE_UNSUPPORTED') {
        throw fail('delete-unsupported', `The active session backend does not support deleting stored sessions: ${message}`)
      }
      throw fail('delete-busy', `Cannot delete session ${id}: ${message}`)
    }
    try {
      await reservation.delete()
    } catch (error) {
      try { if (reservation && typeof reservation.release === 'function') await reservation.release() } catch { /* reservation already gone */ }
      throw fail(error && error.code ? error.code : 'delete-failed', `Cannot delete session ${id}: ${deletionErrorMessage(error)}`)
    }
  } else {
    try {
      await rm(dir, { recursive: true, force: true })
    } catch (error) {
      throw fail('delete-failed', `Cannot delete session ${id}: ${deletionErrorMessage(error)}`)
    }
  }
  if (registry) {
    try { registry.headers && typeof registry.headers.delete === 'function' && registry.headers.delete(id) } catch { /* index best effort */ }
    try { registry.sessionPaths && typeof registry.sessionPaths.delete === 'function' && registry.sessionPaths.delete(id) } catch { /* legacy index best effort */ }
  }
  forgetSessionCaches(id)
  if (await storedSessionExists(ctx, id)) {
    throw fail('delete-failed', `The session log still exists after deletion: ${id}`)
  }
}

/**
 * Try to remove contexts a registry deletion left behind. Each context is
 * rechecked: a still-running or still-locked context is reported as residual
 * instead of being removed behind a live holder.
 */
async function deleteResidualContexts(ctx, contextIds) {
  const cleaned = []
  const residual = []
  const warnings = []
  for (const contextId of contextIds) {
    if (!(await storedSessionExists(ctx, contextId))) { cleaned.push(contextId); continue }
    if (isRunning(ctx, contextId)) {
      residual.push(contextId)
      warnings.push(`Subagent context ${contextId} is still running and was left in place`)
      continue
    }
    try {
      const located = await locateSession(ctx, contextId)
      if (!followsParentLifecycle(located.header)) {
        residual.push(contextId)
        warnings.push(`Session ${contextId} is not a dependent context and was left untouched`)
        continue
      }
      await deleteContextArtifact(ctx, contextId, located)
      cleaned.push(contextId)
    } catch (error) {
      if (!(await storedSessionExists(ctx, contextId))) { cleaned.push(contextId); continue }
      residual.push(contextId)
      warnings.push(`Subagent context ${contextId} could not be removed: ${deletionErrorMessage(error)}`)
    }
  }
  return { cleaned, residual, warnings }
}

/**
 * Delete a subagent context tree without a cooperative registry: an orphan
 * root (its creator is already gone) or a registry without the DSH 0.4
 * deleteSession API. Descendants are removed deepest-first and the root last,
 * so a failure leaves the root in place as the retry entry instead of creating
 * new orphan rows.
 */
async function deleteContextTreeDirectly(ctx, id, located, descendants) {
  const activeIds = descendants.filter(childId => isRunning(ctx, childId))
  if (activeIds.length > 0) {
    throw fail('session-active', `The session still has active subagent work (${activeIds.join(', ')}); stop it in DSH before deleting it`)
  }
  const removed = []
  for (const childId of [...descendants].reverse()) {
    try {
      const childLocated = await locateSession(ctx, childId)
      if (!followsParentLifecycle(childLocated.header)) {
        throw fail('delete-failed', `session ${childId} is not a dependent context`)
      }
      await deleteContextArtifact(ctx, childId, childLocated)
      removed.push(childId)
    } catch (error) {
      const already = removed.length > 0 ? ` (${removed.length} descendant context(s) were already removed before this failure)` : ''
      throw fail(error && error.code ? error.code : 'delete-failed', `Cannot delete session ${id}: failed to delete its subagent context ${childId}: ${deletionErrorMessage(error)}${already}`)
    }
  }
  try {
    await deleteContextArtifact(ctx, id, located)
  } catch (error) {
    const already = removed.length > 0 ? ` (${removed.length} descendant context(s) were already removed before this failure)` : ''
    throw fail(error && error.code ? error.code : 'delete-failed', `${deletionErrorMessage(error)}${already}`)
  }
  return withDeletionDetails({ sessionId: id, deleted: true, deletedIds: [id, ...descendants] }, null)
}

/**
 * Delete a single ordinary root without registry.deleteSession: the DSH 0.4
 * pre-release and 0.3 fallback. Uses the persistence reservation (which still
 * notifies derived indexes) and releases workspace accounting first.
 */
async function deleteOrdinaryRootFallback(ctx, id, located, registry) {
  const persistence = persistenceOf(ctx)
  const dir = dirname(located.logPath)
  detachLive(ctx, id)
  if (typeof persistence.reserveDeletion === 'function') {
    // DSH 0.4 alpha.1: deletion goes through the persistence service. The
    // reservation holds the write lock, then the accounting is released and
    // the backend removes its own artifact. SQLite reports delete: false.
    let capabilities
    try { capabilities = typeof persistence.capabilities === 'function' ? persistence.capabilities() : undefined } catch { capabilities = undefined }
    if (capabilities && capabilities.delete !== true) {
      throw fail('delete-unsupported', 'The active session backend does not support deleting stored sessions.')
    }
    let reservation
    try {
      reservation = await persistence.reserveDeletion(id)
    } catch (error) {
      const message = deletionErrorMessage(error)
      if (error && error.code === 'SESSION_DELETE_UNSUPPORTED') {
        throw fail('delete-unsupported', `The active session backend does not support deleting stored sessions: ${message}`)
      }
      throw fail('delete-busy', `Cannot delete session ${id}: ${message}`)
    }
    const previousHolders = registryEntities(registry).filter(entity => workspaceAccountsSession(entity, id))
    try {
      if (registry && Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(id) && typeof registry.unarchiveSession === 'function') {
        await registry.unarchiveSession(id)
      }
      if (registry) {
        for (const entity of registryEntities(registry)) {
          if (typeof entity.detachSession === 'function') await entity.detachSession(id)
        }
        try { registry.headers && registry.headers.delete(id) } catch { /* index best effort */ }
        try { registry.sessionPaths && registry.sessionPaths.delete(id) } catch { /* legacy index best effort */ }
      }
      await reservation.delete()
    } catch (error) {
      try { if (reservation && typeof reservation.release === 'function') await reservation.release() } catch { /* reservation already gone */ }
      for (const entity of previousHolders) {
        try {
          if (!workspaceAccountsSession(entity, id) && typeof entity.attachSession === 'function') await entity.attachSession(id)
        } catch { /* accounting rollback best effort */ }
      }
      throw fail(error && error.code ? error.code : 'delete-failed', `Cannot delete session ${id}: ${deletionErrorMessage(error)}`)
    }
    forgetSessionCaches(id)
    return
  }
  // DSH 0.3: no deletion reservation API; remove the directory after
  // releasing accounting exactly as before.
  try {
    if (registry && Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(id)) {
      await registry.unarchiveSession(id)
    }
  } catch { /* ignore */ }
  if (registry) {
    try { registry.headers && registry.headers.delete(id) } catch { /* ignore */ }
    try { registry.sessionPaths && registry.sessionPaths.delete(id) } catch { /* ignore */ }
    for (const entity of registryEntities(registry)) {
      try { if (typeof entity.detachSession === 'function') await entity.detachSession(id) } catch { /* ignore */ }
    }
  }
  await rm(dir, { recursive: true, force: true })
  forgetSessionCaches(id)
}

/**
 * Permanently delete one session tree. A subagent context whose creator is
 * still stored is refused; an orphan context may be removed on its own.
 * Deleting any normal root removes all transitive subagent/side descendants.
 *
 * DSH 0.4.0-alpha.2+ registry.deleteSession is still used first because it
 * stops live work and clears accounting, archive and pin membership. The
 * plugin does not trust its return value for completeness: it rechecks the
 * stored members and removes any descendant the registry left behind. Older
 * DSH builds without that API use the plugin's own cascade instead of the
 * old single-artifact deletion.
 */
async function deleteSessionTree(ctx, id, located) {
  const header = located.header || {}
  const registry = service(ctx, 'workspaceRegistry')
  const isSubagentRoot = header.origin === 'subagent'
  const headers = await storedSessionHeaders(ctx)
  const descendants = collectDependentDescendants(id, headers)
  const orderedMembers = [id, ...descendants]

  if (registry && typeof registry.deleteSession === 'function') {
    let registryDeleted
    try {
      registryDeleted = await registry.deleteSession(id)
    } catch (error) {
      const mapped = mapRegistryDeleteError(id, error)
      const present = new Set()
      for (const memberId of orderedMembers) {
        if (await storedSessionExists(ctx, memberId)) present.add(memberId)
      }
      if (!present.has(id)) {
        // The registry removed the root before failing on a descendant. The
        // user's delete did take effect; finish the contexts it left behind.
        const cleanup = await deleteResidualContexts(ctx, descendants.filter(memberId => present.has(memberId)))
        const gone = new Set(orderedMembers.filter(memberId => !present.has(memberId)))
        for (const memberId of cleanup.cleaned) gone.add(memberId)
        gone.add(id)
        const deletedIds = orderedMembers.filter(memberId => gone.has(memberId))
        await forgetRegistryReferences(ctx, deletedIds)
        for (const memberId of deletedIds) forgetSessionCaches(memberId)
        return withDeletionDetails({ sessionId: id, deleted: true, deletedIds }, cleanup)
      }
      const alreadyGone = orderedMembers.filter(memberId => !present.has(memberId))
      await forgetRegistryReferences(ctx, alreadyGone)
      for (const memberId of alreadyGone) forgetSessionCaches(memberId)
      // A stale registry index can still claim a deleted creator exists. The
      // persistence check above is authoritative for the plugin's own cleanup:
      // an orphan context must stay deletable by its user.
      const parentId = header.parentSession
      const parentGone = typeof parentId !== 'string' || parentId.length === 0 || !(await storedSessionExists(ctx, parentId))
      if (isSubagentRoot && mapped.code === 'subagent-context' && parentGone) {
        return await deleteContextTreeDirectly(ctx, id, located, descendants)
      }
      throw mapped
    }

    const returnedIds = normalizeDeletedIds(registryDeleted)
    const present = new Set()
    for (const memberId of orderedMembers) {
      if (await storedSessionExists(ctx, memberId)) present.add(memberId)
    }
    if (present.has(id)) {
      throw fail('delete-failed', `Cannot delete session ${id}: the workspace registry reported success but the session is still stored`)
    }
    const cleanup = await deleteResidualContexts(ctx, descendants.filter(memberId => present.has(memberId)))
    const gone = new Set(orderedMembers.filter(memberId => !present.has(memberId)))
    for (const memberId of cleanup.cleaned) gone.add(memberId)
    for (const memberId of returnedIds) {
      if (!gone.has(memberId) && !(await storedSessionExists(ctx, memberId))) gone.add(memberId)
    }
    gone.add(id)
    const deletedIds = orderedMembers.filter(memberId => gone.has(memberId))
    for (const memberId of gone) if (!deletedIds.includes(memberId)) deletedIds.push(memberId)
    await forgetRegistryReferences(ctx, deletedIds)
    for (const memberId of deletedIds) forgetSessionCaches(memberId)
    return withDeletionDetails({ sessionId: id, deleted: true, deletedIds }, cleanup)
  }

  // DSH 0.3.x and 0.4.0-alpha.1 have no registry.deleteSession. The old
  // fallback removed only the requested artifact; cascade here instead.
  if (isSubagentRoot) {
    return await deleteContextTreeDirectly(ctx, id, located, descendants)
  }
  if (descendants.length > 0) {
    const activeIds = descendants.filter(childId => isRunning(ctx, childId))
    if (activeIds.length > 0) {
      throw fail('session-active', `The session still has active subagent work (${activeIds.join(', ')}); stop it in DSH before deleting the parent`)
    }
    const removed = []
    for (const childId of [...descendants].reverse()) {
      try {
        const childLocated = await locateSession(ctx, childId)
        if (!followsParentLifecycle(childLocated.header)) {
          throw fail('delete-failed', `session ${childId} is not a dependent context`)
        }
        await deleteContextArtifact(ctx, childId, childLocated)
        removed.push(childId)
      } catch (error) {
        const already = removed.length > 0 ? ` (${removed.length} descendant context(s) were already removed before this failure)` : ''
        throw fail(error && error.code ? error.code : 'delete-failed', `Cannot delete session ${id}: failed to delete its subagent context ${childId}: ${deletionErrorMessage(error)}${already}`)
      }
    }
    try {
      await deleteOrdinaryRootFallback(ctx, id, located, registry)
    } catch (error) {
      const already = removed.length > 0 ? ` (${removed.length} descendant context(s) were already removed before this failure)` : ''
      throw fail(error && error.code ? error.code : 'delete-failed', `${deletionErrorMessage(error)}${already}`)
    }
    return { sessionId: id, deleted: true, deletedIds: [id, ...descendants], cascadedIds: [...removed].reverse() }
  }
  await deleteOrdinaryRootFallback(ctx, id, located, registry)
  return { sessionId: id, deleted: true, deletedIds: [id] }
}

async function deleteOne(ctx, id) {
  if (isRunning(ctx, id)) throw fail('session-running', `Session is running and cannot be deleted: ${id}`)
  let located
  try {
    located = await locateSession(ctx, id)
  } catch (error) {
    if (persistenceBackendKind(ctx) !== 'jsonl') {
      throw fail('backend-unsupported', 'This prerelease supports the JSONL session backend only. A non-JSONL backend (for example SQLite) is active, so no session files were changed.')
    }
    throw error
  }
  const header = located.header || {}
  if (header.origin === 'subagent') {
    // A child follows its creator's lifecycle. A child whose creator still
    // exists is refused; once the creator is gone the orphan may be removed.
    const parentId = header.parentSession
    if (await storedSessionExists(ctx, parentId)) {
      throw fail('subagent-context', 'This is a subagent context of its parent session; delete the parent session to remove its contexts together')
    }
  }
  return await deleteSessionTree(ctx, id, located)
}

/**
 * Delete a batch of selected sessions. A selected dependent context whose
 * ancestor is selected too is covered by that ancestor's cascade rather than
 * deleted first (children are commonly newer and sort before their parent).
 * After the roots finish, a covered context that somehow survived is retried
 * as an orphan, so a partial registry cascade cannot leave permanent rows.
 */
async function deleteMany(ctx, ids) {
  const headers = await storedSessionHeaders(ctx)
  const byId = new Map(headers.map(header => [header.id, header]))
  const requested = new Set(ids.filter(id => typeof id === 'string'))
  const selectedAncestor = id => {
    const seen = new Set([id])
    let current = byId.get(id)
    let selected
    while (current && followsParentLifecycle(current)) {
      const parentId = current.parentSession
      if (typeof parentId !== 'string' || parentId.length === 0 || seen.has(parentId)) break
      seen.add(parentId)
      // Keep climbing: when several ancestors are selected, the highest one
      // is the root that actually executes the deletion and its cascade.
      if (requested.has(parentId)) selected = parentId
      current = byId.get(parentId)
    }
    return selected
  }
  const results = new Array(ids.length)
  const deferred = new Set()
  for (let index = 0; index < ids.length; index += 1) {
    if (selectedAncestor(ids[index]) !== undefined) deferred.add(index)
  }
  for (let index = 0; index < ids.length; index += 1) {
    if (deferred.has(index)) continue
    const id = ids[index]
    try {
      results[index] = { id, ok: true, value: await deleteOne(ctx, id) }
    } catch (error) {
      results[index] = { id, ok: false, error: { code: error.code || 'failed', message: error.message || String(error) } }
    }
  }
  for (let index = 0; index < ids.length; index += 1) {
    if (!deferred.has(index)) continue
    const id = ids[index]
    if (!(await storedSessionExists(ctx, id))) {
      const by = selectedAncestor(id)
      results[index] = { id, ok: true, value: { sessionId: id, deleted: true, deletedIds: [id], ...(by ? { cascadedBy: by } : {}) } }
      forgetSessionCaches(id)
      continue
    }
    try {
      results[index] = { id, ok: true, value: await deleteOne(ctx, id) }
    } catch (error) {
      results[index] = { id, ok: false, error: { code: error.code || 'failed', message: error.message || String(error) } }
    }
  }
  return results
}

/**
 * Replace one existing local log while restoring an archive. Unlike the
 * user-facing deleteOne this never cascades to descendants of an ordinary
 * session and never refuses a subagent context whose parent is present: the
 * archive is about to write that exact id again. An ordinary session follows
 * the historical replacement path (release accounting, then re-register on
 * import); a subagent context never touched workspace accounting at all.
 */
async function deleteLocalForRestore(ctx, id) {
  const registry = service(ctx, 'workspaceRegistry')
  const persistence = persistenceOf(ctx)
  const located = await locateSession(ctx, id)
  const subagent = Boolean(located.header && located.header.origin === 'subagent')
  const dir = dirname(located.logPath)
  detachLive(ctx, id)
  if (registry) {
    // Drop only in-memory lookup indexes for both kinds of logs so the import
    // below does not mistake the removed copy for a live id conflict. A
    // subagent context is never in a workspace account, so nothing else is
    // released for it.
    try { registry.headers && typeof registry.headers.delete === 'function' && registry.headers.delete(id) } catch { /* index best effort */ }
    try { registry.sessionPaths && typeof registry.sessionPaths.delete === 'function' && registry.sessionPaths.delete(id) } catch { /* legacy index best effort */ }
    if (!subagent) {
      try {
        if (Array.isArray(registry.archivedSessionIds) && registry.archivedSessionIds.includes(id) && typeof registry.unarchiveSession === 'function') await registry.unarchiveSession(id)
      } catch { /* best effort */ }
      for (const entity of registryEntities(registry)) {
        try { if (typeof entity.detachSession === 'function') await entity.detachSession(id) } catch { /* best effort */ }
      }
    }
  }
  if (typeof persistence.reserveDeletion === 'function') {
    let capabilities
    try { capabilities = typeof persistence.capabilities === 'function' ? persistence.capabilities() : undefined } catch { capabilities = undefined }
    if (capabilities && capabilities.delete !== true) {
      throw fail('delete-unsupported', 'The active session backend does not support replacing stored sessions.')
    }
    let reservation
    try {
      reservation = await persistence.reserveDeletion(id)
    } catch (error) {
      throw fail('delete-busy', `Cannot replace local session ${id}: ${error && error.message ? error.message : String(error)}`)
    }
    try {
      await reservation.delete()
    } catch (error) {
      try { if (typeof reservation.release === 'function') await reservation.release() } catch { /* ignore */ }
      throw fail('delete-failed', `Cannot replace local session ${id}: ${error && error.message ? error.message : String(error)}`)
    }
  } else {
    await rm(dir, { recursive: true, force: true })
  }
  forgetSessionCaches(id)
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
  const sourceFamily = dshFamilyOf(ctx)
  const envelope = archiveEnvelope(sourceFamily)
  const exportedWorkspaces = new Map()
  const exportTime = new Date().toISOString()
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
    const owner = owningWorkspaceEntityFor(ctx, id, header.cwd)
    const workspaceModel = owner ? workspaceArchiveModel(ctx, owner) : null
    if (workspaceModel) exportedWorkspaces.set(workspaceModel.key, workspaceModel)
    const manifest = {
      schema: 1,
      kind: 'dsh-session-export',
      ...envelope,
      workspace: workspaceModel,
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
  members.push({
    name: 'dsh-session-manager.json',
    data: Buffer.from(JSON.stringify({
      ...envelope,
      kind: 'dsh-session-manager-export',
      exportedAt: exportTime,
      workspaces: [...exportedWorkspaces.values()],
    }, null, 2), 'utf8'),
  })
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

function normalizeImportedSessionId(rawId) {
  if (typeof rawId !== 'string' || rawId.length === 0 || rawId === 'session-') return `session-${randomUUID()}`
  return rawId.startsWith('session-') ? rawId : `session-${rawId}`
}

async function importedSessionIdTaken(root, registry, id) {
  return registryKnowsSession(registry, id) || (await bucketsContaining(root, id)).length > 0
}

// Imported logs can be subagent or side sessions whose events mention their
// own session id (job ownership, tool call ownership, and similar). When the
// importer has to change the id, rewrite those references without touching
// ordinary message text or tool payloads.
function rewriteImportedEventSessionIds(body, oldId, newId) {
  if (!body.includes(oldId)) return body
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  return body.split('\n').map(line => {
    if (!line || !line.includes(oldId)) return line
    let event
    try { event = JSON.parse(line) } catch { return line }
    if (!isObject(event) || !isObject(event.data)) return line
    let changed = false
    const replace = (target, key) => {
      if (isObject(target) && target[key] === oldId) {
        target[key] = newId
        changed = true
      }
    }
    const data = event.data
    replace(data, 'owner')
    replace(data, 'sessionId')
    replace(data, 'parentSession')
    replace(data.request, 'sessionId')
    replace(data.toolCall, 'owner')
    replace(data.source, 'sessionId')
    replace(data.message && data.message.source, 'sessionId')
    return changed ? JSON.stringify(event) : line
  }).join('\n')
}

async function importArchive(ctx, buffer, targetValue, options = {}) {
  const hasRecordedWorkspace = (typeof options.recordedWorkspaceId === 'string' && options.recordedWorkspaceId.trim().length > 0)
    || recordedWorkspaceTitle(options.recordedWorkspaceTitle).length > 0
  const target = hasRecordedWorkspace
    ? await resolveRecordedWorkspaceTarget(ctx, targetValue, options)
    : await resolveWorkspaceTarget(ctx, targetValue, options)
  const kind = buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50 ? 'zip' : (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b ? 'targz' : undefined)
  if (!kind) throw fail('import-invalid-package', 'Not a .zip or .tar.gz archive')
  const entries = readArchive(buffer)
  const packages = findSessionPackages(entries)
  if (packages.length === 0) throw fail('import-invalid-package', 'No session log or manifest found in the archive')
  const root = sessionsRoot(ctx)
  const compression = localCompression(ctx)
  const registry = service(ctx, 'workspaceRegistry')
  const targetFamily = dshFamilyOf(ctx)
  const modernTarget = targetFamily === 'modern'
  const targetEnvironmentId = modernTarget && target.entity && typeof target.entity.defaultEnvironmentId === 'string' && target.entity.defaultEnvironmentId.length > 0
    ? target.entity.defaultEnvironmentId
    : null
  const restored = []
  const drafts = []
  const warnings = []
  const warningText = error => error && error.message ? error.message : String(error)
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
    const sourceId = typeof header.id === 'string' && header.id.length > 0 ? header.id : null
    // A sync restore asks for subagent contexts to keep their identity. A
    // manual single-session import still turns an exported context into a
    // standalone root session (issue #1), which is why this is opt-in and only
    // honored for a log whose durable origin is `subagent` and whose parent is
    // recorded. The parent and child keep their original ids: both sides of
    // the DSH lineage (header.parentSession and the parent's subagent catalog)
    // refer to them by id.
    const wantsSubagent = options.preserveSubagent === true && header.origin === 'subagent'
    const preserveSubagent = wantsSubagent && sourceId !== null && typeof header.parentSession === 'string' && header.parentSession.length > 0
    if (wantsSubagent && !preserveSubagent) {
      warnings.push(`${sourceId || header.id || 'session'}: subagent context has no usable id or parentSession; imported as a standalone session`)
    }
    let id
    if (preserveSubagent) {
      // DSH subagent contexts keep their own native id, usually a bare UUID
      // without the `session-` prefix of root sessions. A sync restore must
      // preserve that id verbatim: the parent log's subagent catalog and
      // header.parentSession lineage refer to it by id, and runRestore expects
      // the archived id to come back unchanged. Reassigning or prefixing it
      // would orphan the context and fail the restore.
      id = sourceId
      if (await importedSessionIdTaken(root, registry, id)) {
        throw fail('import-id-conflict', `Cannot restore subagent context ${id}: the id is already in use here, and reassigning it would break its parent-child references`)
      }
    } else {
      id = normalizeImportedSessionId(header.id)
      if (await importedSessionIdTaken(root, registry, id)) {
        let allocated = false
        for (let attempt = 0; attempt < 16; attempt += 1) {
          const candidate = `session-${randomUUID()}`
          if (!(await importedSessionIdTaken(root, registry, candidate))) { id = candidate; allocated = true; break }
        }
        if (!allocated) throw fail('import-id-unavailable', 'Could not allocate a unique session id for the imported archive')
      }
    }
    const nextHeader = {
      ...header,
      id,
      cwd: target.canonical,
      isSeeded: preserveSubagent ? header.isSeeded === true : (header.isSeeded === undefined ? true : header.isSeeded),
      // v4 headers require delegationDepth. A preserved subagent context keeps
      // its depth, origin, parentSession and agentPreset so DSH still resolves
      // it as a child of its parent; a standalone imported session becomes a
      // root session and drops the markers that make DSH hide or reject it.
      delegationDepth: preserveSubagent
        ? (typeof header.delegationDepth === 'number' && Number.isFinite(header.delegationDepth) && header.delegationDepth > 0 ? header.delegationDepth : 1)
        : 0,
    }
    if (preserveSubagent) {
      nextHeader.origin = 'subagent'
      nextHeader.parentSession = header.parentSession
    } else {
      delete nextHeader.origin
      delete nextHeader.parentSession
    }
    if (modernTarget) {
      // DSH 0.4 validates headers strictly; drop legacy-only keys its schema
      // does not admit while keeping every field both versions share.
      const allowed = new Set(['type', 'version', 'id', 'createdAt', 'isSeeded', 'delegationDepth', 'cwd', 'parentSession', 'origin', 'agentPreset'])
      for (const key of Object.keys(nextHeader)) if (!allowed.has(key)) delete nextHeader[key]
    }
    const logName = sessionLogName(nextHeader.version, compression)
    const importedBody = sourceId && sourceId !== id ? rewriteImportedEventSessionIds(body, sourceId, id) : body
    const nextText = JSON.stringify(nextHeader) + importedBody
    let finalText = nextText
    let conversion = { removed: 0, retargeted: 0, markedIgnorable: 0, reactivated: 0 }
    try {
      const converted = convertLogText(nextText, { target: targetFamily, environmentId: targetEnvironmentId || undefined })
      finalText = converted.text
      conversion = {
        removed: converted.removed || 0,
        retargeted: converted.retargeted || 0,
        markedIgnorable: converted.markedIgnorable || 0,
        reactivated: converted.reactivated || 0,
      }
    } catch (error) {
      throw fail('import-version-convert-failed', `Cannot convert the session for ${modernTarget ? 'DSH 0.4.x' : 'DSH 0.3.x'}: ${error && error.message ? error.message : String(error)}`)
    }
    const dir = join(root, projectKey(target.canonical), encodeSegment(id))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, logName), encodeLog(finalText, compression === 'zstd'))
    for (const sibling of entries) {
      if (!sibling.name.startsWith(pkg.base) || sibling.name === pkg.log.name) continue
      if (sibling.name.endsWith('/manifest.json') || sibling.name.endsWith('/draft.json')) continue
      const rel = sibling.name.slice(pkg.base.length)
      if (!rel || !safeMember(rel)) continue
      const destination = join(dir, ...rel.split('/'))
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, sibling.data)
    }
    const registerWarning = (stage, error) => warnings.push(`${id} ${stage}: ${warningText(error)}`)
    if (registry) {
      try { registry.headers && registry.headers.set(id, nextHeader) } catch (error) { registerWarning('headers', error) }
      try { registry.sessionPaths && registry.sessionPaths.set(id, target.canonical) } catch (error) { registerWarning('sessionPaths', error) }
    }
    // A subagent context is never a member of the workspace account: DSH
    // associates it with its parent session through parentSession / lineage.
    // Adding it as a top-level workspace member would make it visible as a
    // duplicate root conversation and change the account's ordering.
    if (!preserveSubagent && target.entity && typeof target.entity.attachSession === 'function') {
      try {
        const attached = target.entity.attachSession(id)
        if (attached && typeof attached.catch === 'function') await attached
      } catch (error) { registerWarning('attach', error) }
    }
    const manifest = pkg.manifest || {}
    if (!preserveSubagent && manifest.archived === true && registry && typeof registry.archiveSession === 'function') {
      try { await registry.archiveSession(id) } catch (error) { registerWarning('archive', error) }
    }
    const draftName = manifest.draftName || (entries.some(item => item.name === `${pkg.base}draft.json`) ? 'draft.json' : undefined)
    if (draftName) {
      const draft = entries.find(item => item.name === `${pkg.base}${draftName}`)
      if (draft && draft.data.length > 0) drafts.push({ sessionId: id, raw: draft.data.toString('utf8') })
    }
    restored.push({
      sessionId: id,
      cwd: target.canonical,
      logName,
      archived: !preserveSubagent && manifest.archived === true,
      subagent: preserveSubagent,
      parentSessionId: preserveSubagent ? header.parentSession : null,
      delegationDepth: nextHeader.delegationDepth,
      converted: {
        target: targetFamily,
        removedEnvironmentEvents: conversion.removed,
        retargetedEnvironmentEvents: conversion.retargeted,
        markedIgnorableEnvironmentEvents: conversion.markedIgnorable || 0,
        reactivatedEnvironmentEvents: conversion.reactivated || 0,
      },
    })
  }
  if (restored.length === 0) throw fail('import-invalid-package', 'The archive contained no readable session')
  return { ok: true, sessions: restored, drafts, warnings }
}

// ---------------------------------------------------------------------------
// Session merge.
// ---------------------------------------------------------------------------

/**
 * Presets a merged session can be asked to run under. The live Agent preset
 * registry is authoritative; when it is unavailable the header presets seen
 * in existing sessions are offered instead.
 */
async function mergePresetOptions(ctx, sessions) {
  const presets = []
  let presetAliases = {}
  let defaultPreset = null
  const registry = service(ctx, 'agentPresets')
  if (registry && typeof registry.list === 'function') {
    try {
      const rows = await registry.list()
      const declaredIds = new Set(Array.isArray(rows) ? rows.map(row => row && row.id).filter(id => typeof id === 'string') : [])
      // DSH 0.4.1 removed the shipped Creator preset and treats historical
      // `cordis` as an alias of `standard`, unless the profile declares its own
      // `cordis` preset. Only that deployment-reported alias is applied; no
      // other preset ids are merged or rewritten.
      if (!declaredIds.has('cordis') && declaredIds.has('standard')) presetAliases = { cordis: 'standard' }
      let declaredDefault = null
      try { declaredDefault = typeof registry.defaultId === 'string' ? registry.defaultId : null } catch { /* optional */ }
      if (typeof declaredDefault === 'string' && declaredDefault.length > 0) defaultPreset = declaredDefault
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row || typeof row.id !== 'string' || row.id.length === 0) continue
        if (typeof row.broken === 'string' && row.broken.length > 0) continue
        presets.push({
          id: row.id,
          name: typeof row.name === 'string' && row.name.length > 0 ? row.name : row.id,
          description: typeof row.description === 'string' ? row.description : '',
          order: typeof row.order === 'number' ? row.order : null,
          isDefault: row.isDefault === true || (typeof declaredDefault === 'string' && row.id === declaredDefault),
        })
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-session-manager-enhanced: cannot list agent presets: ${error?.message || error}`)
    }
  }
  if (presets.length === 0) {
    for (const session of sessions || []) {
      if (typeof session.agentPreset !== 'string' || session.agentPreset.length === 0) continue
      if (presets.some(preset => preset.id === session.agentPreset)) continue
      presets.push({ id: session.agentPreset, name: session.agentPreset, description: '', order: null, isDefault: false })
    }
  }
  if (!defaultPreset && presets.length > 0) {
    const preferred = presets.find(preset => preset.isDefault) || presets[0]
    defaultPreset = preferred.id
    preferred.isDefault = true
  }
  return { presets, defaultPreset, presetAliases }
}

async function mergeOptions(ctx) {
  const listed = await listSessions(ctx)
  const { presets, defaultPreset, presetAliases } = await mergePresetOptions(ctx, listed.sessions)
  const live = new Set()
  const sessions = []
  for (const session of listed.sessions) {
    live.add(session.id)
    // Subagent contexts are part of their parent's history, not standalone
    // conversations; merging them as participants would corrupt their lineage.
    if (session.subagent === true) continue
    if (session.running) { sessions.push(session); continue }
    const stamp = `${session.sizeBytes}:${session.createdAt}:${session.version}`
    const cached = PRESET_CACHE.get(session.id)
    if (cached && cached.stamp === stamp) { sessions.push({ ...session, agentPreset: cached.preset, timeRange: cached.timeRange }); continue }
    try {
      const log = await readMergeLog(ctx, session.id)
      const preset = resolvePresetId(effectivePresetOf(log.header, log.events), presetAliases) || resolvePresetId(session.agentPreset, presetAliases)
      const timeRange = sessionTimeRange(log.header, log.events)
      PRESET_CACHE.set(session.id, { stamp, preset, timeRange })
      sessions.push({ ...session, agentPreset: preset, timeRange })
    } catch {
      const point = typeof session.createdAt === 'number' ? session.createdAt : 0
      sessions.push({ ...session, agentPreset: resolvePresetId(session.agentPreset, presetAliases), timeRange: { start: point, end: point } })
    }
  }
  for (const id of [...PRESET_CACHE.keys()]) if (!live.has(id)) PRESET_CACHE.delete(id)
  return { ok: true, version: VERSION, presets, defaultPreset, sessions, workspaces: listed.workspaces }
}

/** Read and decode one session log as plain header + events for the merge engine. */
async function readMergeLog(ctx, id) {
  if (typeof id !== 'string' || id.length === 0) throw fail('session-id-required', 'sessionId is required')
  if (isRunning(ctx, id)) throw fail('session-running', `Session is running and cannot be merged: ${id}`)
  const located = await locateSession(ctx, id)
  let raw
  try {
    raw = await readFile(located.logPath)
  } catch {
    throw fail('artifact-missing', `The session log is missing: ${located.logPath}`)
  }
  if (located.header && located.header.version !== 4) {
    throw fail('merge-invalid-log', `Only session format v4 can be merged (session ${id} is v${String(located.header.version)})`)
  }
  let text
  try {
    text = decodeLog(raw, located.logPath.endsWith('.zstd'))
  } catch (error) {
    throw fail('merge-invalid-log', `Cannot decode session ${id}: ${error?.message || error}`)
  }
  const lines = text.split('\n')
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) throw fail('merge-invalid-log', `The session log is empty: ${id}`)
  let header
  let events
  try {
    header = JSON.parse(lines[0])
    events = lines.slice(1).map(line => JSON.parse(line))
  } catch (error) {
    throw fail('merge-invalid-log', `Cannot parse session ${id}: ${error?.message || error}`)
  }
  return { id, header, events }
}

async function mergeSessions(ctx, body) {
  const requested = body && body.sourceIds
  if (!Array.isArray(requested) || requested.length === 0) throw fail('nothing-selected', 'No source session selected')
  if (requested.some(id => typeof id !== 'string' || id.length === 0)) throw fail('merge-invalid-request', 'Invalid source session id')
  const sourceIds = [...new Set(requested)]
  if (sourceIds.length !== requested.length) throw fail('merge-invalid-request', 'Duplicated source session')
  const targetId = body.targetId
  if (typeof targetId !== 'string' || targetId.length === 0) throw fail('merge-invalid-request', 'A target session is required')
  if (sourceIds.includes(targetId)) throw fail('merge-invalid-request', 'The target session cannot be one of the source sessions')

  const participants = [targetId, ...sourceIds]
  const expected = new Set(participants)
  let order = body.order === undefined ? participants.slice() : body.order
  if (!Array.isArray(order) || order.length !== participants.length
    || new Set(order).size !== order.length
    || order.some(id => typeof id !== 'string' || !expected.has(id))) {
    throw fail('merge-invalid-request', 'The order must list every participating session exactly once')
  }
  const requestedPreset = typeof body.preset === 'string' ? body.preset.trim() : ''
  if (requestedPreset.length === 0) throw fail('merge-invalid-request', 'An Agent preset must be selected')

  // A directory can be the main directory of several workspaces, or one of
  // several directories owned by the same workspace. Bind a UI selection by
  // workspace id and validate the directory as a member of that workspace.
  // Legacy callers that send only targetPath still work for an unambiguous
  // path; an ambiguous path must not silently attach the result to the first
  // matching workspace.
  const requestedWorkspaceId = typeof body.targetWorkspaceId === 'string' ? body.targetWorkspaceId.trim() : ''
  const workspace = await resolveWorkspaceTarget(ctx, body.targetPath, { workspaceId: requestedWorkspaceId, strictAmbiguity: true })
  const listed = await listSessions(ctx)
  const { presets, presetAliases } = await mergePresetOptions(ctx, listed.sessions)
  const preset = resolvePresetId(requestedPreset, presetAliases)
  if (presets.length > 0 && !presets.some(row => row.id === preset)) {
    throw fail('merge-preset-invalid', `The Agent preset is not available: ${preset}`)
  }
  for (const id of participants) {
    if (isRunning(ctx, id)) throw fail('session-running', `Session is running and cannot be merged: ${id}`)
  }

  const loaded = new Map()
  for (const id of new Set(participants)) {
    const log = await readMergeLog(ctx, id)
    if (log.header && log.header.origin === 'subagent') {
      throw fail('merge-invalid-request', `A subagent context cannot be merged as a standalone session: ${id}`)
    }
    loaded.set(id, log)
  }
  const ranges = new Map(participants.map(id => [id, sessionTimeRange(loaded.get(id).header, loaded.get(id).events)]))
  // Every participating session must occupy its own disjoint time range.
  for (let leftIndex = 0; leftIndex < participants.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < participants.length; rightIndex++) {
      const leftId = participants[leftIndex]
      const rightId = participants[rightIndex]
      if (timeRangesOverlap(ranges.get(leftId), ranges.get(rightId))) {
        throw fail('merge-invalid-request', `Session time ranges overlap between ${leftId} and ${rightId}; each session must occupy a disjoint time range; newer sessions belong at the end, and overlapping sessions cannot be merged`)
      }
    }
  }
  if (body.order === undefined) {
    const baseIndex = new Map(participants.map((id, index) => [id, index]))
    order = participants.slice().sort((left, right) => {
      const difference = ranges.get(left).start - ranges.get(right).start
      return difference !== 0 ? difference : baseIndex.get(left) - baseIndex.get(right)
    })
  } else {
    // A newer session must stay behind older ones; otherwise the merged
    // timeline conflicts. Reject the request before writing anything.
    for (let index = 1; index < order.length; index++) {
      const previous = ranges.get(order[index - 1])
      const current = ranges.get(order[index])
      if (previous.start > current.start || previous.end > current.start) {
        throw fail('merge-invalid-request', 'Sessions must be ordered from earlier to later; newer sessions belong at the end')
      }
    }
  }
  const now = Date.now()
  const newId = `session-${randomUUID()}`
  let candidate
  try {
    candidate = mergeLogs({
      target: loaded.get(targetId),
      sources: sourceIds.map(id => loaded.get(id)),
      order,
      preset,
      presetAliases,
      newId,
      cwd: workspace.canonical,
      createdAt: now,
      now,
    })
  } catch (error) {
    const message = error?.message || String(error)
    if (/must list every participating|earlier to later|time ranges overlap/.test(message)) throw fail('merge-invalid-request', message)
    if (/no compatible initial system prompt/.test(message)) throw fail('merge-preset-invalid', message)
    throw fail('merge-invalid-log', message)
  }

  const root = sessionsRoot(ctx)
  const compression = localCompression(ctx)
  const logName = sessionLogName(candidate.header.version, compression)
  const dir = join(root, projectKey(workspace.canonical), encodeSegment(newId))
  const logPath = join(dir, logName)


  const warnings = []
  const copiedSubagents = []
  const unresolvedSubagents = []
  const createdDirs = []
  let written = false
  let runtimeSession = null
  try {
    // A catalog entry without a child log under the new parent opens an empty
    // history (DSH reports subagent/not-found). Move each referenced context
    // as a group: fresh bare-UUID identity, new parentSession, and a matching
    // catalog childId. The original child log stays untouched with its parent.
    const subagentRows = new Map(listed.sessions
      .filter(row => row && row.subagent === true)
      .map(row => [row.id, row]))
    for (const event of candidate.events) {
      if (!event || event.type !== 'subagent/catalog' || !event.data) continue
      const oldChildId = event.data.childId
      if (typeof oldChildId !== 'string' || oldChildId.length === 0) continue
      const row = subagentRows.get(oldChildId)
      if (!row || !participants.includes(row.parentSessionId)) {
        // Older logs can reference a child whose log was already deleted.
        // Keeping that historical catalog entry cannot make it less readable;
        // report it instead of blocking an otherwise valid merge.
        unresolvedSubagents.push(oldChildId)
        continue
      }
      let child
      try {
        child = await locateSession(ctx, oldChildId)
      } catch {
        unresolvedSubagents.push(oldChildId)
        continue
      }
      const childCompressed = child.logPath.endsWith('.zstd')
      const childText = decodeLog(await readFile(child.logPath), childCompressed)
      const newline = childText.indexOf('\n')
      const childHeader = JSON.parse(newline === -1 ? childText : childText.slice(0, newline))
      if (!childHeader || childHeader.origin !== 'subagent') { unresolvedSubagents.push(oldChildId); continue }
      const newChildId = randomUUID()
      const newChildHeader = { ...childHeader, id: newChildId, parentSession: newId }
      const childBody = newline === -1 ? '' : childText.slice(newline + 1).split(oldChildId).join(newChildId)
      const childPlaintext = JSON.stringify(newChildHeader) + '\n' + childBody
      const childLogName = child.logPath.split(/[\\/]/).pop()
      const childDir = join(root, projectKey(newChildHeader.cwd), encodeSegment(newChildId))
      const childPath = join(childDir, childLogName)
      await mkdir(childDir, { recursive: true })
      createdDirs.push(childDir)
      const childTemp = join(childDir, `.${childLogName}.merge-${randomUUID().slice(0, 8)}.tmp`)
      await writeFile(childTemp, encodeLog(childPlaintext, childCompressed))
      await rename(childTemp, childPath)
      event.data.childId = newChildId
      copiedSubagents.push({ sourceId: oldChildId, id: newChildId, parentSession: newId, parentSource: row.parentSessionId, logName: childLogName })
    }
    if (unresolvedSubagents.length > 0) {
      warnings.push(`${unresolvedSubagents.length} subagent catalog entries have no persisted child log and were kept unchanged`)
    }
    const plaintext = JSON.stringify(candidate.header) + '\n' + candidate.events.map(event => JSON.stringify(event)).join('\n') + '\n'
    const data = encodeLog(plaintext, compression === 'zstd')
    await mkdir(dir, { recursive: true })
    const temp = join(dir, `.${logName}.merge-${randomUUID().slice(0, 8)}.tmp`)
    await writeFile(temp, data)
    await rename(temp, logPath)
    written = true
    const registry = service(ctx, 'workspaceRegistry')
    try { registry && registry.headers && registry.headers.set(newId, candidate.header) } catch { /* index best effort */ }
    try { registry && registry.sessionPaths && registry.sessionPaths.set(newId, workspace.canonical) } catch { /* index best effort */ }
    if (workspace.entity && typeof workspace.entity.attachSession === 'function') {
      try {
        const attached = workspace.entity.attachSession(newId)
        if (attached && typeof attached.then === 'function') await attached
      } catch (error) {
        // DSH 0.4 records the durable workspace account here. Surface a
        // failure instead of silently returning a session the UI may not see.
        warnings.push(`attach ${newId}: ${error?.message || error}`)
      }
    }
    // DSH 0.4.1's Web client learns about sessions from sessionController
    // announcements (api-session/added), not from a background scan of files
    // or workspace accounting. Merely writing the merged log and attaching it
    // leaves the UI unaware of the new id; opening it then throws
    // `sessions.retain: unknown session`. Resume it through the public Host API
    // so DSH publishes the Session/Agent and sends the same catalog event as an
    // ordinary create/fork. Older hosts without this controller keep the
    // existing lazy-open behaviour.
    const controller = service(ctx, 'sessionController')
    if (controller && typeof controller.resolveAgent === 'function') {
      try {
        const resolved = await controller.resolveAgent(newId)
        if (resolved && resolved.error) {
          const message = resolved.error.message || String(resolved.error)
          runtimeSession = { announced: false, error: message }
          warnings.push(`announce merged session ${newId}: ${message}`)
        } else {
          runtimeSession = { announced: true, live: Boolean(resolved && resolved.agent) }
        }
      } catch (error) {
        const message = error?.message || String(error)
        runtimeSession = { announced: false, error: message }
        warnings.push(`announce merged session ${newId}: ${message}`)
      }
    }
  } catch (error) {
    for (const childDir of createdDirs) {
      try { await rm(childDir, { recursive: true, force: true }) } catch { /* cleanup best effort */ }
    }
    if (!written) {
      try {
        const leftover = await readdir(dir)
        if (leftover.every(name => name.startsWith('.'))) await rm(dir, { recursive: true, force: true })
      } catch { /* cleanup best effort */ }
    }
    if (error && error.code) throw error
    throw fail('merge-write-failed', `Cannot write the merged session: ${error?.message || error}`)
  }

  const deleted = []
  const releasedHeld = []
  if (body.keepOriginals === false) {
    // A merged copy keeps the subagent catalogs of its participants, but the
    // actual subagent logs still name their original parent in their header.
    // Deleting such a parent would orphan every live child context, so the
    // originals are retained (and reported) until child records can be cloned.
    const subagentParents = new Set(listed.sessions
      .filter(row => row && row.subagent === true && typeof row.parentSessionId === 'string')
      .map(row => row.parentSessionId))
    for (const id of participants) {
      if (subagentParents.has(id)) {
        warnings.push(`kept original ${id}: subagent contexts still reference it`)
        continue
      }
      try {
        // 合并只读取占用中会话的日志，因此新会话写完后原会话仍可能 live。
        // DSH 0.4 会为这类会话保留写句柄，直接删除会报 SessionAlreadyOwnedError
        // 并留下原会话。用户已明确选择永久删除原会话，所以先释放本进程中
        // 空闲但被持有的写句柄；仍在运行的工作绝不在这里静默取消。
        if (isRunning(ctx, id)) {
          throw fail('session-running', 'It started running before deletion; keep it and stop it explicitly before retrying')
        }
        if (isLive(ctx, id)) {
          const released = await stopLiveSession(ctx, id, { refuseRunning: true })
          if (!released || released.wasRunning === true) {
            throw fail('session-running', 'It started running while its write handle was being released; keep it and stop it explicitly before retrying')
          }
          if (released.released === false) {
            throw fail('stop-busy', 'Its in-process write handle was not released within the timeout; the original session was kept')
          }
          releasedHeld.push(id)
        }
        await deleteOne(ctx, id)
        TITLE_CACHE.delete(id)
        deleted.push(id)
      } catch (error) {
        warnings.push(`delete ${id}: ${error?.message || error}`)
      }
    }
  }
  return {
    ok: true,
    session: {
      id: newId,
      title: candidate.title,
      preset,
      agentPreset: preset,
      cwd: workspace.canonical,
      createdAt: now,
      eventCount: candidate.events.length,
      logName,
      workspaceId: workspace.entity ? workspace.entity.id : undefined,
    },
    report: candidate.report,
    runtimeSession,
    deleted,
    releasedHeld,
    subagents: { copied: copiedSubagents.length, contexts: copiedSubagents, unresolved: unresolvedSubagents },
    warnings,
  }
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

// Routes that read or write session artifacts directly. They are available on
// the JSONL backend only; a non-JSONL backend (SQLite) is refused before any
// handler runs. `archive` uses only registry APIs and stays available.
const JSONL_ONLY_ROUTES = new Set(['move', 'export', 'import', 'merge', 'merge/options', 'cache/clean', 'preview', 'undo', 'reveal'])

function handle(ctx, path, handler, options = {}) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: `${ROUTE}/${path}`,
    methods: ['POST'],
    requestBody: options.streaming ? 'streaming' : 'buffered',
    fetch: async (request) => {
      try {
        if (JSONL_ONLY_ROUTES.has(path) || path.startsWith('sync/')) requireJsonlBackend(ctx)
        return await handler(request)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-session-manager-enhanced: ${request.url} failed: ${error?.message || error}`)
        return failureResponse(error)
      }
    },
  }), `dsh-session-manager-enhanced: ${path} route`)
}

// ---------------------------------------------------------------------------
// Session sync wiring.
// ---------------------------------------------------------------------------

async function runningSessionIds(ctx) {
  try {
    const listed = await listSessions(ctx)
    return (listed.sessions || []).filter(session => session.running).map(session => session.id)
  } catch {
    return []
  }
}

function requireSyncConfig() {
  const config = readConfig()
  if (!config) throw fail('sync-not-configured', 'Configure the session sync repository first')
  return config
}

function comparableDirectory(value) {
  const text = String(value || '').replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

// A backup carries workspace manifests whose titles, directories and order
// are not otherwise recoverable once the folder is restored on a fresh device.
// Create only the missing workspaces and give each the backup title. DSH 0.4
// restores the archived default environment's directories (only those present
// locally); DSH 0.3.x keeps its single-directory model and reports extra
// directories as a downgrade. Existing target workspaces keep their title,
// resources and position.
async function prepareRestoreWorkspaces(ctx, workspaces) {
  const report = { applied: false, created: [], titled: [], ordered: [], skipped: [], warnings: [], resourcesRestored: [], downgraded: [] }
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry) { report.reason = 'registry-unavailable'; return report }
  if (!Array.isArray(workspaces) || workspaces.length === 0) { report.reason = 'no-workspace-manifests'; return report }
  const modern = isModernRegistry(registry)
  report.targetFamily = modern ? 'modern' : 'legacy'
  report.applied = true
  const created = []
  for (const item of workspaces) {
    if (!item || typeof item.path !== 'string' || item.path.length === 0) continue
    let canonical
    try {
      canonical = await canonicalPath(item.path)
    } catch {
      report.skipped.push({ workspaceKey: item.workspaceKey || null, reason: 'directory-missing' })
      report.warnings.push(`workspace ${item.workspaceKey || item.path}: directory is missing on this device`)
      continue
    }
    const match = matchWorkspaceAtDirectory(registry, canonical, { workspaceId: item.workspaceId, title: item.title })
    let entity = match.entity
    // resolveByPath returns only the first workspace starting in a directory;
    // it cannot disambiguate several workspaces sharing that directory. Only
    // use it for manifests that carry no identity/title at all.
    if (!entity && !item.workspaceId && !recordedWorkspaceTitle(item.title) && typeof registry.resolveByPath === 'function') {
      try { entity = await registry.resolveByPath(canonical) } catch { entity = undefined }
    }
    if (entity) continue
    if (match.ambiguous) {
      const message = `workspace ${item.title || item.workspaceKey || item.path}: several local workspaces match the recorded identity; refusing to choose or create another one`
      report.warnings.push(message)
      report.skipped.push({ workspaceKey: item.workspaceKey || null, workspaceId: item.workspaceId || null, reason: 'target-ambiguous' })
      continue
    }
    const title = recordedWorkspaceTitle(item.title) || undefined
    try {
      entity = await createRestoredWorkspace(registry, canonical, title, { owners: match.candidates })
    } catch (error) {
      report.warnings.push(`create ${item.path}: ${errorMessageOf(error)}`)
      if (error && error.code === 'target-ambiguous') {
        report.skipped.push({ workspaceKey: item.workspaceKey || null, workspaceId: item.workspaceId || null, reason: 'target-ambiguous' })
      }
      continue
    }
    created.push(entity)
    report.created.push(entity.id)
    if (title && entity.title !== title && typeof entity.setTitle === 'function') {
      try {
        await entity.setTitle(title)
        report.titled.push(entity.id)
      } catch (error) { report.warnings.push(`title ${entity.id}: ${errorMessageOf(error)}`) }
    }
    // Restore only the directory list that belongs to the archived workspace.
    // Older backups also embedded every local environment in `environments`;
    // selecting the record named by a polluted defaultEnvironmentId would copy
    // another workspace's directories (for example DeepSeek Harness's shared
    // main directory and extra directories) into the newly created workspace.
    // The restore reader sanitizes legacy models; `directories` is the
    // workspace's own ordered list and is authoritative here.
    const archivedDirectories = Array.isArray(item.directories)
      ? item.directories.filter(path => typeof path === 'string' && path.length > 0)
      : []
    const extra = []
    const seen = new Set([comparableDirectory(canonical)])
    const missing = []
    for (const directory of archivedDirectories) {
      let candidate
      try { candidate = await canonicalPath(directory) } catch { missing.push(directory); continue }
      const normalized = comparableDirectory(candidate)
      if (seen.has(normalized)) continue
      seen.add(normalized)
      extra.push({ kind: 'dir', path: candidate })
    }
    if (missing.length > 0) {
      report.warnings.push(`workspace ${entity.id}: archived directories missing on this device: ${missing.join(', ')}`)
      report.downgraded.push({ workspaceId: entity.id, reason: 'missing-directories', directories: missing })
    }
    if (extra.length > 0) {
      if (!modern) {
        report.downgraded.push({ workspaceId: entity.id, reason: 'legacy-single-directory', kept: canonical, dropped: extra.map(resource => resource.path) })
        report.warnings.push(`workspace ${entity.id}: DSH 0.3.x supports one directory per workspace; restored ${canonical} and skipped ${extra.length} additional director${extra.length === 1 ? 'y' : 'ies'}`)
      } else if (registry.environments && typeof registry.environments.setResources === 'function' && typeof entity.defaultEnvironmentId === 'string') {
        try {
          const restored = [{ kind: 'dir', path: canonical }, ...extra]
          await registry.environments.setResources(entity.defaultEnvironmentId, restored)
          report.resourcesRestored.push({ workspaceId: entity.id, directories: restored.map(resource => resource.path) })
        } catch (error) {
          report.warnings.push(`resources ${entity.id}: ${errorMessageOf(error)}`)
        }
      } else {
        report.warnings.push(`resources ${entity.id}: environment resources API unavailable`)
      }
    }
  }
  if (modern && typeof registry.insertBefore === 'function') {
    for (const entity of created) {
      try {
        await registry.insertBefore(entity.id)
        report.ordered.push(entity.id)
      } catch (error) { report.warnings.push(`order ${entity.id}: ${errorMessageOf(error)}`) }
    }
  } else if (!modern && created.length > 0) {
    report.warnings.push('workspace order is not restored on DSH 0.3.x')
  }
  return report
}

function findByCanonicalDirectory(registry, canonical, hints = {}) {
  return matchWorkspaceAtDirectory(registry, canonical, hints).entity
}

// Imports prepend each new membership, so a freshly created workspace would
// show its restored sessions in import order. Align only workspaces created by
// this restore to the backup's visible account order (the source device's
// manual per-workspace order), falling back to the manifest's recorded order
// when the preference snapshot does not cover the exact membership. Existing
// target workspaces are never reordered; their source order already survives
// the DSH 0.4 v2->v3 migration on an upgraded device.
async function finalizeRestoreWorkspaces(ctx, workspaces, preparation) {
  const report = { applied: false, reordered: [], warnings: [] }
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry) { report.reason = 'registry-unavailable'; return report }
  if (!Array.isArray(workspaces) || workspaces.length === 0) { report.reason = 'no-workspace-manifests'; return report }
  const createdIds = new Set(preparation && Array.isArray(preparation.created) ? preparation.created : [])
  if (createdIds.size === 0) { report.reason = 'no-new-workspaces'; return report }
  report.applied = true
  for (const item of workspaces) {
    if (!item || typeof item.path !== 'string' || !Array.isArray(item.sessionIds) || item.sessionIds.length === 0) continue
    const entity = findByCanonicalDirectory(registry, item.path, { workspaceId: item.workspaceId, title: item.title })
    if (!entity || !createdIds.has(entity.id)) continue
    if (typeof entity.insertSessionBefore !== 'function') {
      report.warnings.push(`order ${entity.id}: insertSessionBefore is unavailable on this DSH version`)
      continue
    }
    const stored = storedSessionIds(entity)
    const current = Array.isArray(stored) ? [...stored] : (Array.isArray(entity.sessionIds) ? [...entity.sessionIds] : [])
    const exactly = order => Array.isArray(order) && order.length === current.length
      && new Set(order).size === order.length && current.every(id => order.includes(id))
    const target = exactly(item.preferredOrder) ? [...item.preferredOrder] : (exactly(item.sessionIds) ? [...item.sessionIds] : null)
    if (!target) continue
    if (current.every((id, index) => id === target[index])) continue
    let complete = true
    for (const id of target) {
      try {
        await entity.insertSessionBefore(id)
      } catch (error) {
        report.warnings.push(`order ${entity.id}: ${errorMessageOf(error)}`)
        complete = false
        break
      }
    }
    if (complete) report.reordered.push(entity.id)
  }
  return report
}

function syncOptions(ctx, runningIds) {
  return {
    sessionsRoot: sessionsRoot(ctx),
    dshHome: dshHomeDir(),
    runningIds,
    importSession: (buffer, targetPath, targetWorkspace) => importArchive(ctx, buffer, targetPath, {
      preserveSubagent: true,
      recordedWorkspaceId: targetWorkspace && targetWorkspace.workspaceId,
      recordedWorkspaceTitle: targetWorkspace && targetWorkspace.workspaceTitle,
    }),
    archiveLocal: (id, archived) => archiveOne(ctx, id, archived),
    deleteLocal: id => deleteLocalForRestore(ctx, id),
    prepareRestoreWorkspaces: workspaces => prepareRestoreWorkspaces(ctx, workspaces),
    finalizeRestoreWorkspaces: (workspaces, preparation) => finalizeRestoreWorkspaces(ctx, workspaces, preparation),
  }
}

function preferenceDelay(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

function registryPinnedIds(registry) {
  try {
    return Array.isArray(registry.pinnedSessionIds) ? [...registry.pinnedSessionIds] : []
  } catch {
    return []
  }
}

function samePinnedOrder(left, right) {
  return left.length === right.length && left.every((id, index) => id === right[index])
}

function errorMessageOf(error) {
  return error && error.message ? error.message : String(error)
}

/**
 * Apply the remote pin order through the live workspace registry. pinSession
 * prepends, so the desired list is pinned from last to first after clearing
 * the current pins.
 *
 * The result is verified against the registry's actual `pinnedSessionIds`
 * instead of assuming an awaited call took effect. Newly restored sessions can
 * briefly be missing from the registry's header index, so a rejected pin is
 * retried with short delays; a second full reconciliation runs if the final
 * order still differs. Failures are returned (never swallowed) so the caller
 * can report them and the sync log records what happened.
 */
async function applyRemotePinnedPreferences(ctx, snapshot) {
  const registry = service(ctx, 'workspaceRegistry')
  if (!registry || typeof registry.pinSession !== 'function' || typeof registry.unpinSession !== 'function') {
    return { applied: false, verified: false, reason: 'unavailable', failures: [] }
  }
  const desired = []
  const desiredSeen = new Set()
  for (const raw of (Array.isArray(snapshot && snapshot.pinnedSessionIds) ? snapshot.pinnedSessionIds : [])) {
    if (typeof raw !== 'string' || raw.length === 0 || desiredSeen.has(raw)) continue
    desiredSeen.add(raw)
    desired.push(raw)
  }
  const before = registryPinnedIds(registry)
  if (samePinnedOrder(desired, before)) {
    return { applied: true, verified: true, changed: 0, pinned: before.length, pinnedSessionIds: before, failures: [] }
  }
  let changed = 0
  let failures = []
  let actual = before
  for (let pass = 0; pass < 2; pass++) {
    const current = registryPinnedIds(registry)
    const passFailures = []
    for (const id of current) {
      try {
        await registry.unpinSession(id)
        changed++
      } catch (error) {
        if (pass === 1) passFailures.push({ id, action: 'unpin', message: errorMessageOf(error) })
      }
    }
    failures = passFailures
    for (let index = desired.length - 1; index >= 0; index--) {
      const id = desired[index]
      let lastError = null
      let pinned = false
      const retryDelays = [100, 200, 400, 800]
      for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
        try {
          await registry.pinSession(id)
          pinned = true
          changed++
          break
        } catch (error) {
          lastError = error
          // Give a just-imported log a moment to appear in persistence listings.
          if (attempt < retryDelays.length) await preferenceDelay(retryDelays[attempt])
        }
      }
      if (!pinned) failures.push({ id, action: 'pin', message: errorMessageOf(lastError) })
    }
    actual = registryPinnedIds(registry)
    const expected = desired.filter(id => !failures.some(failure => failure.id === id))
    if (samePinnedOrder(actual, expected)) {
      return {
        applied: failures.length === 0,
        verified: true,
        partial: failures.length > 0 && actual.length > 0,
        changed,
        pinned: actual.length,
        pinnedSessionIds: actual,
        failures,
      }
    }
    if (pass === 0) await preferenceDelay(100)
  }
  return {
    applied: false,
    verified: false,
    partial: actual.length > 0,
    changed,
    pinned: actual.length,
    pinnedSessionIds: actual,
    failures,
    reason: actual.length === 0 && desired.length > 0 ? 'not-pinned' : 'order-mismatch',
  }
}

/** After the engine decided to apply remote preferences, update host pins and queue renderer work. */
async function finalizeRestorePreferences(ctx, result) {
  const preferences = result && result.preferences
  // `unchanged` still carries the snapshot so the live pin membership can be
  // re-verified/repaired (for example after upgrading from a version whose pin
  // application failed while the renderer layout had already been applied).
  if (!preferences || (preferences.action !== 'apply' && preferences.action !== 'unchanged') || !preferences.snapshot) return result
  try {
    preferences.pinnedApplication = await applyRemotePinnedPreferences(ctx, preferences.snapshot)
  } catch (error) {
    preferences.pinnedApplication = { applied: false, verified: false, error: errorMessageOf(error), failures: [] }
  }
  try {
    await appendLog('restore pinned ' + JSON.stringify({
      action: preferences.action,
      requested: preferences.snapshot.pinnedSessionIds || [],
      result: preferences.pinnedApplication,
    }))
  } catch { /* diagnostics must never break restore */ }
  if (preferences.action === 'apply') {
    try {
      await writePendingPreferences(preferences.snapshot)
    } catch (error) {
      preferences.pendingError = error && error.message ? error.message : String(error)
    }
  }
  return result
}

async function mirrorPreferencesView(view) {
  if (!view || typeof view !== 'object' || Array.isArray(view)) return null
  try {
    return await saveLocalPreferencesFromView(view)
  } catch (error) {
    try { console.warn('[dsh-session-manager-enhanced] preferences mirror failed: ' + (error && error.message ? error.message : String(error))) } catch { /* optional */ }
    return null
  }
}

async function restoreOnStartup(ctx) {
  if (process.env.DSH_SESSION_MANAGER_NO_AUTO_SYNC === '1') return
  if (persistenceBackendKind(ctx) !== 'jsonl') return
  const config = readConfig()
  if (!config || !config.autoRestore) return
  const running = await runningSessionIds(ctx)
  const result = await finalizeRestorePreferences(ctx, await runRestore(config, syncOptions(ctx, running)))
  ctx.logger?.info?.(`dsh-session-manager-enhanced: startup restore imported ${result.counts.imported}, updated ${result.counts.updated}, conflicts ${result.counts.conflicts}, preferences ${result.preferences?.action || 'none'}`)
}

let exitHandler = null

function installExitHook() {
  if (exitHandler) return
  exitHandler = () => {
    try {
      const config = readConfig()
      if (!config || !config.autoBackup) return
      const cli = fileURLToPath(new URL('./sync-cli.js', import.meta.url))
      const env = { ...process.env }
      if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
      const child = spawn(process.execPath, [cli, 'backup', '--config', configFile()], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env,
      })
      child.unref()
    } catch { /* shutdown must never be blocked by sync */ }
  }
  process.on('exit', exitHandler)
}

function uninstallExitHook() {
  if (!exitHandler) return
  process.removeListener('exit', exitHandler)
  exitHandler = null
}

/**
 * Log the one-shot workspace accounting repair performed while this package
 * was imported (see lib/startup-repair.js). On a healthy registry there is
 * nothing to report; unresolved conflicts are warnings, never silent writes.
 */
function logStartupRepair(ctx) {
  const report = getStartupRepairReport()
  if (!report || report.status === 'clean' || report.status === 'absent') return
  const logger = ctx.logger
  const warn = typeof logger?.warn === 'function' ? logger.warn.bind(logger) : undefined
  if (report.status === 'repaired' || report.status === 'partial') {
    const removed = report.repaired.reduce((total, item) =>
      total + item.removedFrom.reduce((sum, entry) => sum + entry.removed, 0) + item.removedDuplicatesFromKept, 0)
    const suffix = report.unresolved.length > 0
      ? `; ${report.unresolved.length} conflict(s) could not be resolved safely and were left as they were`
      : ''
    warn?.(`dsh-session-manager-enhanced: startup repair removed ${removed} duplicate workspace accounting entr${removed === 1 ? 'y' : 'ies'} for ${report.repaired.length} session(s) in ${report.workspaceFile}; original saved as ${report.backupFile}${suffix}`)
    return
  }
  if (report.status === 'unresolved') {
    const details = report.unresolved.slice(0, 5).map(item => `${item.sessionId} (${item.reason})`).join(', ')
    warn?.(`dsh-session-manager-enhanced: startup workspace repair found ${report.unresolved.length} duplicate session assignment(s) in ${report.workspaceFile} that it could not attribute safely; file left unchanged: ${details}`)
    return
  }
  warn?.(`dsh-session-manager-enhanced: startup workspace repair could not repair ${report.workspaceFile} (${report.status}: ${report.reason}${report.error ? ` - ${report.error}` : ''})`)
}

function logStartupStorageRepair(ctx) {
  const report = getStartupSessionStorageRepairReport()
  if (!report || report.status === 'clean' || report.status === 'skipped' || report.status === 'unsupported' || report.status === 'absent') return
  const logger = ctx.logger
  const warn = typeof logger?.warn === 'function' ? logger.warn.bind(logger) : undefined
  if (report.repaired.length > 0) {
    warn?.(`dsh-session-manager-enhanced: repaired ${report.repaired.length} misplaced session log(s) by re-homing header cwd to the workspace directory of their storage bucket; originals were backed up next to each log${report.unresolved.length > 0 ? `; ${report.unresolved.length} log(s) could not be attributed safely and were left untouched` : ''}`)
    return
  }
  if (report.failed.length > 0) {
    warn?.(`dsh-session-manager-enhanced: session-storage repair left ${report.failed.length} log(s) unchanged after a failure: ${report.failed.slice(0, 5).map(item => `${item.sessionId || item.logPath} (${item.reason}${item.error ? `: ${item.error}` : ''})`).join(', ')}`)
    return
  }
  if (report.unresolved.length > 0) {
    warn?.(`dsh-session-manager-enhanced: found ${report.unresolved.length} misplaced session log(s) that could not be attributed to a unique existing workspace directory; files left unchanged: ${report.unresolved.slice(0, 5).map(item => `${item.sessionId || item.logPath} (${item.reason})`).join(', ')}`)
  }
}

export function apply(ctx) {
  logStartupRepair(ctx)
  logStartupStorageRepair(ctx)
  if (persistenceBackendKind(ctx) === 'jsonl') {
    ctx.effect(() => {
      installExitHook()
      return () => uninstallExitHook()
    }, 'dsh-session-manager-enhanced: sync shutdown backup')
  }
  handle(ctx, 'list', async () => jsonResponse(await listSessions(ctx)))
  handle(ctx, 'move', async (request) => {
    const body = await readJsonBody(request)
    const ids = Array.isArray(body.ids) ? body.ids : []
    if (ids.length === 0) throw fail('nothing-selected', 'No session selected')
    const target = await resolveWorkspaceTarget(ctx, body.targetPath, {
      workspaceId: body.targetWorkspaceId,
      strictAmbiguity: true,
    })
    const results = await runBatch(ids, id => moveOne(ctx, id, target))
    return jsonResponse({
      ok: true,
      target: target.canonical,
      targetWorkspaceId: target.entity ? target.entity.id : undefined,
      results,
    })
  })
  handle(ctx, 'archive', async (request) => {
    const body = await readJsonBody(request)
    const ids = Array.isArray(body.ids) ? body.ids : []
    if (ids.length === 0) throw fail('nothing-selected', 'No session selected')
    const archived = body.archived !== false
    const results = await runBatch(ids, id => archiveOne(ctx, id, archived))
    return jsonResponse({ ok: true, archived, results, archivedSessionIds: [...(service(ctx, 'workspaceRegistry')?.archivedSessionIds || [])] })
  })
  handle(ctx, 'preview', async (request) => {
    const body = await readJsonBody(request)
    return jsonResponse(await previewSession(ctx, body))
  })
  handle(ctx, 'undo', async (request) => {
    const body = await readJsonBody(request)
    return jsonResponse(await undoSession(ctx, body))
  })
  handle(ctx, 'reveal', async (request) => {
    const body = await readJsonBody(request)
    return jsonResponse(await revealSessionFile(ctx, body))
  })
  handle(ctx, 'sync/reveal', async (request) => {
    const body = await readJsonBody(request)
    return jsonResponse(await revealBackupArchiveFile(body))
  })
  handle(ctx, 'stop', async (request) => {
    const body = await readJsonBody(request)
    const ids = Array.isArray(body.ids) ? body.ids : []
    if (ids.length === 0) throw fail('nothing-selected', 'No session selected')
    if (body.confirm !== true) {
      throw fail('stop-confirm-required', 'Stopping a session requires explicit confirmation that no agent is still running for it')
    }
    const results = await runBatch(ids, id => stopOne(ctx, id))
    return jsonResponse({ ok: true, results })
  })
  handle(ctx, 'delete', async (request) => {
    const body = await readJsonBody(request)
    const ids = Array.isArray(body.ids) ? body.ids : []
    if (ids.length === 0) throw fail('nothing-selected', 'No session selected')
    const results = await deleteMany(ctx, ids)
    return jsonResponse({ ok: true, results })
  })
  handle(ctx, 'cache/clean', async () => jsonResponse(await cleanProjectionCache(ctx)))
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
  handle(ctx, 'merge/options', async () => jsonResponse(await mergeOptions(ctx)))
  handle(ctx, 'merge', async (request) => {
    const body = await readJsonBody(request)
    return jsonResponse(await mergeSessions(ctx, body))
  })
  handle(ctx, 'ping', async () => jsonResponse({ ok: true, version: VERSION }))
  handle(ctx, 'sync/status', async () => jsonResponse(await syncStatus(null, { configFile: configFile() })))
  handle(ctx, 'sync/save', async (request) => {
    const body = await readJsonBody(request)
    const config = await writeSyncConfig(body.config)
    if (config.provider === 'git' && typeof body.token === 'string' && body.token.trim().length > 0) {
      await storeToken(config.remoteUrl, body.token)
    }
    if (!config.syncPreferences) await clearPendingPreferences()
    return jsonResponse(await syncStatus(config, { configFile: configFile() }))
  })
  handle(ctx, 'sync/test', async (request) => {
    const body = await readJsonBody(request)
    const config = body.config ? body.config : requireSyncConfig()
    return jsonResponse({ ok: true, result: await testConnection(config) })
  })
  handle(ctx, 'sync/onedrive/folders', async (request) => {
    const body = await readJsonBody(request)
    return jsonResponse(await listOneDriveFolders(typeof body.path === 'string' ? body.path : ''))
  })
  handle(ctx, 'sync/preferences/mirror', async (request) => {
    const body = await readJsonBody(request)
    if (!body.view || typeof body.view !== 'object' || Array.isArray(body.view)) {
      throw fail('preferences-invalid', 'The browser view state is missing or invalid')
    }
    const saved = await saveLocalPreferencesFromView(body.view, process.env, { confirm: body.confirm === true })
    return jsonResponse({
      ok: true,
      saved: true,
      confirmed: saved.confirmed,
      orderBy: saved.snapshot.orderBy,
      pinned: saved.snapshot.pinnedSessionIds.length,
    })
  })
  handle(ctx, 'sync/preferences/pending', async () => {
    const config = readConfig()
    if (!config || !config.syncPreferences) return jsonResponse({ ok: true, preferences: null })
    return jsonResponse({ ok: true, preferences: await readPendingPreferences() })
  })
  handle(ctx, 'sync/preferences/ack', async () => {
    await clearPendingPreferences()
    return jsonResponse({ ok: true })
  })
  handle(ctx, 'sync/backup', async (request) => {
    const body = await readJsonBody(request)
    if (body.view && typeof body.view === 'object' && !Array.isArray(body.view)) await mirrorPreferencesView(body.view)
    const config = requireSyncConfig()
    const running = await runningSessionIds(ctx)
    return jsonResponse(await runBackup(config, syncOptions(ctx, running)))
  })
  handle(ctx, 'sync/restore', async (request) => {
    const body = await readJsonBody(request)
    if (body.view && typeof body.view === 'object' && !Array.isArray(body.view)) await mirrorPreferencesView(body.view)
    const config = requireSyncConfig()
    const running = await runningSessionIds(ctx)
    return jsonResponse(await finalizeRestorePreferences(ctx, await runRestore(config, {
      ...syncOptions(ctx, running),
      // Manual restore from the sync page is an explicit request to adopt the
      // repository layout, even when this device has unbacked layout edits.
      // Startup auto-restore leaves this false and keeps protecting local edits.
      forcePreferences: body.forcePreferences === true,
    })))
  })
  if (process.env.DSH_SESSION_MANAGER_NO_AUTO_SYNC !== '1' && persistenceBackendKind(ctx) === 'jsonl') {
    const timer = setTimeout(() => {
      restoreOnStartup(ctx).catch(error => ctx.logger?.warn?.(`dsh-session-manager-enhanced: startup restore failed: ${error?.message || error}`))
    }, 3000)
    timer.unref?.()
    ctx.effect(() => () => clearTimeout(timer), 'dsh-session-manager-enhanced: startup restore')
  }
}

// Internal entry points exposed for the host test-suite only. They are not a
// public client API and carry no stability promise outside tests.
export { launchReveal, revealBackupArchiveFile, revealCommand, revealSessionFile }
export const __hostTestInternals = { importArchive, deleteLocalForRestore, prepareRestoreWorkspaces, finalizeRestoreWorkspaces }
