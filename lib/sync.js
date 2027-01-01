/**
 * Session synchronisation engine. Every session is stored as a self-contained
 * zip, grouped by workspace, inside a sync repository. Two providers are
 * supported:
 *
 * - `git` (default): the repository is a dedicated Git worktree committed and
 *   pushed to a Git remote.
 * - `onedrive`: the repository is a folder inside the user's OneDrive. Backup
 *   and restore read and write that folder directly; the OneDrive client is
 *   responsible for carrying the files to and from other devices. No Git
 *   binary, remote URL or credentials are needed for this provider.
 *
 * The engine never imports the host module. Disk scans are used for backup
 * and status; restore receives an importer callback from the host so that
 * workspace-registry accounting stays consistent with a live DSH instance.
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { readArchive, writeArchive } from './archive.js'
import { ARCHIVE_FORMAT_NAME, ARCHIVE_FORMAT_VERSION, archiveEnvelope, modernWorkspaceModel } from './compat.js'
import { GENERATION_LOG_RE, decodeLog, encodeSegment, projectKey, readLogHeader, scanZstdFrames } from './log-format.js'
import {
  FLAT_ORDER_ACCOUNT_KEY,
  UNGROUPED_ACCOUNT_KEY,
  hashPreferences,
  isPreferencesSnapshot,
  normalizePreferences,
  normalizeOrderBy,
  preferencesFromView,
  withoutPreferenceSessions,
  withPinnedSessionIds,
  workspaceKey,
} from './preferences.js'

const execFileAsync = promisify(execFile)
const ATTACHMENT_ID_RE = /"attachmentId"\s*:\s*"(sha256:[0-9a-f]{64})"/g
const GIT_TIMEOUT_MS = 180000
const GIT_MAX_BUFFER = 64 * 1024 * 1024
const LOCK_STALE_MS = 10 * 60 * 1000
const CONFIG_SCHEMA = 1
const GIT_INDEX_DIR = '.dsh-sync'
// OneDrive clients may skip hidden or temporary entries, so the OneDrive
// layout uses a visible metadata folder and never relies on `.tmp` files.
const ONEDRIVE_INDEX_DIR = 'dsh-sync'
const ONEDRIVE_DEFAULT_REPO_NAME = 'DSH-Session-Sync'
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
export const SYNC_PROVIDERS = ['git', 'onedrive']

export function syncError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function dshHome(env = process.env) {
  return env.DSH_HOME && env.DSH_HOME.length > 0 ? resolve(env.DSH_HOME) : join(homedir(), '.dsh')
}

export function syncHome(env = process.env) {
  return join(dshHome(env), 'session-manager-enhanced')
}

export function configFile(env = process.env) {
  return join(syncHome(env), 'sync.json')
}

export function defaultConfig() {
  return {
    schema: CONFIG_SCHEMA,
    provider: 'git',
    localDir: '',
    remoteUrl: '',
    branch: 'main',
    authMode: 'credential',
    deleteMode: 'keep',
    autoBackup: true,
    autoRestore: true,
    scope: 'all',
    workspacePaths: [],
    includeAttachments: true,
    fallbackWorkspacePath: '',
    restoreDeleted: false,
    syncPreferences: true,
  }
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function requireAbsolute(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) throw syncError('config-invalid', field + ' is required')
  const path = resolve(value.trim())
  if (!isAbsolute(path)) throw syncError('config-invalid', field + ' must be an absolute path')
  return path
}

function normalizeRemote(value) {
  if (typeof value !== 'string' || value.trim().length === 0) throw syncError('config-invalid', 'remoteUrl is required')
  const remote = value.trim()
  if (/^[A-Za-z0-9_.-]+@[A-Za-z0-9_.-]+:[^\s]+$/.test(remote)) return remote
  if (/^(https?|ssh|git|file):\/\/[^\s]+$/i.test(remote)) return remote
  throw syncError('config-invalid', 'remoteUrl must be an https, ssh or git URL')
}

function normalizeBranch(value) {
  const branch = typeof value === 'string' && value.trim().length > 0 ? value.trim() : 'main'
  if (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith('-') || branch.includes('..')) {
    throw syncError('config-invalid', 'branch contains unsupported characters')
  }
  return branch
}

// ---------------------------------------------------------------------------
// OneDrive location helpers.
// ---------------------------------------------------------------------------

function delay(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

function isInsidePath(root, target) {
  const base = comparablePath(root)
  const path = comparablePath(target)
  return path === base || path.startsWith(base + sep)
}

/**
 * Folders that may hold OneDrive content on this machine. Environment
 * variables are authoritative on Windows; the home-folder candidates cover
 * a default installation and macOS. `DSH_SYNC_ONEDRIVE_ROOT` explicitly
 * overrides detection (useful for redirected or unusual OneDrive setups).
 */
export function oneDriveRoots(env = process.env, options = {}) {
  const home = options.homeDir || homedir()
  // An explicit override is authoritative: only that folder is considered.
  const candidates = typeof env.DSH_SYNC_ONEDRIVE_ROOT === 'string' && env.DSH_SYNC_ONEDRIVE_ROOT.trim().length > 0
    ? [env.DSH_SYNC_ONEDRIVE_ROOT]
    : [
      env.OneDriveConsumer,
      env.OneDriveCommercial,
      env.OneDrive,
      join(home, 'OneDrive'),
      join(home, 'OneDrive - Personal'),
    ]
  const roots = []
  const seen = new Set()
  for (const raw of candidates) {
    if (typeof raw !== 'string' || raw.trim().length === 0) continue
    const path = resolve(raw.trim())
    const key = comparablePath(path)
    if (seen.has(key)) continue
    try {
      if (!statSync(path).isDirectory()) continue
    } catch {
      continue
    }
    seen.add(key)
    roots.push(path)
  }
  return roots
}

/** The detected OneDrive root that contains `target` (or equals it). */
function oneDriveRootOf(target, env = process.env, options = {}) {
  if (typeof target !== 'string' || target.trim().length === 0) return null
  const path = resolve(target.trim())
  let best = null
  for (const root of oneDriveRoots(env, options)) {
    if (!isInsidePath(root, path)) continue
    if (!best || comparablePath(root).length > comparablePath(best).length) best = root
  }
  return best
}

/**
 * The OneDrive root for a repository folder. Returns null when the folder is
 * outside OneDrive or is the OneDrive root itself: a repository must be a
 * dedicated subfolder so it never mixes with the user's other OneDrive data.
 */
export function findOneDriveRoot(target, env = process.env, options = {}) {
  const root = oneDriveRootOf(target, env, options)
  if (!root) return null
  if (comparablePath(root) === comparablePath(resolve(target.trim()))) return null
  return root
}

function assertOneDriveRepo(target, env) {
  if (oneDriveRoots(env).length === 0) {
    throw syncError('onedrive-not-found', 'No OneDrive folder was found on this computer. Install and sign in to OneDrive first, or set DSH_SYNC_ONEDRIVE_ROOT.')
  }
  const root = oneDriveRootOf(target, env)
  if (!root) {
    throw syncError('config-invalid', 'localDir must be a folder inside OneDrive: ' + target)
  }
  if (comparablePath(root) === comparablePath(resolve(target))) {
    throw syncError('config-invalid', 'Choose a dedicated subfolder inside OneDrive, not the OneDrive root itself: ' + root)
  }
  return root
}

/**
 * List the detected OneDrive roots or the immediate subfolders of a folder
 * inside OneDrive. Used by the sync page's folder picker; read-only.
 */
export async function listOneDriveFolders(inputPath, options = {}) {
  const env = options.env || process.env
  const roots = oneDriveRoots(env)
  const suggestedDir = roots.length > 0 ? join(roots[0], ONEDRIVE_DEFAULT_REPO_NAME) : ''
  if (roots.length === 0) {
    return { ok: true, roots: [], suggestedDir, root: null, path: null, relative: '', parent: null, folders: [] }
  }
  let root
  let current
  if (typeof inputPath === 'string' && inputPath.trim().length > 0) {
    if (!isAbsolute(inputPath.trim())) throw syncError('config-invalid', 'The OneDrive folder must be an absolute path')
    const requested = resolve(inputPath.trim())
    root = oneDriveRootOf(requested, env)
    if (!root) throw syncError('onedrive-outside', 'The folder is not inside OneDrive: ' + requested)
    let info
    try {
      info = await stat(requested)
    } catch (error) {
      if (error && error.code === 'ENOENT') throw syncError('onedrive-folder-missing', 'The folder does not exist yet: ' + requested)
      throw error
    }
    if (!info.isDirectory()) throw syncError('repo-invalid', 'The selected path is not a folder: ' + requested)
    current = requested
  } else {
    root = roots[0]
    current = root
  }
  let entries = []
  try {
    entries = await readdir(current, { withFileTypes: true })
  } catch (error) {
    throw syncError('onedrive-unreadable', 'Cannot read the OneDrive folder: ' + (error && error.message ? error.message : String(error)))
  }
  const folders = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== ONEDRIVE_INDEX_DIR)
    .map(entry => ({ name: entry.name, path: join(current, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name))
  const atRoot = comparablePath(current) === comparablePath(root)
  const parent = atRoot ? null : dirname(current)
  return {
    ok: true,
    roots,
    suggestedDir,
    root,
    path: current,
    relative: relative(root, current),
    parent: parent && isInsidePath(root, parent) ? parent : null,
    folders,
  }
}

export function normalizeConfig(input, options = {}) {
  if (!input || typeof input !== 'object') return null
  const env = options.env || process.env
  const config = defaultConfig()
  const provider = input.provider === undefined || input.provider === null || input.provider === '' ? 'git' : input.provider
  if (!SYNC_PROVIDERS.includes(provider)) throw syncError('config-invalid', 'provider is invalid')
  config.provider = provider
  config.localDir = requireAbsolute(input.localDir, 'localDir')
  config.branch = normalizeBranch(input.branch)
  if (!['credential', 'gh', 'token'].includes(input.authMode)) throw syncError('config-invalid', 'authMode is invalid')
  config.authMode = input.authMode
  if (provider === 'onedrive') {
    assertOneDriveRepo(config.localDir, env)
    // Git-only fields are carried along untouched so switching back to Git
    // keeps the previously entered remote settings.
    config.remoteUrl = typeof input.remoteUrl === 'string' ? input.remoteUrl.trim() : ''
  } else {
    config.remoteUrl = normalizeRemote(input.remoteUrl)
  }
  if (!['keep', 'delete'].includes(input.deleteMode)) throw syncError('config-invalid', 'deleteMode is invalid')
  config.deleteMode = input.deleteMode
  if (!['all', 'workspaces'].includes(input.scope)) throw syncError('config-invalid', 'scope is invalid')
  config.scope = input.scope
  config.workspacePaths = Array.isArray(input.workspacePaths)
    ? input.workspacePaths.filter(item => typeof item === 'string' && item.trim().length > 0).map(item => resolve(item))
    : []
  if (config.scope === 'workspaces' && config.workspacePaths.length === 0) {
    throw syncError('config-invalid', 'Select at least one workspace for the workspaces scope')
  }
  config.fallbackWorkspacePath = typeof input.fallbackWorkspacePath === 'string' && input.fallbackWorkspacePath.trim().length > 0
    ? resolve(input.fallbackWorkspacePath) : ''
  config.autoBackup = bool(input.autoBackup, true)
  config.autoRestore = bool(input.autoRestore, true)
  config.includeAttachments = bool(input.includeAttachments, true)
  config.restoreDeleted = bool(input.restoreDeleted, false)
  // Configs written before v0.2.5 have no preference switch; sort/pin sync is on by default.
  config.syncPreferences = bool(input.syncPreferences, true)
  return config
}

export function readConfig(file = configFile(), env = process.env) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return normalizeConfig(parsed, { env })
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    if (error && error.code === 'config-invalid') throw error
    throw syncError('config-invalid', 'Cannot read sync config: ' + (error && error.message ? error.message : String(error)))
  }
}

export async function writeConfig(config, file = configFile(), env = process.env) {
  const normalized = normalizeConfig(config, { env })
  if (!normalized) throw syncError('config-invalid', 'The configuration is empty')
  await mkdir(dirname(file), { recursive: true })
  const temporary = file + '.' + process.pid + '.tmp'
  await writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  await rename(temporary, file)
  try { await chmod(file, 0o600) } catch { /* Windows ignores Unix modes */ }
  return normalized
}

