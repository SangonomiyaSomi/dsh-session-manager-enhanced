/**
 * Repair DSH 0.4 session logs that were moved between storage buckets without
 * rewriting their header `cwd`.
 *
 * DSH 0.4's JSONL persistence identifies a stored session by `header.id` and
 * `header.cwd`: the log must live at
 * `<sessions>/<projectKey(header.cwd)>/<encodeSegment(header.id)>/`. Moving a
 * session directory by hand into another workspace bucket leaves a log that
 * `sessionPersistence.list()` rejects as corrupt. That failure also blocks
 * unrelated operations (for example workspaceRegistry.deleteSession, which
 * enumerates every stored header first), and a header whose old `cwd` was
 * deleted cannot resume a conversation either.
 *
 * This repair is deliberately conservative and only runs for the DSH 0.4
 * workspace unit (v3). A misbucketed log is rewritten only when all of these
 * are true:
 *   - its header is readable and its id matches the storage directory;
 *   - its recorded `cwd` no longer exists as a directory;
 *   - its actual bucket maps back to exactly one existing directory currently
 *     registered to a workspace in workspace.json.
 * The header is then re-homed to that directory: `cwd` is rewritten, id and
 * every event frame are preserved, and the original bytes are saved beside the
 * log as `<log>.repair-backup-<UTC>.bak` before an atomic replacement.
 *
 * Healthy logs, missing-cwd logs whose identity already matches, logs whose
 * old cwd still exists, legacy DSH 0.3 data and ambiguous buckets are never
 * modified. Every skipped problem is reported as unresolved instead.
 */
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { GENERATION_LOG_RE, encodeSegment, logCompressionOf, projectKey, readLogHeader, rewriteHeader } from './log-format.js'
import { repairHomeDir } from './startup-repair.js'

const MODERN_WORKSPACE_UNIT_VERSION = 3
let attempted = false
let lastReport

