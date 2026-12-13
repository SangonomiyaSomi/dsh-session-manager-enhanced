/**
 * Session synchronisation engine: a dedicated Git worktree where every
 * session is stored as a self-contained zip, grouped by workspace.
 *
 * The engine never imports the host module. Disk scans are used for backup
 * and status; restore receives an importer callback from the host so that
 * workspace-registry accounting stays consistent with a live DSH instance.
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import * as zlib from 'node:zlib'
import { readArchive, writeArchive } from './archive.js'
import { GENERATION_LOG_RE, encodeSegment, projectKey, readLogHeader, scanZstdFrames } from './log-format.js'

const execFileAsync = promisify(execFile)
const ATTACHMENT_ID_RE = /"attachmentId"\s*:\s*"(sha256:[0-9a-f]{64})"/g
const GIT_TIMEOUT_MS = 180000
const GIT_MAX_BUFFER = 64 * 1024 * 1024
const LOCK_STALE_MS = 10 * 60 * 1000
const CONFIG_SCHEMA = 1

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

export function normalizeConfig(input) {
  if (!input || typeof input !== 'object') return null
  const config = defaultConfig()
  config.localDir = requireAbsolute(input.localDir, 'localDir')
  config.remoteUrl = normalizeRemote(input.remoteUrl)
  config.branch = normalizeBranch(input.branch)
  if (!['credential', 'gh', 'token'].includes(input.authMode)) throw syncError('config-invalid', 'authMode is invalid')
  config.authMode = input.authMode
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
  return config
}

export function readConfig(file = configFile()) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return normalizeConfig(parsed)
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    if (error && error.code === 'config-invalid') throw error
    throw syncError('config-invalid', 'Cannot read sync config: ' + (error && error.message ? error.message : String(error)))
  }
}

export async function writeConfig(config, file = configFile()) {
  const normalized = normalizeConfig(config)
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
  }
}

export function indexFile(localDir) {
  return join(localDir, '.dsh-sync', 'index.json')
}

export function stateFile(localDir) {
  const key = createHash('sha256').update(resolve(localDir).toLowerCase()).digest('hex')
  return join(syncHome(), 'state', key + '.json')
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

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = file + '.' + process.pid + '.tmp'
  await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', 'utf8')
  await rename(temporary, file)
}

export async function readIndex(localDir) {
  const index = await readJson(indexFile(localDir), { schema: 1, updatedAt: null, sessions: {} })
  return {
    schema: index && index.schema === 1 ? 1 : 1,
    updatedAt: index && typeof index.updatedAt === 'string' ? index.updatedAt : null,
    sessions: index && index.sessions && typeof index.sessions === 'object' ? index.sessions : {},
  }
}

export async function readState(localDir) {
  const state = await readJson(stateFile(localDir), null)
  return {
    schema: 1,
    sessions: state && state.sessions && typeof state.sessions === 'object' ? state.sessions : {},
    lastBackup: state && typeof state.lastBackup === 'string' ? state.lastBackup : null,
    lastRestore: state && typeof state.lastRestore === 'string' ? state.lastRestore : null,
    pendingPush: Boolean(state && state.pendingPush),
  }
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

function workspaceKey(path) {
  if (!path) return 'no-workspace'
  return createHash('sha256').update(comparablePath(path)).digest('hex').slice(0, 16)
}

function readWorkspaceRegistry(home) {
  const file = join(home, 'storages', 'workspace.json')
  const fallback = { archived: new Set(), workspaces: [], bySession: new Map() }
  let parsed
  try { parsed = JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
  const global = parsed && parsed.global && typeof parsed.global === 'object' ? parsed.global : {}
  const archived = new Set(Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds : [])
  const tables = parsed && parsed.tables && typeof parsed.tables === 'object' ? parsed.tables : {}
  const bySession = new Map()
  const workspaces = []
  const table = tables.workspaces && typeof tables.workspaces === 'object' ? tables.workspaces : {}
  for (const [id, entity] of Object.entries(table)) {
    if (!entity || typeof entity !== 'object' || typeof entity.path !== 'string') continue
    const workspace = { id, path: resolve(entity.path), title: typeof entity.title === 'string' ? entity.title : entity.path }
    workspaces.push(workspace)
    if (Array.isArray(entity.sessionIds)) {
      for (const sessionId of entity.sessionIds) bySession.set(sessionId, workspace)
    }
  }
  return { archived, workspaces, bySession }
}

function matchWorkspace(registry, cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  const target = comparablePath(cwd)
  return registry.workspaces.find(item => comparablePath(item.path) === target)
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
        const header = readLogHeader(raw, log.name.endsWith('.zstd'))
        const id = typeof header.id === 'string' && header.id.length > 0 ? header.id : decodeSegment(entry.name)
        if (running.has(id)) continue
        const workspace = registry.bySession.get(id) || matchWorkspace(registry, header.cwd)
        const workspacePath = workspace ? workspace.path : null
        if (scope.size > 0 && (!workspacePath || !scope.has(comparablePath(workspacePath)))) continue
        const archived = registry.archived.has(id)
        const session = {
          id,
          title: typeof header.title === 'string' ? header.title : null,
          header,
          logPath,
          logName: log.name,
          version: header.version,
          workspacePath,
          workspaceTitle: workspace ? workspace.title : '未关联工作区',
          workspaceKey: workspaceKey(workspacePath),
          archived,
          attachmentIds: attachmentIds(raw),
          sizeBytes: raw.length,
          updatedAt: new Date().toISOString(),
        }
        session.hash = fingerprint(session, raw, includeAttachments)
        sessions.push(session)
      } catch (error) {
        errors.push({ path: logPath, message: error && error.message ? error.message : String(error) })
      }
    }
  }
  sessions.sort((a, b) => a.id.localeCompare(b.id))
  return { sessions, errors, workspaces: registry.workspaces, archived: registry.archived }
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
    sessionId: session.id,
    title: session.title,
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
  }
  entries.push({ name: 'session/manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') })
  return { data: writeArchive('zip', entries), manifest, included, missing }
}

export async function writeWorkspaceManifests(localDir, index) {
  const groups = new Map()
  for (const [id, entry] of Object.entries(index.sessions)) {
    const key = entry.workspaceKey || workspaceKey(entry.workspacePath)
    if (!groups.has(key)) groups.set(key, { key, title: entry.workspaceTitle || '未关联工作区', path: entry.workspacePath || null, sessions: [] })
    groups.get(key).sessions.push(id)
  }
  for (const group of groups.values()) {
    const file = join(localDir, 'workspaces', group.key, 'workspace.json')
    await writeJsonAtomic(file, {
      schema: 1,
      workspaceKey: group.key,
      title: group.title,
      path: group.path,
      sessions: group.sessions.sort(),
    })
  }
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

export async function testConnection(config) {
  const normalized = normalizeConfig(config)
  if (!normalized) throw syncError('config-invalid', 'The configuration is empty')
  const env = await gitEnvironment(normalized)
  const result = await runGit(['ls-remote', '--heads', normalized.remoteUrl, normalized.branch], { config: normalized, env, allowFail: true })
  if (!result.ok) throw syncError('connection-failed', 'Cannot reach the remote: ' + result.stderr.slice(0, 2000))
  const refs = result.stdout.split('\n').filter(Boolean)
  return { ok: true, remoteUrl: normalized.remoteUrl, branch: normalized.branch, refs: refs.length, found: refs.length > 0 }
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

async function writeIndex(localDir, index) {
  await writeJsonAtomic(indexFile(localDir), index)
}

function nextArchivePath(session) {
  return 'workspaces/' + session.workspaceKey + '/sessions/' + encodeSegment(session.id) + '.zip'
}

export async function runBackup(configInput, options = {}) {
  const config = normalizeConfig(configInput)
  if (!config) throw syncError('config-invalid', 'The configuration is empty')
  const release = await acquireLock(options.env)
  const startedAt = new Date().toISOString()
  try {
    const repo = await ensureRepo(config)
    const index = await readIndex(config.localDir)
    const state = await readState(config.localDir)
    const scan = await scanLocalSessions({
      sessionsRoot: options.sessionsRoot,
      dshHome: options.dshHome,
      env: options.env,
      runningIds: options.runningIds || [],
      scopePaths: config.scope === 'workspaces' ? config.workspacePaths : [],
      includeAttachments: config.includeAttachments,
    })
    const counts = { added: 0, modified: 0, archived: 0, removed: 0, kept: 0, unchanged: 0, skippedRunning: (options.runningIds || []).length }
    const next = { schema: 1, updatedAt: index.updatedAt, sessions: { ...index.sessions } }
    const currentIds = new Set(scan.sessions.map(session => session.id))
    let changed = !existsSync(indexFile(config.localDir))
    const errors = [...scan.errors]
    for (const session of scan.sessions) {
      const previous = index.sessions[session.id]
      const archivePath = nextArchivePath(session)
      const absolute = archiveAbsolute(config.localDir, archivePath)
      const archiveExists = await fileExists(absolute)
      const same = previous && previous.hash === session.hash && previous.archived === session.archived &&
        previous.workspacePath === session.workspacePath && previous.archivePath === archivePath && archiveExists
      if (same) {
        counts.unchanged++
        continue
      }
      try {
        const pkg = await buildSessionPackage(session, { dshHome: options.dshHome, env: options.env, includeAttachments: config.includeAttachments })
        await mkdir(dirname(absolute), { recursive: true })
        await writeFile(absolute, pkg.data)
        if (previous && previous.archivePath && previous.archivePath !== archivePath) {
          const old = archiveAbsolute(config.localDir, previous.archivePath)
          if (old) await rm(old, { force: true })
        }
        next.sessions[session.id] = {
          workspacePath: session.workspacePath,
          workspaceTitle: session.workspaceTitle,
          workspaceKey: session.workspaceKey,
          archivePath,
          hash: session.hash,
          archived: session.archived,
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
      if (config.deleteMode === 'delete') {
        const absolute = archiveAbsolute(config.localDir, previous.archivePath)
        if (absolute) await rm(absolute, { force: true })
        delete next.sessions[id]
        state.sessions[id] = { hash: previous.hash, archived: previous.archived, deleted: true, archivePath: previous.archivePath }
        changed = true
        counts.removed++
      } else {
        counts.kept++
        next.sessions[id] = previous
        state.sessions[id] = { hash: previous.hash, archived: previous.archived, deleted: true, archivePath: previous.archivePath }
      }
    }
    for (const session of scan.sessions) {
      const entry = next.sessions[session.id]
      if (!entry) continue
      state.sessions[session.id] = { hash: entry.hash, archived: entry.archived, deleted: false, archivePath: entry.archivePath }
    }
    if (changed) {
      next.updatedAt = new Date().toISOString()
      await writeIndex(config.localDir, next)
      await writeWorkspaceManifests(config.localDir, next)
    }
    let committed = false
    let pushed = false
    try {
      if (changed) {
        await mkdir(join(config.localDir, '.dsh-sync'), { recursive: true })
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
      await writeJsonAtomic(stateFile(config.localDir), state)
      await appendLog('backup failed ' + JSON.stringify({ committed, error: error.message || String(error) }), options.env)
      throw error
    }
    state.pendingPush = false
    state.lastBackup = new Date().toISOString()
    await writeJsonAtomic(stateFile(config.localDir), state)
    const result = { ok: errors.length === 0, startedAt, finishedAt: new Date().toISOString(), counts, errors, committed, pushed, repo }
    await appendLog('backup ' + JSON.stringify({ counts, committed, pushed, errors: errors.length }), options.env)
    return result
  } finally {
    await release()
  }
}

// ---------------------------------------------------------------------------
// Restore.
// ---------------------------------------------------------------------------

export async function runRestore(configInput, options = {}) {
  const config = normalizeConfig(configInput)
  if (!config) throw syncError('config-invalid', 'The configuration is empty')
  if (typeof options.importSession !== 'function') throw syncError('restore-unavailable', 'Restore is only available while DSH is running')
  const release = await acquireLock(options.env)
  const startedAt = new Date().toISOString()
  try {
    const repo = await ensureRepo(config)
    const index = await readIndex(config.localDir)
    const state = await readState(config.localDir)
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
    const counts = { imported: 0, updated: 0, archived: 0, skipped: 0, conflicts: 0, failed: 0, skippedRunning: 0 }
    const conflicts = []
    const failed = []
    for (const [id, entry] of Object.entries(index.sessions)) {
      if (scopePaths.size > 0 && (!entry.workspacePath || !scopePaths.has(comparablePath(entry.workspacePath)))) continue
      if (running.has(id)) { counts.skippedRunning++; continue }
      const target = entry.workspacePath || config.fallbackWorkspacePath
      if (!target) { counts.failed++; failed.push({ id, code: 'workspace-missing', message: 'The remote session has no workspace' }); continue }
      const absolute = archiveAbsolute(config.localDir, entry.archivePath)
      if (!absolute || !(await fileExists(absolute))) { counts.failed++; failed.push({ id, code: 'archive-missing', message: 'The archived session zip is missing' }); continue }
      const current = local.get(id)
      try {
        if (current && current.hash === entry.hash) {
          if (current.archived !== entry.archived) {
            if (typeof options.archiveLocal !== 'function') throw syncError('restore-unavailable', 'Cannot update the archive flag without the host')
            await options.archiveLocal(id, entry.archived)
            counts.archived++
          } else {
            counts.skipped++
          }
          state.sessions[id] = { hash: entry.hash, archived: entry.archived, deleted: false, archivePath: entry.archivePath }
          continue
        }
        if (current) {
          const known = state.sessions[id]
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
        const result = await options.importSession(buffer, target)
        const restored = result && Array.isArray(result.sessions) ? result.sessions : []
        if (restored.length !== 1 || restored[0].sessionId !== id) {
          throw syncError('restore-id-mismatch', 'The imported session id does not match the archive')
        }
        if (current) counts.updated++
        else counts.imported++
        state.sessions[id] = { hash: entry.hash, archived: entry.archived, deleted: false, archivePath: entry.archivePath }
      } catch (error) {
        counts.failed++
        failed.push({ id, code: error.code || 'restore-failed', message: error.message || String(error) })
      }
    }
    state.lastRestore = new Date().toISOString()
    await writeJsonAtomic(stateFile(config.localDir), state)
    const result = {
      ok: counts.failed === 0 && counts.conflicts === 0,
      startedAt,
      finishedAt: new Date().toISOString(),
      counts,
      conflicts,
      failed,
      repo,
      remoteSessions: Object.keys(index.sessions).length,
    }
    await appendLog('restore ' + JSON.stringify({ counts, conflicts: conflicts.length, failed: failed.length }), options.env)
    return result
  } finally {
    await release()
  }
}

export async function syncStatus(configInput, options = {}) {
  let config = null
  try { config = configInput ? normalizeConfig(configInput) : readConfig(options.configFile) } catch (error) { config = null }
  const result = {
    ok: true,
    config: publicConfig(config),
    configured: Boolean(config),
    locked: await isLocked(options.env),
    index: null,
    state: null,
    repo: null,
  }
  if (!config) return result
  const index = await readIndex(config.localDir)
  const state = await readState(config.localDir)
  result.index = { updatedAt: index.updatedAt, sessions: Object.keys(index.sessions).length }
  result.state = { lastBackup: state.lastBackup, lastRestore: state.lastRestore, pendingPush: state.pendingPush, deleted: Object.values(state.sessions).filter(item => item.deleted).length }
  result.repo = {
    localDir: config.localDir,
    exists: existsSync(config.localDir),
    git: await isGitRepo(config.localDir),
    remoteUrl: config.remoteUrl,
    branch: config.branch,
  }
  return result
}

export { readArchive }