export function publicConfig(config) {
  if (!config) return null
  return {
    provider: config.provider,
    localDir: config.localDir,
    remoteUrl: config.remoteUrl,
    branch: config.branch,
    authMode: config.authMode,
    deleteMode: config.deleteMode,
    autoBackup: config.autoBackup,
    autoRestore: config.autoRestore,
    scope: config.scope,
    workspacePaths: config.workspacePaths,
    includeAttachments: config.includeAttachments,
    fallbackWorkspacePath: config.fallbackWorkspacePath,
    restoreDeleted: config.restoreDeleted,
    syncPreferences: config.syncPreferences,
  }
}

export function indexFile(localDir, provider = 'git') {
  return join(localDir, provider === 'onedrive' ? ONEDRIVE_INDEX_DIR : GIT_INDEX_DIR, 'index.json')
}

/** Shared view preferences live beside the repository index (same visible/hidden directory). */
export function preferencesFile(localDir, provider = 'git') {
  return join(localDir, provider === 'onedrive' ? ONEDRIVE_INDEX_DIR : GIT_INDEX_DIR, 'preferences.json')
}

/** Local-only mirror of the renderer's view used by automatic (exit) backups. */
export function preferencesMirrorFile(env = process.env) {
  return join(syncHome(env), 'preferences-mirror.json')
}

/** Remote preferences awaiting renderer application after a restore. */
export function pendingPreferencesFile(env = process.env) {
  return join(syncHome(env), 'preferences-pending.json')
}

export function stateFile(localDir, env = process.env) {
  const key = createHash('sha256').update(resolve(localDir).toLowerCase()).digest('hex')
  return join(syncHome(env), 'state', key + '.json')
}

export function lockFile(env = process.env) {
  return join(syncHome(env), 'sync.lock')
}

export function logFile(env = process.env) {
  return join(syncHome(env), 'sync.log')
}

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')) } catch (error) {
    if (error && error.code === 'ENOENT') return fallback
    throw error
  }
}

async function renameWithRetry(from, to) {
  let lastError
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      lastError = error
      if (!error || !TRANSIENT_RENAME_CODES.has(error.code)) break
      await delay(30 * (attempt + 1))
    }
  }
  throw lastError
}

/**
 * Write a complete file beside its destination and rename it into place.
 * OneDrive (or antivirus/indexers) may briefly lock the destination right
 * after a change, so transient rename errors are retried. The temporary name
 * ends in `.tmp`, which OneDrive clients do not upload, so peers never see a
 * half-written archive or index.
 */
async function writeFileAtomic(file, data) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = file + '.' + process.pid + '.' + randomUUID().slice(0, 8) + '.tmp'
  try {
    await writeFile(temporary, data)
    await renameWithRetry(temporary, file)
  } catch (error) {
    try { await rm(temporary, { force: true }) } catch { /* ignore cleanup failure */ }
    throw error
  }
}

async function writeJsonAtomic(file, value) {
  await writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n')
}

export async function readIndex(localDir, provider = 'git') {
  let index
  try {
    index = await readJson(indexFile(localDir, provider), { schema: 1, updatedAt: null, sessions: {} })
  } catch (error) {
    throw syncError('index-invalid', 'Cannot read the sync index in ' + localDir + ': ' + (error && error.message ? error.message : String(error)))
  }
  return {
    schema: index && index.schema === 1 ? 1 : 1,
    updatedAt: index && typeof index.updatedAt === 'string' ? index.updatedAt : null,
    sessions: index && index.sessions && typeof index.sessions === 'object' ? index.sessions : {},
  }
}

export async function readState(localDir, env = process.env) {
  const state = await readJson(stateFile(localDir, env), null)
  const preferences = state && state.preferences && typeof state.preferences === 'object' ? state.preferences : null
  return {
    schema: 1,
    sessions: state && state.sessions && typeof state.sessions === 'object' ? state.sessions : {},
    lastBackup: state && typeof state.lastBackup === 'string' ? state.lastBackup : null,
    lastRestore: state && typeof state.lastRestore === 'string' ? state.lastRestore : null,
    pendingPush: Boolean(state && state.pendingPush),
    preferences: preferences ? {
      localHash: typeof preferences.localHash === 'string' ? preferences.localHash : null,
      remoteHash: typeof preferences.remoteHash === 'string' ? preferences.remoteHash : null,
      awaitingLocalHash: Boolean(preferences.awaitingLocalHash),
      updatedAt: typeof preferences.updatedAt === 'string' ? preferences.updatedAt : null,
    } : null,
  }
}

// ---------------------------------------------------------------------------
// View preferences: shared snapshot, local mirror and pending application.
// ---------------------------------------------------------------------------