function errorMessage(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isExistingDirectory(path) {
  if (typeof path !== 'string' || path.length === 0) return false
  try { return statSync(path).isDirectory() } catch { return false }
}

function canonicalPath(path) {
  try { return typeof realpathSync.native === 'function' ? realpathSync.native(path) : realpathSync(path) } catch { return null }
}

function globalReport(workspaceFile, sessionsDir) {
  return {
    status: 'clean',
    workspaceFile,
    sessionsDir,
    dryRun: false,
    changed: false,
    repaired: [],
    planned: [],
    unresolved: [],
    failed: [],
  }
}

function skipped(report, status, reason) {
  report.status = status
  report.reason = reason
  return report
}

/**
 * Read registered workspace directories from a DSH 0.4 workspace unit.
 * Returns `supported: false` for legacy v2 units (DSH 0.3) or an unexpected
 * shape, so old-version storage is never rewritten by this repair.
 */
function registeredDirectories(workspaceFile) {
  let document
  try {
    document = JSON.parse(readFileSync(workspaceFile, 'utf8'))
  } catch (error) {
    return { supported: false, reason: error && error.code === 'ENOENT' ? 'workspace-file-missing' : 'workspace-file-unreadable' }
  }
  if (!isPlainObject(document) || !isPlainObject(document.unit) || document.unit.name !== 'workspace') {
    return { supported: false, reason: 'foreign-workspace-unit' }
  }
  if (document.unit.version !== MODERN_WORKSPACE_UNIT_VERSION) {
    return { supported: false, reason: `workspace-unit-v${String(document.unit.version)}` }
  }
  if (!isPlainObject(document.tables) || !isPlainObject(document.tables.workspaces) || !isPlainObject(document.tables.environments)) {
    return { supported: false, reason: 'workspace-tables-missing' }
  }
  const directories = new Set()
  for (const record of Object.values(document.tables.workspaces)) {
    if (!isPlainObject(record) || typeof record.defaultEnvironmentId !== 'string') continue
    const environment = document.tables.environments[record.defaultEnvironmentId]
    if (!isPlainObject(environment) || !Array.isArray(environment.resources)) continue
    for (const resource of environment.resources) {
      if (isPlainObject(resource) && resource.kind === 'dir' && typeof resource.path === 'string' && resource.path.length > 0) {
        directories.add(resource.path)
      }
    }
  }
  return { supported: true, directories: [...directories] }
}

/** Existing workspace directories indexed by the exact bucket name they own. */
function bucketCandidates(directoryPaths) {
  const byBucket = new Map()
  for (const path of directoryPaths) {
    if (!isExistingDirectory(path)) continue
    let bucket
    try { bucket = projectKey(path) } catch { continue }
    let list = byBucket.get(bucket)
    if (list === undefined) {
      list = []
      byBucket.set(bucket, list)
    }
    const canonical = canonicalPath(path)
    if (!list.some(item => item.path === path || (canonical !== null && item.canonical === canonical))) {
      list.push({ path, canonical })
    }
  }
  return byBucket
}

function writeDurably(path, data, flag) {
  const fd = openSync(path, flag, 0o600)
  try {
    writeFileSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function writeBackup(logPath, originalBytes, when) {
  const stamp = when.toISOString().replace(/[-:.]/g, '')
  let backup = `${logPath}.repair-backup-${stamp}.bak`
  for (let attempt = 1; existsSync(backup); attempt++) backup = `${logPath}.repair-backup-${stamp}-${attempt}.bak`
  try {
    writeDurably(backup, originalBytes, 'wx')
  } catch (error) {
    try { rmSync(backup, { force: true }) } catch { /* best-effort cleanup */ }
    throw error
  }
  return backup
}

function replaceFileDurably(logPath, bytes) {
  const temporary = join(dirname(logPath), `.${basename(logPath)}.storage-repair-${process.pid}-${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeDurably(temporary, bytes, 'wx')
    renameSync(temporary, logPath)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* best-effort cleanup */ }
    throw error
  }
}

/**
 * Inspect and, when provably safe, re-home misplaced DSH 0.4 session logs.
 *
 * @param {object} [options]
 * @param {string} [options.home] - DSH home; defaults to DSH_HOME or ~/.dsh.
 * @param {string} [options.workspaceFile] - Override `<home>/storages/workspace.json`.
 * @param {string} [options.sessionsDir] - Override `<home>/sessions`.
 * @param {() => Date} [options.now] - Clock for backup names.
 * @param {boolean} [options.dryRun] - Report what would change without writing.
 * @param {Iterable<string>} [options.skipSessionIds] - Session ids to leave alone (for example live ones).
 */
export function repairSessionStorage(options = {}) {
  const home = options.home !== undefined ? options.home : repairHomeDir()
  const workspaceFile = options.workspaceFile !== undefined ? options.workspaceFile : join(home, 'storages', 'workspace.json')
  const sessionsDir = options.sessionsDir !== undefined ? options.sessionsDir : join(home, 'sessions')
  const dryRun = options.dryRun === true
  const skipIds = new Set(options.skipSessionIds || [])
  const report = globalReport(workspaceFile, sessionsDir)
  report.dryRun = dryRun

  const registered = registeredDirectories(workspaceFile)
  if (!registered.supported) return skipped(report, 'unsupported', registered.reason)
  if (!isExistingDirectory(sessionsDir)) return skipped(report, 'absent', 'sessions-directory-missing')

  let projects
  try {
    projects = readdirSync(sessionsDir, { withFileTypes: true })
  } catch (error) {
    return skipped(report, 'failed', `sessions-directory-unreadable: ${errorMessage(error)}`)
  }
  const candidates = bucketCandidates(registered.directories)
  const when = options.now !== undefined ? options.now() : new Date()
  const unresolved = (item) => report.unresolved.push(item)

  for (const project of projects) {
    if (!project.isDirectory()) continue
    const bucket = project.name
    const bucketDir = join(sessionsDir, bucket)
    let sessions
    try { sessions = readdirSync(bucketDir, { withFileTypes: true }) } catch { continue }
    for (const sessionDir of sessions) {
      if (!sessionDir.isDirectory()) continue
      const dir = join(bucketDir, sessionDir.name)
      let files
      try { files = readdirSync(dir, { withFileTypes: true }) } catch { continue }
      for (const file of files) {
        if (!file.isFile() || !GENERATION_LOG_RE.test(file.name)) continue
        const logPath = join(dir, file.name)
        let raw
        let header
        try {
          raw = readFileSync(logPath)
          header = readLogHeader(raw, logCompressionOf(file.name) === 'zstd')
        } catch (error) {
          unresolved({ sessionId: undefined, logPath, reason: 'log-unreadable', error: errorMessage(error) })
          continue
        }
        if (!isPlainObject(header) || typeof header.id !== 'string' || header.id.length === 0) continue
        let expectedBucket
        let expectedLeaf
        try {
          expectedBucket = projectKey(typeof header.cwd === 'string' && header.cwd.length > 0 ? header.cwd : '')
          expectedLeaf = encodeSegment(header.id)
        } catch {
          // Missing cwd or an unencodable id: DSH itself cannot derive a
          // storage identity. Leave the log untouched.
          continue
        }
        const identityMatches = expectedBucket === bucket && expectedLeaf === sessionDir.name
        if (identityMatches) continue
        const base = { sessionId: header.id, logPath, fromCwd: typeof header.cwd === 'string' ? header.cwd : null, actualBucket: bucket }
        if (skipIds.has(header.id)) {
          unresolved({ ...base, reason: 'session-active' })
          continue
        }
        if (sessionDir.name !== expectedLeaf) {
          unresolved({ ...base, reason: 'session-directory-does-not-match-header-id' })
          continue
        }
        if (typeof header.cwd !== 'string' || header.cwd.length === 0) {
          unresolved({ ...base, reason: 'header-cwd-missing' })
          continue
        }
        if (isExistingDirectory(header.cwd)) {
          // The original directory is still available. Silently changing the
          // meaning of a live conversation is riskier than leaving it for a
          // deliberate move; no automatic rewrite is attempted.
          unresolved({ ...base, reason: 'recorded-cwd-still-exists' })
          continue
        }
        const optionsForBucket = candidates.get(bucket) || []
        if (optionsForBucket.length !== 1) {
          unresolved({ ...base, reason: optionsForBucket.length === 0 ? 'no-existing-registered-directory-for-bucket' : 'bucket-matches-multiple-registered-directories' })
          continue
        }
        const targetCwd = optionsForBucket[0].path
        let rewritten
        try {
          rewritten = rewriteHeader(raw, { cwd: targetCwd }, logCompressionOf(file.name) === 'zstd')
          const check = readLogHeader(rewritten, logCompressionOf(file.name) === 'zstd')
          if (check.id !== header.id || check.cwd !== targetCwd || projectKey(check.cwd) !== bucket) {
            throw new Error('repaired header failed read-back identity check')
          }
        } catch (error) {
          report.failed.push({ ...base, toCwd: targetCwd, reason: 'rewrite-failed', error: errorMessage(error) })
          continue
        }
        const plan = { ...base, toCwd: targetCwd, newBytes: rewritten.length }
        if (dryRun) {
          report.planned.push(plan)
          continue
        }
        let backupFile
        try {
          backupFile = writeBackup(logPath, raw, when)
          replaceFileDurably(logPath, rewritten)
        } catch (error) {
          report.failed.push({ ...base, toCwd: targetCwd, backupFile, reason: 'write-failed', error: errorMessage(error) })
          continue
        }
        report.repaired.push({ sessionId: header.id, logPath, fromCwd: header.cwd, toCwd: targetCwd, backupFile, bytesBefore: raw.length, bytesAfter: rewritten.length })
        report.changed = true
      }
    }
  }

  if (report.failed.length > 0) {
    report.status = report.changed || report.planned.length > 0 ? 'partial' : 'failed'
  } else if (dryRun && report.planned.length > 0) {
    report.status = report.unresolved.length > 0 ? 'planned-with-unresolved' : 'planned'
  } else if (report.repaired.length > 0) {
    report.status = report.unresolved.length > 0 ? 'partial' : 'repaired'
  } else if (report.unresolved.length > 0) {
    report.status = 'unresolved'
  }
  return report
}

/** Run the storage repair once during plugin import; failures never escape into the plugin loader. */
export function runStartupSessionStorageRepair(options = {}) {
  if (attempted) return lastReport
  attempted = true
  try {
    lastReport = repairSessionStorage(options)
  } catch (error) {
    const report = globalReport('', '')
    report.status = 'failed'
    report.reason = 'unexpected-error'
    report.error = errorMessage(error)
    lastReport = report
  }
  return lastReport
}

/** Result of {@link runStartupSessionStorageRepair}, or undefined when it never ran. */
export function getStartupSessionStorageRepairReport() {
  return lastReport
}