/** Read the shared sort/pin snapshot. Returns null when the repository has none. */
export async function readPreferences(localDir, provider = 'git') {
  let raw
  try {
    raw = await readFile(preferencesFile(localDir, provider), 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw syncError('preferences-invalid', 'Cannot read shared view preferences: ' + (error && error.message ? error.message : String(error)))
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw syncError('preferences-invalid', 'Shared view preferences are not valid JSON: ' + (error && error.message ? error.message : String(error)))
  }
  if (!isPreferencesSnapshot(parsed)) throw syncError('preferences-invalid', 'Shared view preferences have an unsupported format')
  return normalizePreferences(parsed)
}

async function writePreferences(localDir, snapshot, provider = 'git') {
  const normalized = normalizePreferences(snapshot)
  if (!normalized) throw syncError('preferences-invalid', 'The view preferences snapshot is empty')
  await writeJsonAtomic(preferencesFile(localDir, provider), normalized)
  return normalized
}

/** Local mirror of the renderer view; tolerant so a bad cache never breaks sync. */
export async function readPreferencesMirror(env = process.env) {
  try {
    const raw = await readJson(preferencesMirrorFile(env), null)
    if (!raw || !isPreferencesSnapshot(raw)) return null
    return normalizePreferences(raw)
  } catch {
    return null
  }
}

/** Build a portable snapshot from the renderer's raw view plus the host registry. */
export function buildLocalPreferencesSnapshot(view, env = process.env) {
  const registry = readWorkspaceRegistry(dshHome(env))
  return preferencesFromView(view, {
    workspaces: registry.workspaces,
    pinnedSessionIds: registry.pinned,
    updatedAt: new Date().toISOString(),
  })
}

/**
 * Persist the renderer's latest view for automatic backups. Only a caller that
 * actually applied a restored snapshot passes `confirm: true`; ordinary
 * polling must never confirm a baseline early (that would make a pending
 * restore look already applied).
 */
export async function saveLocalPreferencesFromView(view, env = process.env, options = {}) {
  const snapshot = buildLocalPreferencesSnapshot(view, env)
  if (!snapshot) throw syncError('preferences-invalid', 'The browser view state is not a valid object')
  await writeJsonAtomic(preferencesMirrorFile(env), snapshot)
  let confirmed = false
  if (options.confirm === true) {
    try {
      const config = readConfig(configFile(env), env)
      if (config && config.syncPreferences && existsSync(stateFile(config.localDir, env))) {
        const state = await readState(config.localDir, env)
        if (state.preferences && state.preferences.awaitingLocalHash) {
          state.preferences = {
            ...state.preferences,
            localHash: hashPreferences(snapshot),
            awaitingLocalHash: false,
            updatedAt: new Date().toISOString(),
          }
          await writeJsonAtomic(stateFile(config.localDir, env), state)
          confirmed = true
        }
      }
    } catch { /* confirmation is best-effort; the mirror itself is saved */ }
  }
  return { snapshot, confirmed }
}

export async function writePendingPreferences(snapshot, env = process.env) {
  const normalized = normalizePreferences(snapshot)
  if (!normalized) return false
  await writeJsonAtomic(pendingPreferencesFile(env), normalized)
  return true
}

export async function readPendingPreferences(env = process.env) {
  try {
    const raw = await readJson(pendingPreferencesFile(env), null)
    if (!raw || !isPreferencesSnapshot(raw)) return null
    return normalizePreferences(raw)
  } catch {
    return null
  }
}

export async function clearPendingPreferences(env = process.env) {
  try { await rm(pendingPreferencesFile(env), { force: true }) } catch { /* ignore */ }
}

async function loadBackupPreferences(options, config) {
  if (!config.syncPreferences) return null
  if (options.preferences) return normalizePreferences(options.preferences)
  const env = options.env || process.env
  const mirrored = await readPreferencesMirror(env)
  if (!mirrored) return null
  // Pinned membership lives in the host registry and may be newer than the
  // last mirrored renderer snapshot (pin actions do not rewrite localStorage).
  const registry = readWorkspaceRegistry(dshHome(env))
  return withPinnedSessionIds(mirrored, registry.pinned, mirrored.updatedAt)
}

export async function appendLog(line, env = process.env) {
  try {
    await mkdir(syncHome(env), { recursive: true })
    await writeFile(logFile(env), '[' + new Date().toISOString() + '] ' + line.replace(/\s+$/, '') + '\n', { flag: 'a' })
  } catch { /* diagnostics must never break a sync */ }
}

export async function acquireLock(env = process.env) {
  const file = lockFile(env)
  await mkdir(dirname(file), { recursive: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await import('node:fs/promises').then(fs => fs.open(file, 'wx'))
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
      await handle.close()
      let released = false
      return async () => {
        if (released) return
        released = true
        try { await rm(file, { force: true }) } catch { /* ignore */ }
      }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      try {
        const info = JSON.parse(await readFile(file, 'utf8'))
        const age = Date.now() - Date.parse(info.at)
        if (Number.isFinite(age) && age < LOCK_STALE_MS) throw syncError('sync-busy', 'Another sync is already running')
      } catch (readError) {
        if (readError && readError.code === 'sync-busy') throw readError
      }
      try { await rm(file, { force: true }) } catch { /* ignore */ }
    }
  }
  throw syncError('sync-busy', 'Cannot acquire the sync lock')
}

export async function isLocked(env = process.env) {
  try {
    const info = JSON.parse(await readFile(lockFile(env), 'utf8'))
    const age = Date.now() - Date.parse(info.at)
    if (Number.isFinite(age) && age >= LOCK_STALE_MS) return false
    return true
  } catch { return false }
}

function comparablePath(value) {
  return resolve(value).replace(/[\\/]+$/, '').toLowerCase()
}

function insideRepo(localDir, target) {
  const root = comparablePath(localDir)
  const path = comparablePath(target)
  return path === root || path.startsWith(root + sep.toLowerCase())
}

function readWorkspaceRegistry(home) {
  const file = join(home, 'storages', 'workspace.json')
  const fallback = { archived: new Set(), pinned: [], workspaces: [], bySession: new Map() }
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
  const unitVersion = parsed && parsed.unit && typeof parsed.unit === 'object' && typeof parsed.unit.version === 'number' ? parsed.unit.version : 0
  const global = parsed && parsed.global && typeof parsed.global === 'object' ? parsed.global : {}
  const archived = new Set(Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds : [])
  const pinned = Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds.filter(id => typeof id === 'string') : []
  const tables = parsed && parsed.tables && typeof parsed.tables === 'object' ? parsed.tables : {}
  const bySession = new Map()
  const workspaces = []
  const table = tables.workspaces && typeof tables.workspaces === 'object' ? tables.workspaces : {}
  // DSH 0.4 (workspace unit v3) keeps directories in `environments` records
  // referenced by `defaultEnvironmentId`; v2 records still carry `path`.
  const environments = tables.environments && typeof tables.environments === 'object' ? tables.environments : {}
  for (const [id, entity] of Object.entries(table)) {
    if (!entity || typeof entity !== 'object') continue
    let directories = []
    const envModels = []
    let defaultEnvironmentId
    if (typeof entity.path === 'string' && entity.path.length > 0) {
      directories = [entity.path]
      // Legacy v2 workspaces have no environment records. The portable v3
      // model represents them as one saved environment with the workspace
      // directory as its single resource.
      const syntheticId = `legacy-env-${workspaceKey(resolve(entity.path))}`
      defaultEnvironmentId = syntheticId
      envModels.push({ id: syntheticId, resources: [{ kind: 'dir', path: resolve(entity.path) }] })
    } else if (typeof entity.defaultEnvironmentId === 'string') {
      defaultEnvironmentId = entity.defaultEnvironmentId
      for (const [envId, environment] of Object.entries(environments)) {
        // Only the environment named by this workspace belongs to its archive
        // model. Other records in the shared registry belong to other
        // workspaces (possibly sharing the same main directory) and must not be
        // copied into this workspace's backup/export metadata.
        if (envId !== defaultEnvironmentId) continue
        if (!environment || typeof environment !== 'object') continue
        const resources = Array.isArray(environment.resources)
          ? environment.resources
            .filter(item => item && typeof item === 'object' && typeof item.kind === 'string' && typeof item.path === 'string' && item.path.length > 0)
            .map(item => ({ kind: item.kind, path: resolve(item.path) }))
          : []
        envModels.push({ id: envId, resources })
      }
      const active = envModels.find(item => item.id === defaultEnvironmentId)
      directories = active ? active.resources.filter(item => item.kind === 'dir').map(item => item.path) : []
    }
    if (directories.length === 0) continue
    const main = resolve(directories[0])
    const allDirectories = directories.map(dir => resolve(dir))
    const title = typeof entity.title === 'string' ? entity.title : main
    const key = workspaceKey(main)
    // Portable modern (v3-style) workspace model used by backup manifests.
    const archive = {
      key,
      workspaceId: id,
      title,
      path: main,
      directories: allDirectories,
      defaultEnvironmentId,
      environments: envModels,
    }
    const workspace = { id, path: main, title, key, archive }
    if (directories.length > 1) workspace.directories = allDirectories
    workspaces.push(workspace)
    if (Array.isArray(entity.sessionIds)) {
      for (const sessionId of entity.sessionIds) bySession.set(sessionId, workspace)
    }
  }
  return { archived, pinned, workspaces, bySession, modern: unitVersion >= 3 }
}

function matchWorkspace(registry, cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  // In DSH 0.4 membership is the recorded account only (found via bySession),
  // not the session's working directory.
  if (registry.modern) return undefined
  const target = comparablePath(cwd)
  return registry.workspaces.find(item => {
    const directories = Array.isArray(item.directories) ? item.directories : [item.path]
    return directories.some(dir => comparablePath(dir) === target)
  })
}

/** Attribute a subagent context to a workspace without treating cwd as accounting for roots. */
function workspaceContainingDirectory(registry, cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const target = comparablePath(cwd)
  return registry.workspaces.find(item => {
    const directories = Array.isArray(item.directories) && item.directories.length > 0 ? item.directories : [item.path]
    return directories.some(dir => typeof dir === 'string' && comparablePath(dir) === target)
  })
}

function owningWorkspaceOfSubagent(session, registry, scannedById) {
  const own = registry.bySession.get(session.id)
  if (own) return own
  // DSH keeps subagent logs outside every workspace's durable sessionIds.
  // Prefer the account of the nearest ancestor and fall back to the recorded
  // working directory only when the parent chain is absent locally.
  let cursor = session.parentSessionId
  const seen = new Set()
  while (typeof cursor === 'string' && cursor.length > 0 && !seen.has(cursor)) {
    seen.add(cursor)
    const owner = registry.bySession.get(cursor)
    if (owner) return owner
    const parent = scannedById.get(cursor)
    if (!parent) break
    cursor = parent.parentSessionId
  }
  return workspaceContainingDirectory(registry, session.header ? session.header.cwd : undefined)
}

function decodeSegment(name) {
  return name.replace(/~([0-9A-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

function attachmentIds(raw) {
  const ids = new Set()
  const scan = text => {
    ATTACHMENT_ID_RE.lastIndex = 0
    let match
    while ((match = ATTACHMENT_ID_RE.exec(text)) !== null) ids.add(match[1])
  }
  if (raw.length >= 4 && raw.readUInt32LE(0) === 0xFD2FB528) {
    for (const frame of scanZstdFrames(raw).frames) {
      try { scan(zlib.zstdDecompressSync(raw.subarray(frame.start, frame.end)).toString('utf8')) } catch { /* torn frame */ }
    }
  } else {
    scan(raw.toString('utf8'))
  }
  return [...ids].sort()
}

/**
 * Read presentation metadata from one persisted log in a single decode pass:
 * the latest accepted title and, for a subagent context, the identity from its
 * first `subagent/descriptor` event. DSH never gives a subagent child a
 * session/title event: it is a real conversation kept for its parent session,
 * not a provisional "New session" row. Only the last title event counts, so a
 * user rename pins the name over earlier automatic titles.
 */
function readLogPresentation(raw, compressed) {
  const empty = { title: null, subagentLabel: null, subagentMode: null, subagentProvider: null }
  let text
  try {
    text = decodeLog(raw, compressed)
  } catch {
    return empty
  }
  const lines = text.split('\n')
  let latest = null
  let descriptor = null
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]
    if (line.length === 0) continue
    if (line.indexOf('"session/title"') !== -1) {
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event && event.type === 'session/title' && event.data && typeof event.data.title === 'string') latest = event.data.title
      continue
    }
    if (descriptor === null && line.indexOf('"subagent/descriptor"') !== -1) {
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (!event || event.type !== 'subagent/descriptor' || !event.data || typeof event.data !== 'object') continue
      descriptor = {
        subagentLabel: typeof event.data.label === 'string' && event.data.label.trim().length > 0 ? event.data.label.trim() : null,
        subagentMode: typeof event.data.mode === 'string' ? event.data.mode : null,
        subagentProvider: typeof event.data.provider === 'string' ? event.data.provider : null,
      }
    }
  }
  return {
    title: latest,
    subagentLabel: descriptor ? descriptor.subagentLabel : null,
    subagentMode: descriptor ? descriptor.subagentMode : null,
    subagentProvider: descriptor ? descriptor.subagentProvider : null,
  }
}

/**
 * Decide whether an archived session may be restored. A titled root session is
 * valid. A subagent context (header origin `subagent`) is valid without a
 * title because DSH never titles those logs. An untitled root log — the
 * provisional "New session" placeholder or a log whose title is blank — is
 * still excluded. `known: false` means the archive could not be classified.
 */
async function archiveEligibility(absolute) {
  try {
    const archive = readArchive(await readFile(absolute))
    const logEntry = archive.find(entry => /^session\/session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/.test(entry.name))
    if (!logEntry) return { known: true, eligible: false, titled: false, subagent: false }
    const compressed = logEntry.name.endsWith('.zstd')
    const presentation = readLogPresentation(logEntry.data, compressed)
    let header = {}
    try { header = readLogHeader(logEntry.data, compressed) || {} } catch { header = {} }
    if (!header || typeof header !== 'object' || typeof header.type !== 'string') {
      // readLogHeader requires a healthy header frame; the decoded first line
      // is an equivalent fallback for legacy archives with a torn zstd frame.
      try {
        const plain = decodeLog(logEntry.data, compressed)
        const newline = plain.indexOf('\n')
        header = JSON.parse(newline === -1 ? plain : plain.slice(0, newline))
      } catch { header = {} }
    }
    const subagent = Boolean(header && header.origin === 'subagent')
    let title = presentation.title
    if (title === null) {
      try { title = readLogHeader(logEntry.data, compressed).title } catch { title = null }
    }
    if ((typeof title !== 'string' || title.trim().length === 0)) {
      const manifestEntry = archive.find(entry => entry.name === 'session/manifest.json')
      if (manifestEntry) {
        try {
          const manifest = JSON.parse(manifestEntry.data.toString('utf8'))
          if (typeof manifest.title === 'string') title = manifest.title
        } catch { /* ignore malformed legacy manifest */ }
      }
    }
    const titled = typeof title === 'string' && title.trim().length > 0
    return {
      known: true,
      eligible: titled || subagent,
      titled,
      subagent,
      origin: typeof header.origin === 'string' ? header.origin : null,
    }
  } catch {
    return { known: false, eligible: false, titled: false, subagent: false }
  }
}

function fingerprint(session, raw, includeAttachments) {
  const hash = createHash('sha256')
  hash.update('dsh-sync-v1\0')
  hash.update(session.id + '\0')
  hash.update((session.archived ? '1' : '0') + '\0')
  hash.update((session.workspacePath || '') + '\0')
  hash.update((includeAttachments ? '1' : '0') + '\0')
  hash.update(raw)
  hash.update('\0')
  hash.update((includeAttachments ? session.attachmentIds : []).join(','))
  return hash.digest('hex')
}

function selectLog(entries) {
  let best
  for (const entry of entries) {
    const match = GENERATION_LOG_RE.exec(entry)
    if (!match) continue
    const version = match[1].includes('.v') ? Number(match[1].slice(2)) : 0
    if (!best || version > best.version) best = { name: entry, version }
  }
  return best
}

export async function scanLocalSessions(options = {}) {
  const sessionsRoot = options.sessionsRoot || join(dshHome(options.env), 'sessions')
  const home = options.dshHome || dshHome(options.env)
  const running = new Set(options.runningIds || [])
  const scope = new Set((options.scopePaths || []).map(comparablePath))
  const registry = readWorkspaceRegistry(home)
  const includeAttachments = options.includeAttachments !== false
  const sessions = []
  const errors = []
  const rawById = new Map()
  let projects = []
  try { projects = await readdir(sessionsRoot, { withFileTypes: true }) } catch { return { sessions, errors, workspaces: registry.workspaces } }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const projectDir = join(sessionsRoot, project.name)
    let entries = []
    try { entries = await readdir(projectDir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const sessionDir = join(projectDir, entry.name)
      let names = []
      try { names = await readdir(sessionDir) } catch { continue }
      const log = selectLog(names)
      if (!log) continue
      const logPath = join(sessionDir, log.name)
      try {
        const raw = await readFile(logPath)
        const compressed = log.name.endsWith('.zstd')
        const header = readLogHeader(raw, compressed)
        const id = typeof header.id === 'string' && header.id.length > 0 ? header.id : decodeSegment(entry.name)
        if (running.has(id)) continue
        const presentation = readLogPresentation(raw, compressed)
        const latestTitle = presentation.title
        const titleCandidate = latestTitle !== null ? latestTitle : (typeof header.title === 'string' ? header.title : null)
        const title = typeof titleCandidate === 'string' && titleCandidate.trim().length > 0 ? titleCandidate.trim() : null
        const subagent = header.origin === 'subagent'
        const parentSessionId = subagent && typeof header.parentSession === 'string' && header.parentSession.length > 0 ? header.parentSession : null
        const workspace = registry.bySession.get(id) || matchWorkspace(registry, header.cwd)
        const session = {
          id,
          title,
          titled: title !== null,
          subagent,
          origin: typeof header.origin === 'string' ? header.origin : null,
          parentSessionId,
          delegationDepth: typeof header.delegationDepth === 'number' && Number.isFinite(header.delegationDepth) ? header.delegationDepth : 0,
          subagentLabel: subagent ? presentation.subagentLabel : null,
          subagentMode: subagent ? presentation.subagentMode : null,
          subagentProvider: subagent ? presentation.subagentProvider : null,
          header,
          logPath,
          logName: log.name,
          version: header.version,
          workspacePath: workspace ? workspace.path : null,
          workspaceId: workspace ? workspace.id : null,
          workspaceTitle: workspace ? workspace.title : '未关联工作区',
          workspaceKey: workspaceKey(workspace ? workspace.path : null),
          workspaceModel: workspace && workspace.archive ? workspace.archive : null,
          dshFamily: registry.modern ? 'modern' : 'legacy',
          archived: registry.archived.has(id),
          attachmentIds: attachmentIds(raw),
          sizeBytes: raw.length,
          updatedAt: new Date().toISOString(),
        }
        rawById.set(id, raw)
        sessions.push(session)
      } catch (error) {
        errors.push({ path: logPath, message: error && error.message ? error.message : String(error) })
      }
    }
  }
  // Attribute subagent contexts after the full scan so the parent chain is
  // available regardless of directory iteration order. DSH 0.4 keeps these
  // logs out of every workspace account, so their owner must come from the
  // parent chain or, as a fallback, from the directory they were recorded in.
  const scannedById = new Map(sessions.map(session => [session.id, session]))
  for (const session of sessions) {
    if (!session.subagent) continue
    const workspace = owningWorkspaceOfSubagent(session, registry, scannedById)
    if (!workspace) continue
    session.workspacePath = workspace.path
    session.workspaceId = workspace.id
    session.workspaceTitle = workspace.title
    session.workspaceKey = workspaceKey(workspace.path)
    session.workspaceModel = workspace.archive || null
  }
  for (const session of sessions) session.hash = fingerprint(session, rawById.get(session.id), includeAttachments)
  let result = sessions
  if (scope.size > 0) {
    result = sessions.filter(session => session.workspacePath && scope.has(comparablePath(session.workspacePath)))
  }
  result.sort((a, b) => a.id.localeCompare(b.id))
  return { sessions: result, errors, workspaces: registry.workspaces, archived: registry.archived }
}

function attachmentStoreRoot(home) {
  return join(home, 'attachments', 'v1')
}

function attachmentPaths(hex) {
  const prefix = hex.slice(0, 2)
  return ['objects/' + prefix + '/' + hex, 'file-objects/' + prefix + '/' + hex]
}

async function fileExists(path) {
  try { const info = await stat(path); return info.isFile() } catch { return false }
}

async function directoryExists(path) {
  if (typeof path !== 'string' || path.length === 0) return false
  try { const info = await stat(path); return info.isDirectory() } catch { return false }
}

/**
 * Fingerprint of the copy a restore just wrote to this device. The host
 * rewrites the header cwd to the target workspace, so the archive fingerprint
 * from the other machine cannot be reused as the local baseline. Computing it
 * from the returned import location avoids depending on registry persistence
 * order.
 */
async function hashImportedCopy(id, restored, options, includeAttachments, fallbackArchived) {
  const cwd = restored && typeof restored.cwd === 'string' && restored.cwd.length > 0 ? restored.cwd : null
  const logName = restored && typeof restored.logName === 'string' && restored.logName.length > 0 ? restored.logName : null
  if (!cwd || !logName) return null
  const sessionsRoot = options.sessionsRoot || join(dshHome(options.env), 'sessions')
  const raw = await readFile(join(sessionsRoot, projectKey(cwd), encodeSegment(id), logName))
  const archived = typeof restored.archived === 'boolean' ? restored.archived : fallbackArchived
  return fingerprint({ id, archived, workspacePath: cwd, attachmentIds: attachmentIds(raw) }, raw, includeAttachments)
}

export async function buildSessionPackage(session, options = {}) {
  const home = options.dshHome || dshHome(options.env)
  const includeAttachments = options.includeAttachments !== false
  const raw = await readFile(session.logPath)
  const entries = [{ name: 'session/' + session.logName, data: raw }]
  const included = []
  const missing = []
  if (includeAttachments) {
    for (const attachmentId of session.attachmentIds) {
      const hex = attachmentId.slice('sha256:'.length)
      let found = false
      for (const rel of attachmentPaths(hex)) {
        const source = join(attachmentStoreRoot(home), ...rel.split('/'))
        if (!(await fileExists(source))) continue
        found = true
        included.push(rel)
        entries.push({ name: 'attachments/v1/' + rel, data: await readFile(source) })
        break
      }
      if (!found) missing.push(attachmentId)
    }
  }
  const manifest = {
    schema: 1,
    kind: 'dsh-session-export',
    ...archiveEnvelope(session.dshFamily || options.dshFamily || 'legacy'),
    sessionId: session.id,
    title: session.title,
    titled: session.titled === true,
    subagent: session.subagent === true,
    subagentLabel: session.subagentLabel ?? null,
    version: session.version,
    createdAt: session.header.createdAt,
    cwd: session.header.cwd ?? null,
    parentSession: session.header.parentSession ?? null,
    agentPreset: session.header.agentPreset ?? null,
    origin: session.header.origin ?? null,
    isSeeded: Boolean(session.header.isSeeded),
    delegationDepth: session.header.delegationDepth ?? 0,
    archived: session.archived,
    logName: session.logName,
    attachments: included,
    missingAttachments: missing,
    draftName: null,
    exportedAt: new Date().toISOString(),
    workspace: session.workspaceModel || null,
  }
  entries.push({ name: 'session/manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') })
  return { data: writeArchive('zip', entries), manifest, included, missing }
}

// Keep a workspace model to the directories that belong to that workspace.
// Legacy archives embedded the entire registry environment table; only the
// workspace's own directory list may survive into manifests and restore input.
function sanitizeArchivedWorkspaceModel(raw, fallback = {}) {
  if (!raw || typeof raw !== 'object') return null
  const pick = value => typeof value === 'string' && value.length > 0 ? value : undefined
  const workspaceId = pick(raw.workspaceId) || pick(fallback.workspaceId)
  const title = pick(raw.title) || pick(fallback.title)
  let listed = Array.isArray(raw.directories) ? raw.directories.filter(pick) : []
  if (listed.length === 0) {
    const active = Array.isArray(raw.environments)
      ? raw.environments.find(env => env && env.id === raw.defaultEnvironmentId)
      : undefined
    if (active && Array.isArray(active.resources)) {
      listed = active.resources.filter(item => item && item.kind === 'dir').map(item => item.path).filter(pick)
    }
  }
  if (listed.length === 0) {
    const single = pick(raw.path)
    if (single) listed = [single]
  }
  if (listed.length === 0) return null
  const main = pick(raw.path) || listed[0]
  const ordered = []
  const seen = new Set()
  for (const directory of [main, ...listed]) {
    const key = comparablePath(directory)
    if (seen.has(key)) continue
    seen.add(key)
    ordered.push(directory)
  }
  return modernWorkspaceModel({
    id: workspaceId,
    title,
    environmentId: pick(raw.defaultEnvironmentId),
    key: pick(raw.key),
    resources: ordered.map(path => ({ kind: 'dir', path })),
  })
}

export async function writeWorkspaceManifests(localDir, index, workspaceModels = new Map()) {
  const groups = new Map()
  for (const [id, entry] of Object.entries(index.sessions)) {
    const key = entry.workspaceKey || workspaceKey(entry.workspacePath)
    const workspaceId = typeof entry.workspaceId === 'string' && entry.workspaceId.length > 0 ? entry.workspaceId : null
    // A workspaceKey is derived from the main directory, which several DSH
    // 0.4 workspaces may share. Group by durable identity plus the historical
    // key: shared directories stay separate, while older backups that kept a
    // workspace at more than one path over time retain each manifest.
    const identity = (workspaceId ? workspaceId + '|' : '') + key
    if (!groups.has(identity)) {
      groups.set(identity, { identity, key, workspaceId, title: entry.workspaceTitle || '未关联工作区', path: entry.workspacePath || null, sessions: [], subagentSessions: [] })
    }
    const group = groups.get(identity)
    // A subagent context is stored beside its parent's archive but is never a
    // member of the workspace's durable sessionIds; listing it under `sessions`
    // would make restore attach it as a top-level workspace session.
    if (entry.subagent === true) group.subagentSessions.push(id)
    else group.sessions.push(id)
  }
  const desired = new Map()
  for (const group of groups.values()) {
    // Single-workspace directories keep the historical `<workspaceKey>`
    // layout. Additional workspaces sharing that main directory get a stable
    // suffix so one manifest never overwrites another.
    let directory = group.key
    if (desired.has(directory)) {
      const suffix = createHash('sha256').update(group.identity).digest('hex').slice(0, 10)
      directory = group.key + '-' + suffix
      let attempt = 1
      while (desired.has(directory)) directory = group.key + '-' + suffix + '-' + (++attempt)
    }
    const captured = workspaceModels && workspaceModels.get ? workspaceModels.get(group.identity) : null
    const family = captured && captured.family ? captured.family : 'legacy'
    const model = captured && captured.model
      ? sanitizeArchivedWorkspaceModel(captured.model, { workspaceId: group.workspaceId, title: group.title })
      : null
    const manifest = {
      schema: 1,
      ...archiveEnvelope(family),
      workspaceKey: group.key,
      title: group.title,
      path: group.path,
      sessions: group.sessions.sort(),
    }
    if (group.subagentSessions.length > 0) manifest.subagentSessions = group.subagentSessions.sort()
    if (group.workspaceId || (model && model.workspaceId)) manifest.workspaceId = (model && model.workspaceId) || group.workspaceId
    if (model) {
      manifest.directories = model.directories
      manifest.defaultEnvironmentId = model.defaultEnvironmentId
      manifest.environments = model.environments
    }
    desired.set(directory, manifest)
  }
  let changed = false
  const root = join(localDir, 'workspaces')
  for (const [directory, manifest] of desired) {
    const file = join(root, directory, 'workspace.json')
    let existing = null
    try { existing = JSON.parse(await readFile(file, 'utf8')) } catch { existing = null }
    if (existing && JSON.stringify(existing) === JSON.stringify(manifest)) continue
    await writeJsonAtomic(file, manifest)
    changed = true
  }
  // Backup manifests are wholly owned by this plugin. Remove stale copies so
  // old polluted models cannot be read alongside their replacement.
  let present = []
  try { present = await readdir(root, { withFileTypes: true }) } catch { present = [] }
  for (const entry of present) {
    if (!entry.isDirectory() || desired.has(entry.name)) continue
    const directory = join(root, entry.name)
    try {
      const old = JSON.parse(await readFile(join(directory, 'workspace.json'), 'utf8'))
      if (!old || old.schema !== 1 || typeof old.workspaceKey !== 'string') continue
    } catch { continue }
    await rm(directory, { recursive: true, force: true })
    changed = true
  }
  return changed
}

// ---------------------------------------------------------------------------
// Git / authentication.
// ---------------------------------------------------------------------------

function authEnvironment(config) {
  const env = {
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  }
  if (/^ssh:\/\//i.test(config.remoteUrl) || /^[^/]+@[^:]+:/.test(config.remoteUrl)) {
    env.GIT_SSH_COMMAND = process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes'
  }
  return env
}

async function ghToken() {
  try {
    const { stdout } = await execFileAsync('gh', ['auth', 'token'], { windowsHide: true, timeout: 30000, encoding: 'utf8' })
    const token = stdout.trim()
    if (!token) throw new Error('empty token')
    return token
  } catch (error) {
    throw syncError('auth-failed', 'GitHub CLI is not authenticated: ' + (error && error.message ? error.message : String(error)))
  }
}

async function gitEnvironment(config) {
  const env = { ...process.env, ...authEnvironment(config) }
  if (config.authMode === 'gh') {
    const token = await ghToken()
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = 'http.extraheader'
    env.GIT_CONFIG_VALUE_0 = 'AUTHORIZATION: bearer ' + token
  }
  return env
}

function gitMessage(error) {
  const stderr = error && error.stderr ? String(error.stderr).trim() : ''
  const stdout = error && error.stdout ? String(error.stdout).trim() : ''
  return stderr || stdout || (error && error.message ? error.message : String(error))
}

async function runGit(args, options = {}) {
  const env = options.env || await gitEnvironment(options.config || defaultConfig())
  try {
    const result = await execFileAsync('git', args, {
      cwd: options.cwd,
      env,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      encoding: 'utf8',
    })
    return { ok: true, code: 0, stdout: result.stdout || '', stderr: result.stderr || '' }
  } catch (error) {
    const result = { ok: false, code: error && error.code, stdout: error && error.stdout ? String(error.stdout) : '', stderr: gitMessage(error) }
    if (options.allowFail) return result
    throw syncError('git-failed', 'git ' + args[0] + ' failed: ' + result.stderr.slice(0, 2000))
  }
}

async function isGitRepo(localDir) {
  if (!existsSync(join(localDir, '.git'))) return false
  const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: localDir, allowFail: true })
  return top.ok && comparablePath(top.stdout.trim()) === comparablePath(localDir)
}

// GitHub can create repositories with either SHA-1 or SHA-256 object IDs. The
// local repository must use the same format as the remote, otherwise push fails
// with "the receiving end does not support this repository's hash algorithm".
// The format is advertised on stderr by the Git wire protocol.
async function remoteObjectFormat(config) {
  const env = { ...(await gitEnvironment(config)), GIT_TRACE_PACKET: '1' }
  const result = await runGit(['ls-remote', '--heads', config.remoteUrl, config.branch], { config, env, allowFail: true })
  const trace = (result.stdout || '') + '\n' + (result.stderr || '')
  const match = /object-format=(sha1|sha256)/.exec(trace)
  return match ? match[1] : null
}

export async function ensureRepo(config) {
  await mkdir(config.localDir, { recursive: true })
  const remoteFormat = await remoteObjectFormat(config)
  if (!(await isGitRepo(config.localDir))) {
    if (existsSync(join(config.localDir, '.git'))) {
      throw syncError('repo-invalid', 'The selected directory is not the root of its Git worktree')
    }
    const args = ['init']
    if (remoteFormat) args.push('--object-format=' + remoteFormat)
    args.push('-b', config.branch)
    const init = await runGit(args, { cwd: config.localDir, config, allowFail: true })
    if (!init.ok) throw syncError('repo-init-failed', 'Cannot initialise the repository: ' + init.stderr)
  }
  const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: config.localDir, config })
  if (comparablePath(top.stdout.trim()) !== comparablePath(config.localDir)) {
    throw syncError('repo-invalid', 'The selected directory is not the root of its Git worktree')
  }
  const localFormat = await runGit(['rev-parse', '--show-object-format'], { cwd: config.localDir, config, allowFail: true })
  if (remoteFormat && localFormat.ok && localFormat.stdout.trim() !== remoteFormat) {
    throw syncError(
      'repo-format-mismatch',
      'The local repository uses ' + localFormat.stdout.trim() + ' but ' + config.remoteUrl + ' uses ' + remoteFormat +
      '. Move ' + join(config.localDir, '.git') + ' aside and retry, or choose another local directory.',
    )
  }
  const current = await runGit(['remote', 'get-url', 'origin'], { cwd: config.localDir, config, allowFail: true })
  if (!current.ok) {
    await runGit(['remote', 'add', 'origin', config.remoteUrl], { cwd: config.localDir, config })
  } else if (current.stdout.trim() !== config.remoteUrl) {
    await runGit(['remote', 'set-url', 'origin', config.remoteUrl], { cwd: config.localDir, config })
  }
  const userName = await runGit(['config', 'user.name'], { cwd: config.localDir, config, allowFail: true })
  if (!userName.ok || userName.stdout.trim().length === 0) {
    await runGit(['config', 'user.name', 'DSH Session Sync'], { cwd: config.localDir, config })
  }
  const userEmail = await runGit(['config', 'user.email'], { cwd: config.localDir, config, allowFail: true })
  if (!userEmail.ok || userEmail.stdout.trim().length === 0) {
    await runGit(['config', 'user.email', 'dsh-sync@localhost'], { cwd: config.localDir, config })
  }
  const fetch = await runGit(['fetch', 'origin', config.branch], { cwd: config.localDir, config, allowFail: true })
  const hasRemoteBranch = fetch.ok
  if (!fetch.ok && !/couldn't find remote ref|could not find remote ref/i.test(fetch.stderr)) {
    throw syncError('git-fetch-failed', 'Cannot fetch ' + config.remoteUrl + ': ' + fetch.stderr.slice(0, 2000))
  }
  const head = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: config.localDir, config, allowFail: true })
  if (hasRemoteBranch) {
    if (head.ok) {
      const merge = await runGit(['merge', '--ff-only', 'FETCH_HEAD'], { cwd: config.localDir, config, allowFail: true })
      if (!merge.ok) throw syncError('repo-diverged', 'Local repository diverged from the remote branch; resolve it manually before syncing')
    } else {
      await runGit(['checkout', '-B', config.branch, 'FETCH_HEAD'], { cwd: config.localDir, config })
    }
  }
  return { localDir: config.localDir, remoteUrl: config.remoteUrl, branch: config.branch, hasRemoteBranch }
}

function parseHttpsRemote(remote) {
  let url
  try { url = new URL(remote) } catch { return null }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  return { protocol: url.protocol.slice(0, -1), host: url.host }
}

export async function storeToken(remoteUrl, token) {
  if (typeof token !== 'string' || token.trim().length === 0) throw syncError('config-invalid', 'A token is required')
  const parsed = parseHttpsRemote(remoteUrl)
  if (!parsed) throw syncError('config-invalid', 'Tokens can only be stored for HTTPS remotes; use SSH or Windows credentials otherwise')
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', ['credential', 'approve'], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', error => rejectPromise(syncError('auth-failed', 'Cannot run git credential: ' + error.message)))
    child.on('close', code => {
      if (code === 0) resolvePromise()
      else rejectPromise(syncError('auth-failed', 'git credential approve failed: ' + stderr.trim()))
    })
    child.stdin.end('protocol=' + parsed.protocol + '\nhost=' + parsed.host + '\nusername=x-access-token\npassword=' + token.trim() + '\n\n')
  })
}

/**
 * Prepare the OneDrive folder used as the repository. With `mustExist`
 * (restore) the folder has to be present already; a backup creates it on
 * first use, just like the Git provider creates its worktree.
 */
async function ensureOneDriveRepo(config, options = {}) {
  const env = options.env || process.env
  const root = assertOneDriveRepo(config.localDir, env)
  if (options.mustExist) {
    let info
    try {
      info = await stat(config.localDir)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        throw syncError('repo-missing', 'The OneDrive folder does not exist on this device yet: ' + config.localDir + '. Wait for OneDrive to finish syncing the folder, or check the path.')
      }
      throw error
    }
    if (!info.isDirectory()) throw syncError('repo-invalid', 'The selected OneDrive path is not a folder: ' + config.localDir)
  } else {
    try {
      await mkdir(config.localDir, { recursive: true })
    } catch (error) {
      throw syncError('repo-create-failed', 'Cannot create the OneDrive folder ' + config.localDir + ': ' + (error && error.message ? error.message : String(error)))
    }
    const info = await stat(config.localDir)
    if (!info.isDirectory()) throw syncError('repo-invalid', 'The selected OneDrive path is not a folder: ' + config.localDir)
  }
  return { provider: 'onedrive', localDir: config.localDir, root }
}

async function testOneDriveConnection(config, options = {}) {
  const env = options.env || process.env
  const root = assertOneDriveRepo(config.localDir, env)
  let info
  try {
    info = await stat(config.localDir)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        ok: true, provider: 'onedrive', localDir: config.localDir, root,
        exists: false, writable: false, initialized: false, remoteSessions: 0, updatedAt: null,
      }
    }
    throw error
  }
  if (!info.isDirectory()) throw syncError('repo-invalid', 'The selected OneDrive path is not a folder: ' + config.localDir)
  // A real write proves the folder is reachable and not read-only. The probe
  // ends in `.tmp` so OneDrive never uploads it.
  const probe = join(config.localDir, 'dsh-sync-probe-' + process.pid + '-' + randomUUID().slice(0, 8) + '.tmp')
  try {
    await writeFile(probe, 'probe')
  } catch (error) {
    throw syncError('connection-failed', 'The OneDrive folder is not writable: ' + (error && error.message ? error.message : String(error)))
  } finally {
    try { await rm(probe, { force: true }) } catch { /* ignore cleanup failure */ }
  }
  const initialized = existsSync(indexFile(config.localDir, 'onedrive'))
  let remoteSessions = 0
  let updatedAt = null
  if (initialized) {
    const index = await readIndex(config.localDir, 'onedrive')
    remoteSessions = Object.keys(index.sessions).length
    updatedAt = index.updatedAt
  }
  return {
    ok: true, provider: 'onedrive', localDir: config.localDir, root,
    exists: true, writable: true, initialized, remoteSessions, updatedAt,
  }
}

export async function testConnection(config, options = {}) {
  const normalized = normalizeConfig(config, { env: options.env || process.env })
  if (!normalized) throw syncError('config-invalid', 'The configuration is empty')
  if (normalized.provider === 'onedrive') return await testOneDriveConnection(normalized, options)
  const env = await gitEnvironment(normalized)
  const result = await runGit(['ls-remote', '--heads', normalized.remoteUrl, normalized.branch], { config: normalized, env, allowFail: true })
  if (!result.ok) throw syncError('connection-failed', 'Cannot reach the remote: ' + result.stderr.slice(0, 2000))
  const refs = result.stdout.split('\n').filter(Boolean)
  return { ok: true, provider: 'git', remoteUrl: normalized.remoteUrl, branch: normalized.branch, refs: refs.length, found: refs.length > 0 }
}

// ---------------------------------------------------------------------------
// Backup.
// ---------------------------------------------------------------------------

function archiveAbsolute(localDir, archivePath) {
  if (typeof archivePath !== 'string' || archivePath.length === 0) return null
  const absolute = join(localDir, ...archivePath.split('/'))
  if (!insideRepo(localDir, absolute)) throw syncError('index-invalid', 'Index entry escapes the sync repository')
  return absolute
}

/**
 * 本地删除墓碑只在共享仓库仍保留该会话时有意义：keep 模式用它保护远端副本
 * 并阻止自动还原。旧版本在 delete 模式已经移除归档和索引后仍永远保留
 * `deleted: true`，或会话以不变指纹重新出现时也未清除。这里清理这些失效墓碑；
 * 状态查询复用同一规则，下一次成功备份再把清理持久化，无需手动删除 state。
 */
function pruneStaleDeletionTombstones(state, index) {
  const remote = index && index.sessions && typeof index.sessions === 'object' ? index.sessions : {}
  for (const [id, entry] of Object.entries(state.sessions || {})) {
    if (!entry || entry.deleted !== true) continue
    if (Object.prototype.hasOwnProperty.call(remote, id)) continue
    delete state.sessions[id]
  }
}

function pendingLocalDeletionCount(state, index) {
  const remote = index && index.sessions && typeof index.sessions === 'object' ? index.sessions : {}
  return Object.entries(state.sessions || {}).filter(([id, entry]) => entry
    && entry.deleted === true
    && Object.prototype.hasOwnProperty.call(remote, id)).length
}

/**
 * 备份中仍存在、但本机已删除的主会话明细。子智能体上下文没有独立可识别
 * 的会话名称，也不属于用户可在会话管理器里单独定位的主会话，因此只做计数，
 * 不列入该清单。`updatedAt` 是备份索引记录的最后修改时间。
 */
function pendingLocalDeletions(state, index) {
  const remote = index && index.sessions && typeof index.sessions === 'object' ? index.sessions : {}
  const rows = []
  for (const [id, tracked] of Object.entries(state.sessions || {})) {
    if (!tracked || tracked.deleted !== true) continue
    if (!Object.prototype.hasOwnProperty.call(remote, id)) continue
    const entry = remote[id]
    if (!entry || typeof entry !== 'object') continue
    if (entry.subagent === true || entry.origin === 'subagent' ||
        (typeof entry.parentSessionId === 'string' && entry.parentSessionId.length > 0)) continue
    const title = typeof entry.title === 'string' && entry.title.trim().length > 0 ? entry.title.trim() : id
    rows.push({
      id,
      title,
      workspaceTitle: typeof entry.workspaceTitle === 'string' && entry.workspaceTitle.trim().length > 0 ? entry.workspaceTitle.trim() : null,
      workspacePath: typeof entry.workspacePath === 'string' && entry.workspacePath.trim().length > 0 ? entry.workspacePath.trim() : null,
      archived: entry.archived === true,
      updatedAt: typeof entry.updatedAt === 'string' && entry.updatedAt.length > 0 ? entry.updatedAt : null,
    })
  }
  // 最近修改的会话排在最前；没有时间的旧备份排在最后，同一时间按名称稳定排序。
  rows.sort((left, right) => {
    const lt = left.updatedAt ? Date.parse(left.updatedAt) : NaN
    const rt = right.updatedAt ? Date.parse(right.updatedAt) : NaN
    const lv = Number.isFinite(lt) ? lt : -Infinity
    const rv = Number.isFinite(rt) ? rt : -Infinity
    if (lv !== rv) return rv - lv
    return left.title.localeCompare(right.title, 'zh-CN') || left.id.localeCompare(right.id)
  })
  return rows
}

/**
 * Resolve the local archive file of one pending locally-deleted main session.
 * Only ids currently in the real pending-detail list are accepted; the caller
 * cannot supply paths. The returned path is always inside the configured sync
 * repository. Status queries remain read-only and never auto-restore a row.
 */
export async function locatePendingDeletionArchive(id, options = {}) {
  const sessionId = typeof id === 'string' ? id.trim() : ''
  if (!sessionId) throw syncError('session-id-required', 'sessionId is required')
  const env = options.env || process.env
  const config = options.config || readConfig(options.configFile || configFile(env), env)
  if (!config) throw syncError('sync-not-configured', 'Session sync is not configured')
  const index = await readIndex(config.localDir, config.provider)
  const state = await readState(config.localDir, env)
  pruneStaleDeletionTombstones(state, index)
  const pending = pendingLocalDeletions(state, index).find(row => row.id === sessionId)
  if (!pending) throw syncError('pending-deletion-not-found', `No main session with a pending local deletion was found in the backup: ${sessionId}`)
  const entry = index.sessions[sessionId]
  const absolute = archiveAbsolute(config.localDir, entry && entry.archivePath)
  if (!absolute) throw syncError('archive-missing', `The backup archive path is missing for session: ${sessionId}`)
  let info
  try {
    info = await stat(absolute)
  } catch (error) {
    if (error && error.code === 'ENOENT') throw syncError('archive-missing', `The backup archive is missing or not yet downloaded: ${sessionId}`)
    throw error
  }
  if (!info.isFile()) throw syncError('archive-missing', `The backup archive is not a file: ${sessionId}`)
  return {
    id: sessionId,
    provider: config.provider,
    filePath: absolute,
    directory: dirname(absolute),
  }
}

async function writeIndex(localDir, index, provider = 'git') {
  await writeJsonAtomic(indexFile(localDir, provider), index)
}

function nextArchivePath(session) {
  return 'workspaces/' + session.workspaceKey + '/sessions/' + encodeSegment(session.id) + '.zip'
}

export async function runBackup(configInput, options = {}) {
  const config = normalizeConfig(configInput, { env: options.env || process.env })
  if (!config) throw syncError('config-invalid', 'The configuration is empty')
  const release = await acquireLock(options.env)
  const startedAt = new Date().toISOString()
  try {
    const provider = config.provider
    const repo = provider === 'onedrive'
      ? await ensureOneDriveRepo(config, { env: options.env })
      : await ensureRepo(config)
    const index = await readIndex(config.localDir, provider)
    const state = await readState(config.localDir, options.env)
    // 旧版本遗留的墓碑若远端已无对应条目，就在本次备份中自愈并持久化。
    pruneStaleDeletionTombstones(state, index)
    const localPreferences = await loadBackupPreferences(options, config)
    const rawScan = await scanLocalSessions({
      sessionsRoot: options.sessionsRoot,
      dshHome: options.dshHome,
      env: options.env,
      runningIds: options.runningIds || [],
      scopePaths: config.scope === 'workspaces' ? config.workspacePaths : [],
      includeAttachments: config.includeAttachments,
    })
    // DSH's provisional "New session" rows and other untitled root logs are not
    // backup candidates. A subagent context log is different: it is a real
    // conversation that DSH never gives a session title. Keep it (with its
    // parent lineage) while all titleless ids stay out of sidebar preferences.
    const untitled = rawScan.sessions.filter(session => !session.titled)
    const subagentSessions = rawScan.sessions.filter(session => session.subagent === true)
    const invalidUntitled = untitled.filter(session => session.subagent !== true)
    const excludedIds = new Set(invalidUntitled.map(session => session.id))
    const preferenceExcludedIds = new Set(untitled.map(session => session.id))
    const scan = { ...rawScan, sessions: rawScan.sessions.filter(session => session.titled || session.subagent === true) }
    // The persisted registry tells which DSH family this backup was produced
    // on. Every new backup is written in the modern archive format regardless.
    const registry = readWorkspaceRegistry(options.dshHome || dshHome(options.env || process.env))
    const dshFamily = registry && registry.modern ? 'modern' : 'legacy'
    const workspaceModels = new Map()
    const counts = { added: 0, modified: 0, archived: 0, removed: 0, kept: 0, otherDevices: 0, unchanged: 0, skippedRunning: (options.runningIds || []).length, untitledExcluded: invalidUntitled.length, removedUntitled: 0, subagentContexts: subagentSessions.length }
    const indexPath = indexFile(config.localDir, provider)
    // readIndex() intentionally exposes only the stable schema 1 core. Read
    // the persisted envelope separately so a backup folder written by an older
    // plugin is upgraded to formatVersion 2 even when every session is unchanged.
    let outdatedIndex = false
    if (existsSync(indexPath)) {
      try {
        const persisted = JSON.parse(await readFile(indexPath, 'utf8'))
        outdatedIndex = !persisted || persisted.formatVersion !== ARCHIVE_FORMAT_VERSION
      } catch { /* readIndex already accepted this file; leave the flag off */ }
    }
    const next = { schema: 1, updatedAt: index.updatedAt, sessions: { ...index.sessions } }
    next.formatVersion = ARCHIVE_FORMAT_VERSION
    next.format = { name: ARCHIVE_FORMAT_NAME, version: ARCHIVE_FORMAT_VERSION }
    next.target = archiveEnvelope(dshFamily).target
    next.source = { family: dshFamily }
    const currentIds = new Set(scan.sessions.map(session => session.id))
    let changed = !existsSync(indexPath) || outdatedIndex
    const errors = [...scan.errors]
    for (const session of scan.sessions) {
      const previous = index.sessions[session.id]
      if (session.workspaceModel) {
        // Workspaces may share a main directory (and therefore the path-based
        // workspaceKey). Keep their models separate by durable identity and
        // keep historical paths of one workspace as distinct manifests.
        workspaceModels.set((session.workspaceId ? session.workspaceId + '|' : '') + session.workspaceKey, { model: session.workspaceModel, family: dshFamily })
      }
      const archivePath = nextArchivePath(session)
      const absolute = archiveAbsolute(config.localDir, archivePath)
      const archiveExists = await fileExists(absolute)
      const same = previous && previous.hash === session.hash && previous.archived === session.archived &&
        previous.titled === session.titled && Boolean(previous.subagent) === Boolean(session.subagent) &&
        previous.workspacePath === session.workspacePath && previous.workspaceTitle === session.workspaceTitle &&
        previous.archivePath === archivePath && archiveExists
      if (same) {
        counts.unchanged++
        // Backfill identity metadata for repositories written before shared
        // directories were distinguished, without repacking unchanged logs.
        const previousId = typeof previous.workspaceId === 'string' && previous.workspaceId.length > 0 ? previous.workspaceId : null
        const nextId = typeof session.workspaceId === 'string' && session.workspaceId.length > 0 ? session.workspaceId : null
        if (previousId === null && nextId !== null) {
          next.sessions[session.id] = { ...previous, workspaceId: nextId }
          changed = true
        }
        // 本地重新出现的同指纹会话不能继续标为待确认删除；keep 模式墓碑也在
        // 会话被还原或复制回来时在此自动清除。
        if (state.sessions[session.id] && previous.hash === session.hash) {
          state.sessions[session.id] = { hash: session.hash, remoteHash: previous.hash, archived: previous.archived, deleted: false, archivePath: previous.archivePath }
        }
        continue
      }
      try {
        const pkg = await buildSessionPackage(session, { dshHome: options.dshHome, env: options.env, includeAttachments: config.includeAttachments })
        await writeFileAtomic(absolute, pkg.data)
        if (previous && previous.archivePath && previous.archivePath !== archivePath) {
          const old = archiveAbsolute(config.localDir, previous.archivePath)
          if (old) await rm(old, { force: true })
        }
        next.sessions[session.id] = {
          workspacePath: session.workspacePath,
          workspaceId: session.workspaceId || null,
          workspaceTitle: session.workspaceTitle,
          workspaceKey: session.workspaceKey,
          archivePath,
          hash: session.hash,
          archived: session.archived,
          title: session.title,
          titled: session.titled === true,
          subagent: session.subagent === true,
          ...(session.subagent === true ? { origin: 'subagent', parentSessionId: session.parentSessionId || null, delegationDepth: session.delegationDepth || 0 } : {}),
          sizeBytes: pkg.data.length,
          attachments: pkg.included.length > 0,
          updatedAt: new Date().toISOString(),
        }
        changed = true
        if (!previous) counts.added++
        else if (previous.archived !== session.archived) counts.archived++
        else counts.modified++
      } catch (error) {
        errors.push({ id: session.id, message: error && error.message ? error.message : String(error) })
      }
    }
    const scopePaths = new Set(config.scope === 'workspaces' ? config.workspacePaths.map(comparablePath) : [])
    for (const [id, previous] of Object.entries(index.sessions)) {
      if (currentIds.has(id)) continue
      if (scopePaths.size > 0 && (!previous.workspacePath || !scopePaths.has(comparablePath(previous.workspacePath)))) continue
      if (excludedIds.has(id)) {
        // Previously synced by an older version while it was still an untitled
        // root log: purge it from the repository regardless of the
        // local-deletion policy. Subagent contexts are never in this set.
        const absolute = archiveAbsolute(config.localDir, previous.archivePath)
        if (absolute) await rm(absolute, { force: true })
        delete next.sessions[id]
        delete state.sessions[id]
        changed = true
        counts.removedUntitled++
        continue
      }
      const known = state.sessions[id]
      if (!known) {
        // The entry was written by another device (or by another tool). This
        // machine never held this session, so its absence here is NOT a local
        // deletion: keep the remote copy and never tombstone it.
        counts.otherDevices++
        next.sessions[id] = previous
        continue
      }
      if (known.deleted && config.deleteMode !== 'delete') {
        // Already recorded as locally deleted on this machine; keep the remote copy.
        counts.kept++
        next.sessions[id] = previous
        continue
      }
      if (config.deleteMode === 'delete') {
        const absolute = archiveAbsolute(config.localDir, previous.archivePath)
        if (absolute) await rm(absolute, { force: true })
        delete next.sessions[id]
        // 归档和索引条目会在本次备份成功后消失，没有待确认项需要保留。
        delete state.sessions[id]
        changed = true
        counts.removed++
      } else {
        counts.kept++
        next.sessions[id] = previous
        state.sessions[id] = { hash: previous.hash, remoteHash: previous.hash, archived: previous.archived, deleted: true, archivePath: previous.archivePath }
      }
    }
    for (const id of excludedIds) {
      if (!next.sessions[id]) delete state.sessions[id]
    }
    for (const session of scan.sessions) {
      const entry = next.sessions[session.id]
      if (!entry) continue
      // `hash` is this device's fingerprint of the local session; `remoteHash`
      // is the archive fingerprint last synced from the shared repository.
      // They differ after restoring into a different workspace path, because
      // the local header cwd and workspace path are machine-specific.
      // Only advance the local baseline when this exact local content is the
      // version present in the repository. If packaging or writing failed,
      // keep the previous baseline so a later restore still protects the
      // unsynced local changes as a conflict.
      if (entry.hash !== session.hash) continue
      state.sessions[session.id] = { hash: session.hash, remoteHash: entry.hash, archived: entry.archived, deleted: false, archivePath: entry.archivePath }
    }
    if (changed) {
      next.updatedAt = new Date().toISOString()
      await writeIndex(config.localDir, next, provider)
    }
    // Workspace manifests are also maintained when no session content changed:
    // repositories written by older versions may contain polluted or stale
    // models that must be repaired on the next backup without repacking logs.
    const manifestsChanged = await writeWorkspaceManifests(config.localDir, next, workspaceModels)
    if (manifestsChanged && !changed) {
      changed = true
      next.updatedAt = new Date().toISOString()
      await writeIndex(config.localDir, next, provider)
    }
    // View preferences (sort mode, pinned order, manual orders) are stored as
    // one portable snapshot beside the index. They are rewritten only when
    // their semantic content changes, so an unchanged layout is never re-uploaded.
    let preferencesChanged = false
    let preferencesResult = { enabled: Boolean(config.syncPreferences), synced: false, changed: false }
    let preferencesBaseline = null
    if (localPreferences) {
      // The local baseline hashes this device's raw view (it may mention the
      // untitled placeholder currently selected). The shared snapshot excludes
      // every titleless id: provisional placeholders and subagent contexts are
      // not sidebar rows, so they never belong in pin or manual orders.
      const localPreferencesHash = hashPreferences(localPreferences)
      const sharedPreferences = withoutPreferenceSessions(localPreferences, preferenceExcludedIds)
      const sharedHash = hashPreferences(sharedPreferences)
      let existingPreferences = null
      try { existingPreferences = await readPreferences(config.localDir, provider) } catch { existingPreferences = null }
      const existingHash = existingPreferences ? hashPreferences(existingPreferences) : null
      if (existingHash === sharedHash) {
        preferencesBaseline = { localHash: localPreferencesHash, remoteHash: existingHash }
        preferencesResult = { enabled: true, synced: true, changed: false, orderBy: sharedPreferences.orderBy, pinned: sharedPreferences.pinnedSessionIds.length }
      } else {
        await writePreferences(config.localDir, { ...sharedPreferences, updatedAt: new Date().toISOString() }, provider)
        preferencesChanged = true
        preferencesBaseline = { localHash: localPreferencesHash, remoteHash: sharedHash }
        preferencesResult = { enabled: true, synced: true, changed: true, orderBy: sharedPreferences.orderBy, pinned: sharedPreferences.pinnedSessionIds.length }
      }
    } else if (config.syncPreferences) {
      preferencesResult = { enabled: true, synced: false, changed: false, reason: 'no-local-snapshot' }
    }
    let committed = false
    let pushed = false
    if (provider === 'git') {
      try {
        if (changed || preferencesChanged) {
          await mkdir(join(config.localDir, GIT_INDEX_DIR), { recursive: true })
          await mkdir(join(config.localDir, 'workspaces'), { recursive: true })
          await runGit(['add', '--', '.dsh-sync', 'workspaces'], { cwd: config.localDir, config })
          const diff = await runGit(['diff', '--cached', '--quiet'], { cwd: config.localDir, config, allowFail: true })
          if (!diff.ok) {
            const message = 'sync: backup ' + new Date().toISOString() + ' (' + (counts.added + counts.modified + counts.archived) + ' sessions)'
            await runGit(['commit', '-m', message], { cwd: config.localDir, config })
            committed = true
          }
        }
        if (committed || state.pendingPush) {
          await runGit(['push', '-u', 'origin', config.branch], { cwd: config.localDir, config })
          pushed = true
        }
      } catch (error) {
        state.pendingPush = true
        state.lastBackup = new Date().toISOString()
        await writeJsonAtomic(stateFile(config.localDir, options.env), state)
        await appendLog('backup failed ' + JSON.stringify({ provider, committed, error: error.message || String(error) }), options.env)
        throw error
      }
    }
    state.pendingPush = false
    state.lastBackup = new Date().toISOString()
    if (preferencesBaseline) {
      state.preferences = {
        localHash: preferencesBaseline.localHash,
        remoteHash: preferencesBaseline.remoteHash,
        awaitingLocalHash: false,
        updatedAt: new Date().toISOString(),
      }
      await clearPendingPreferences(options.env)
    }
    await writeJsonAtomic(stateFile(config.localDir, options.env), state)
    const result = { ok: errors.length === 0, provider, startedAt, finishedAt: new Date().toISOString(), counts, errors, committed, pushed, repo, preferences: preferencesResult }
    await appendLog('backup ' + JSON.stringify({ provider, counts, committed, pushed, preferences: preferencesChanged, errors: errors.length }), options.env)
    return result
  } finally {
    await release()
  }
}

// ---------------------------------------------------------------------------
// Restore.
// ---------------------------------------------------------------------------

/**
 * Workspace metadata recorded by a v0.3.x sync backup. Each manifest under
 * `workspaces/<key>/workspace.json` carries the workspace title, directory and
 * accounted session ids. The shared preference snapshot orders its
 * `accounts.workspaces` keys like the source device's workspace list, so that
 * order wins; manifests missing from it follow the index's first appearance.
 * Repositories without manifests (very old backups) return an empty list.
 */
async function readBackupWorkspaces(localDir, provider, index) {
  let directories = []
  try {
    directories = await readdir(join(localDir, 'workspaces'), { withFileTypes: true })
  } catch {
    return []
  }
  // Per-session archives written by older versions still carry the correct
  // workspace id, title and own directories (in manifest.workspace), even
  // though their environment table also listed unrelated workspaces. Read one
  // archive per indexed workspace to recover authoritative identity metadata
  // and sanitize older workspace manifests before restoring them.
  const archivedModels = new Map()
  const attemptedScopes = new Set()
  const scopeOf = (title, path) => String(title || '').trim().toLowerCase() + '|' + comparablePath(path || '')
  for (const entry of Object.values((index && index.sessions) || {})) {
    if (!entry || typeof entry.archivePath !== 'string' || entry.archivePath.length === 0) continue
    const title = typeof entry.workspaceTitle === 'string' ? entry.workspaceTitle.trim() : ''
    if (!title || title === '未关联工作区') continue
    const scope = scopeOf(title, entry.workspacePath)
    if (attemptedScopes.has(scope)) continue
    attemptedScopes.add(scope)
    try {
      const absolute = archiveAbsolute(localDir, entry.archivePath)
      if (!absolute) continue
      const manifestEntry = readArchive(await readFile(absolute)).find(item => item.name === 'session/manifest.json')
      if (!manifestEntry) continue
      const archived = JSON.parse(manifestEntry.data.toString('utf8'))
      const raw = archived && archived.workspace && typeof archived.workspace === 'object' ? archived.workspace : null
      const clean = sanitizeArchivedWorkspaceModel(raw, { title })
      if (clean) archivedModels.set(scope, clean)
    } catch { /* an unreadable archive is reported when that session is restored */ }
  }
  const manifests = new Map()
  for (const entry of directories) {
    if (!entry.isDirectory()) continue
    try {
      const manifest = JSON.parse(await readFile(join(localDir, 'workspaces', entry.name, 'workspace.json'), 'utf8'))
      if (!manifest || manifest.schema !== 1 || typeof manifest.workspaceKey !== 'string'
        || typeof manifest.path !== 'string' || manifest.path.length === 0) continue
      const rawSource = manifest.workspace && typeof manifest.workspace === 'object' ? manifest.workspace : manifest
      const archivedFormat = manifest.formatVersion === 2 || Boolean(manifest.workspace && typeof manifest.workspace === 'object')
      const clean = archivedFormat
        ? (archivedModels.get(scopeOf(manifest.title, manifest.path))
          || sanitizeArchivedWorkspaceModel(rawSource, { workspaceId: manifest.workspaceId, title: manifest.title }))
        : null
      const source = clean || rawSource
      const directories = clean
        ? clean.directories
        : (Array.isArray(source.directories)
          ? source.directories.filter(dir => typeof dir === 'string' && dir.length > 0)
          : [])
      const environments = clean
        ? clean.environments
        : (Array.isArray(source.environments)
          ? source.environments
            .filter(env => env && typeof env === 'object' && typeof env.id === 'string' && Array.isArray(env.resources))
            .map(env => ({
              id: env.id,
              resources: env.resources
                .filter(resource => resource && typeof resource === 'object' && typeof resource.kind === 'string' && typeof resource.path === 'string' && resource.path.length > 0)
                .map(resource => ({ kind: resource.kind, path: resource.path })),
            }))
          : [])
      const workspaceId = (clean && clean.workspaceId)
        || (typeof manifest.workspaceId === 'string' && manifest.workspaceId.length > 0 ? manifest.workspaceId : undefined)
        || (typeof rawSource.workspaceId === 'string' && rawSource.workspaceId.length > 0 ? rawSource.workspaceId : undefined)
      const title = (clean && clean.title)
        || (typeof manifest.title === 'string' && manifest.title.trim().length > 0 ? manifest.title : undefined)
      const descriptor = {
        workspaceKey: manifest.workspaceKey,
        path: clean ? clean.path : manifest.path,
        title,
        sessionIds: Array.isArray(manifest.sessions) ? manifest.sessions.filter(id => typeof id === 'string' && id.length > 0) : [],
      }
      if (workspaceId) descriptor.workspaceId = workspaceId
      if (archivedFormat) {
        descriptor.archiveFormat = 2
        if (directories.length > 0) descriptor.directories = directories
        if (environments.length > 0) descriptor.environments = environments
        if (typeof source.defaultEnvironmentId === 'string' && source.defaultEnvironmentId.length > 0) descriptor.defaultEnvironmentId = source.defaultEnvironmentId
        const family = manifest.source && typeof manifest.source.family === 'string' ? manifest.source.family : null
        if (family) descriptor.sourceFamily = family
      }
      // Several workspaces may share workspaceKey (their main directory).
      // Keep every manifest under its durable identity instead of overwriting.
      manifests.set((workspaceId ? workspaceId + '|' : '') + manifest.workspaceKey, descriptor)
    } catch { /* an unreadable manifest is ignored; the session index remains authoritative */ }
  }
  if (manifests.size === 0) return []
  let preferences = null
  try { preferences = await readPreferences(localDir, provider) } catch { preferences = null }
  const accountWorkspaces = preferences && preferences.accounts && preferences.accounts.workspaces
  const preferredKeys = accountWorkspaces && typeof accountWorkspaces === 'object' ? Object.keys(accountWorkspaces) : []
  const ordered = []
  const seen = new Set()
  const identityOf = manifest => (manifest.workspaceId ? manifest.workspaceId + '|' : '') + manifest.workspaceKey
  const take = (manifest, displayOrder) => {
    if (!manifest) return
    const identity = identityOf(manifest)
    if (seen.has(identity)) return
    seen.add(identity)
    ordered.push(displayOrder && displayOrder.length > 0 ? { ...manifest, preferredOrder: displayOrder } : manifest)
  }
  const all = [...manifests.values()]
  for (const key of preferredKeys) {
    const account = accountWorkspaces && accountWorkspaces[key]
    const displayOrder = account && Array.isArray(account.sessionIds)
      ? account.sessionIds.filter(id => typeof id === 'string' && id.length > 0)
      : undefined
    // Path-based preference accounts cannot distinguish workspaces sharing a
    // main directory. Apply that order only to the manifest whose title
    // matches the account; other manifests still restore without an order.
    const matching = all.filter(manifest => manifest.workspaceKey === key)
    for (const manifest of matching) {
      const sameTitle = !account || typeof account.title !== 'string' || account.title.length === 0
        || !manifest.title || account.title === manifest.title
      take(manifest, sameTitle ? displayOrder : undefined)
    }
  }
  for (const entry of Object.values((index && index.sessions) || {})) {
    if (!entry || typeof entry.workspaceKey !== 'string') continue
    for (const manifest of all) if (manifest.workspaceKey === entry.workspaceKey) take(manifest)
  }
  for (const manifest of all) take(manifest)
  return ordered
}

// The index and each session's own zip manifest record which workspace the
// backup belonged to. Old backups may lack a workspaceId in the index but still
// carry the full workspace model inside the archive. Prefer that per-session
// record and fall back to the index fields.
function recordedWorkspaceHint(entry, buffer) {
  let workspaceId
  let workspaceTitle
  try {
    const archive = readArchive(buffer)
    const manifestEntry = archive.find(item => item.name === 'session/manifest.json')
    if (manifestEntry) {
      const manifest = JSON.parse(manifestEntry.data.toString('utf8'))
      const workspace = manifest && manifest.workspace && typeof manifest.workspace === 'object' ? manifest.workspace : null
      if (workspace) {
        if (typeof workspace.workspaceId === 'string' && workspace.workspaceId.length > 0) workspaceId = workspace.workspaceId
        if (typeof workspace.title === 'string' && workspace.title.trim().length > 0) workspaceTitle = workspace.title.trim()
      }
    }
  } catch { /* fall back to the index metadata */ }
  if (!workspaceId && entry && typeof entry.workspaceId === 'string' && entry.workspaceId.length > 0) workspaceId = entry.workspaceId
  if (!workspaceTitle && entry && typeof entry.workspaceTitle === 'string' && entry.workspaceTitle.trim().length > 0) workspaceTitle = entry.workspaceTitle.trim()
  if (workspaceTitle === '未关联工作区') workspaceTitle = undefined
  if (!workspaceId && !workspaceTitle) return undefined
  const hint = {}
  if (workspaceId) hint.workspaceId = workspaceId
  if (workspaceTitle) hint.workspaceTitle = workspaceTitle
  return hint
}

export async function runRestore(configInput, options = {}) {
  const config = normalizeConfig(configInput, { env: options.env || process.env })
  if (!config) throw syncError('config-invalid', 'The configuration is empty')
  if (typeof options.importSession !== 'function') throw syncError('restore-unavailable', 'Restore is only available while DSH is running')
  const release = await acquireLock(options.env)
  const startedAt = new Date().toISOString()
  try {
    const provider = config.provider
    let repo
    if (provider === 'onedrive') {
      repo = await ensureOneDriveRepo(config, { env: options.env, mustExist: true })
      if (!existsSync(indexFile(config.localDir, provider))) {
        throw syncError('index-missing', 'No backup index was found in the OneDrive folder yet: ' + config.localDir + '. Back up on the device that holds the sessions, wait for OneDrive to finish syncing, then restore again.')
      }
    } else {
      repo = await ensureRepo(config)
    }
    const index = await readIndex(config.localDir, provider)
    const restoreWorkspaces = await readBackupWorkspaces(config.localDir, provider, index)
    let workspacePreparation = null
    if (restoreWorkspaces.length > 0 && typeof options.prepareRestoreWorkspaces === 'function') {
      try {
        workspacePreparation = await options.prepareRestoreWorkspaces(restoreWorkspaces)
      } catch (error) {
        workspacePreparation = { applied: false, error: error && error.message ? error.message : String(error) }
      }
    }
    const state = await readState(config.localDir, options.env)
    const scan = await scanLocalSessions({
      sessionsRoot: options.sessionsRoot,
      dshHome: options.dshHome,
      env: options.env,
      runningIds: options.runningIds || [],
      scopePaths: [],
      includeAttachments: config.includeAttachments,
    })
    const local = new Map(scan.sessions.map(session => [session.id, session]))
    const running = new Set(options.runningIds || [])
    const scopePaths = new Set(config.scope === 'workspaces' ? config.workspacePaths.map(comparablePath) : [])
    const counts = { imported: 0, updated: 0, archived: 0, skipped: 0, conflicts: 0, failed: 0, skippedRunning: 0, untitledExcluded: 0, subagentRestored: 0 }
    const conflicts = []
    const failed = []
    // Ids that must not appear in the shared sidebar layout: every titleless
    // subagent context, plus every excluded untitled root log.
    const untitledIds = new Set()
    for (const [id, entry] of Object.entries(index.sessions)) {
      if (scopePaths.size > 0 && (!entry.workspacePath || !scopePaths.has(comparablePath(entry.workspacePath)))) continue
      if (running.has(id)) { counts.skippedRunning++; continue }
      // Sessions arrive from another machine whose workspace paths may not
      // exist here. Use the recorded workspace when this device has it;
      // otherwise restore into the configured fallback workspace.
      let target = entry.workspacePath || config.fallbackWorkspacePath
      const recordedExists = await directoryExists(entry.workspacePath)
      const targetIsRecorded = Boolean(entry.workspacePath && recordedExists)
      if (entry.workspacePath && !recordedExists && config.fallbackWorkspacePath) target = config.fallbackWorkspacePath
      if (!target) {
        counts.failed++
        failed.push({ id, code: 'workspace-missing', message: 'The remote session has no workspace and no fallback workspace is configured' })
        continue
      }
      if (!(await directoryExists(target))) {
        counts.failed++
        failed.push({
          id, code: 'workspace-missing',
          message: entry.workspacePath && !recordedExists && !config.fallbackWorkspacePath
            ? 'The session workspace does not exist on this device: ' + entry.workspacePath + '. Select a fallback workspace in the sync settings.'
            : 'The restore workspace does not exist on this device: ' + target,
        })
        continue
      }
      const absolute = archiveAbsolute(config.localDir, entry.archivePath)
      if (!absolute || !(await fileExists(absolute))) {
        counts.failed++
        failed.push({
          id, code: 'archive-missing',
          message: provider === 'onedrive'
            ? 'The archived session zip is not in the OneDrive folder yet; wait for OneDrive to finish syncing and try again'
            : 'The archived session zip is missing',
        })
        continue
      }
      // Backups before v0.2.6 recorded no title status; early versions also
      // marked subagent contexts as invalid because they have no title event.
      // Inspect the archive: a subagent context is a valid conversation and
      // must be restored with its lineage, while an untitled root log stays
      // excluded. New indexes declare subagent contexts explicitly.
      let subagentEntry = entry.subagent === true
      let titlelessEntry = entry.titled !== true
      if (entry.titled !== true && !subagentEntry) {
        const eligibility = await archiveEligibility(absolute)
        if (eligibility.known) {
          if (!eligibility.eligible) { counts.untitledExcluded++; untitledIds.add(id); continue }
          subagentEntry = eligibility.subagent === true
          titlelessEntry = !eligibility.titled
        } else if (entry.titled === false) {
          counts.untitledExcluded++
          untitledIds.add(id)
          continue
        } else {
          // Unknown status for an old entry without `titled`: keep the legacy
          // behaviour and let the normal import error handling report it.
          titlelessEntry = false
        }
      }
      if (subagentEntry || titlelessEntry) untitledIds.add(id)
      const current = local.get(id)
      try {
        if (current && current.hash === entry.hash) {
          if (current.archived !== entry.archived) {
            if (typeof options.archiveLocal !== 'function') throw syncError('restore-unavailable', 'Cannot update the archive flag without the host')
            await options.archiveLocal(id, entry.archived)
            counts.archived++
            // The archive flag is part of the fingerprint, so the local
            // baseline changes together with the flag.
            let localHash = entry.hash
            try {
              const raw = await readFile(current.logPath)
              localHash = fingerprint({ id, archived: entry.archived, workspacePath: current.workspacePath, attachmentIds: attachmentIds(raw) }, raw, config.includeAttachments)
            } catch { /* keep the archive fingerprint as a safe fallback */ }
            state.sessions[id] = { hash: localHash, remoteHash: entry.hash, archived: entry.archived, deleted: false, archivePath: entry.archivePath }
          } else {
            counts.skipped++
            state.sessions[id] = { hash: current.hash, remoteHash: entry.hash, archived: entry.archived, deleted: false, archivePath: entry.archivePath }
          }
          continue
        }
        if (current) {
          const known = state.sessions[id]
          // `known.hash` is this device's own baseline of the local session.
          // `known.remoteHash` (when present) is the archive fingerprint last
          // applied here. Archives restored into a different workspace path
          // legitimately hash differently on each device; a remote archive
          // whose fingerprint has not changed since we applied it must not be
          // treated as a change (or as a conflict) just because paths differ.
          const hasRemoteBaseline = Boolean(known && typeof known.remoteHash === 'string')
          const remoteChanged = hasRemoteBaseline ? known.remoteHash !== entry.hash : true
          if (hasRemoteBaseline && !remoteChanged) {
            if (known.hash === current.hash) {
              counts.skipped++
              continue
            }
            counts.conflicts++
            conflicts.push({ id, message: 'The local session changed since the last sync; keep the local copy' })
            continue
          }
          if (!known || known.hash !== current.hash) {
            counts.conflicts++
            conflicts.push({ id, message: 'The local session changed since the last sync; keep the local copy' })
            continue
          }
          if (typeof options.deleteLocal !== 'function') throw syncError('restore-unavailable', 'Cannot replace the local session without the host')
          await options.deleteLocal(id)
        } else {
          if (state.sessions[id] && state.sessions[id].deleted && !config.restoreDeleted) {
            counts.skipped++
            continue
          }
        }
        const buffer = await readFile(absolute)
        // The path stays the second argument for existing importers. The
        // optional third argument carries workspace identity so a host can
        // distinguish several workspaces sharing that same directory.
        const hint = targetIsRecorded ? recordedWorkspaceHint(entry, buffer) : undefined
        const result = await options.importSession(buffer, target, hint)
        const restored = result && Array.isArray(result.sessions) ? result.sessions : []
        if (restored.length !== 1 || restored[0].sessionId !== id) {
          throw syncError('restore-id-mismatch', 'The imported session id does not match the archive')
        }
        if (current) counts.updated++
        else counts.imported++
        if (subagentEntry || (restored[0] && restored[0].subagent === true)) counts.subagentRestored++
        // The host rewrote the header cwd to this device's workspace. Record
        // the fingerprint of what actually landed locally as the baseline for
        // future conflict detection, while `remoteHash` tracks the archive.
        let localHash = null
        try {
          localHash = await hashImportedCopy(id, restored[0], options, config.includeAttachments, entry.archived)
        } catch { localHash = null }
        state.sessions[id] = { hash: localHash || entry.hash, remoteHash: entry.hash, archived: entry.archived, deleted: false, archivePath: entry.archivePath }
      } catch (error) {
        counts.failed++
        failed.push({ id, code: error.code || 'restore-failed', message: error.message || String(error) })
      }
    }
    // The backup manifests sort accounted ids, which is the source registry's
    // durable order. Imports prepend new memberships, so align each workspace
    // whose membership exactly matches its manifest once everything landed.
    let workspaceFinalization = null
    if (restoreWorkspaces.length > 0 && typeof options.finalizeRestoreWorkspaces === 'function') {
      try {
        workspaceFinalization = await options.finalizeRestoreWorkspaces(restoreWorkspaces, workspacePreparation)
      } catch (error) {
        workspaceFinalization = { applied: false, error: error && error.message ? error.message : String(error) }
      }
    }
    // Decide what to do with the shared sort/pin snapshot. Local layout edits
    // are protected exactly like local session edits: an untouched device
    // adopts a newer remote snapshot, while edits on both sides keep local
    // and report a conflict instead of silently rearranging the sidebar.
    let preferencesResult = { enabled: false, action: 'disabled' }
    if (config.syncPreferences) {
      let remotePreferences = null
      let preferencesError = null
      try {
        remotePreferences = await readPreferences(config.localDir, provider)
        if (remotePreferences && untitledIds.size > 0) remotePreferences = withoutPreferenceSessions(remotePreferences, untitledIds)
      } catch (error) {
        preferencesError = error
      }
      if (preferencesError) {
        preferencesResult = { enabled: true, action: 'invalid', message: preferencesError.message || String(preferencesError) }
      } else if (!remotePreferences) {
        preferencesResult = { enabled: true, action: 'none' }
      } else {
        const remoteHash = hashPreferences(remotePreferences)
        const baseline = state.preferences
        const mirrored = await readPreferencesMirror(options.env)
        const localHash = mirrored ? hashPreferences(mirrored) : null
        let action
        let overrode = null
        if (!baseline || baseline.awaitingLocalHash) {
          action = 'apply'
        } else if (baseline.localHash && localHash === baseline.localHash) {
          action = remoteHash === baseline.remoteHash ? 'unchanged' : 'apply'
        } else if (localHash === null && !baseline.localHash) {
          action = 'apply'
        } else {
          const natural = remoteHash === baseline.remoteHash ? 'local-changed' : 'conflict'
          if (options.forcePreferences === true) {
            // An explicit manual restore means "make this device match the
            // repository". Layout changes that were never backed up are
            // intentionally replaced instead of blocking the restore.
            action = 'apply'
            overrode = natural
          } else {
            action = natural
          }
        }
        const base = { enabled: true, action, orderBy: remotePreferences.orderBy, pinned: remotePreferences.pinnedSessionIds.length, updatedAt: remotePreferences.updatedAt }
        if (action === 'apply') {
          state.preferences = { localHash: null, remoteHash, awaitingLocalHash: true, updatedAt: new Date().toISOString() }
          preferencesResult = { ...base, snapshot: remotePreferences, ...(overrode ? { forced: true, overrode } : {}) }
        } else if (action === 'unchanged') {
          // Even when the renderer layout is already in sync, hand the
          // snapshot back so the host can re-verify the live pinned state.
          // This heals devices whose earlier restore updated the layout but
          // could not apply the pinned membership.
          preferencesResult = { ...base, snapshot: remotePreferences }
        } else {
          preferencesResult = base
        }
      }
    }
    state.lastRestore = new Date().toISOString()
    await writeJsonAtomic(stateFile(config.localDir, options.env), state)
    const result = {
      ok: counts.failed === 0 && counts.conflicts === 0,
      provider,
      startedAt,
      finishedAt: new Date().toISOString(),
      counts,
      conflicts,
      failed,
      repo,
      workspaces: { preparation: workspacePreparation, finalization: workspaceFinalization },
      remoteSessions: Object.keys(index.sessions).length,
      preferences: preferencesResult,
    }
    await appendLog('restore ' + JSON.stringify({ provider, counts, conflicts: conflicts.length, failed: failed.length, preferences: preferencesResult.action }), options.env)
    return result
  } finally {
    await release()
  }
}

export async function syncStatus(configInput, options = {}) {
  const env = options.env || process.env
  const roots = oneDriveRoots(env)
  let config = null
  try { config = configInput ? normalizeConfig(configInput, { env }) : readConfig(options.configFile, env) } catch (error) { config = null }
  const result = {
    ok: true,
    config: publicConfig(config),
    configured: Boolean(config),
    locked: await isLocked(env),
    index: null,
    state: null,
    repo: null,
    preferences: null,
    oneDrive: {
      roots,
      suggestedDir: roots.length > 0 ? join(roots[0], ONEDRIVE_DEFAULT_REPO_NAME) : '',
      currentRoot: null,
    },
  }
  if (!config) return result
  const provider = config.provider
  const index = await readIndex(config.localDir, provider)
  const state = await readState(config.localDir, env)
  // 状态查询保持只读，但必须对旧状态文件显示真实计数；失效墓碑由下一次成功备份持久清理。
  pruneStaleDeletionTombstones(state, index)
  result.index = { updatedAt: index.updatedAt, sessions: Object.keys(index.sessions).length }
  result.state = {
    lastBackup: state.lastBackup,
    lastRestore: state.lastRestore,
    pendingPush: provider === 'git' ? state.pendingPush : false,
    deleted: pendingLocalDeletionCount(state, index),
    pendingDeletions: pendingLocalDeletions(state, index),
  }
  const mirroredPreferences = await readPreferencesMirror(env)
  result.preferences = {
    enabled: config.syncPreferences,
    mirrored: Boolean(mirroredPreferences),
    orderBy: mirroredPreferences ? mirroredPreferences.orderBy : null,
    pinned: mirroredPreferences ? mirroredPreferences.pinnedSessionIds.length : 0,
    baseline: state.preferences ? {
      synced: Boolean(state.preferences.localHash),
      awaitingLocalHash: state.preferences.awaitingLocalHash,
      updatedAt: state.preferences.updatedAt,
    } : null,
  }
  if (provider === 'onedrive') {
    const root = findOneDriveRoot(config.localDir, env)
    result.oneDrive.currentRoot = root
    result.repo = {
      provider: 'onedrive',
      localDir: config.localDir,
      root,
      exists: existsSync(config.localDir),
      initialized: existsSync(indexFile(config.localDir, provider)),
    }
  } else {
    result.repo = {
      provider: 'git',
      localDir: config.localDir,
      exists: existsSync(config.localDir),
      git: await isGitRepo(config.localDir),
      remoteUrl: config.remoteUrl,
      branch: config.branch,
    }
  }
  return result
}

export { readArchive }
