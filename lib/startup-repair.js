/**
 * Startup repair for workspace accounting written by older versions.
 *
 * Before v0.3.2 the move path relied on `entity.sessionIds`, a getter that
 * hides entries whose session now lives in another workspace. The old
 * workspace therefore kept the moved id in its persisted record while the
 * destination also accounted for it. DSH refuses such a registry at startup
 * (`session '<id>' is accounted by both workspace ...`), which leaves every
 * workspace unavailable even though all session logs are intact.
 *
 * The registry validates its persisted domain before any public service
 * exists, so this repair works on the JSON unit file itself and runs while the
 * plugin entry is imported. It only removes duplicate accounting entries whose
 * real owner can be proved from the persisted session header: the session must
 * exist in exactly one readable log, and its `cwd` must resolve to exactly
 * one registered workspace which is one of the duplicate holders. Anything
 * else is reported as unresolved and the file is left byte-for-byte untouched.
 *
 * DSH 0.4 stores the same accounting as workspace unit version 3: a record no
 * longer has `path`; its directories are the `resources` of the environment
 * named by `defaultEnvironmentId`. Both versions are repaired here. A session
 * cwd matches a workspace when it matches any directory that workspace owns;
 * it is still kept only when exactly one workspace matches and that workspace
 * is one of the duplicate holders.
 *
 * Before the first rewrite the original bytes are saved next to the unit as
 * `workspace.json.repair-backup-<UTC timestamp>.bak`; the replacement itself
 * uses the same temp-file + rename protocol as the JSON storage backend.
 */
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { GENERATION_LOG_RE, encodeSegment, logCompressionOf, readLogHeader } from './log-format.js'

const UNIT_NAME = 'workspace'
const LEGACY_UNIT_VERSION = 2
const ENVIRONMENT_UNIT_VERSION = 3
const WORKSPACES_TABLE = 'workspaces'
const ENVIRONMENTS_TABLE = 'environments'

let attempted = false
let lastReport

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}

function emptyReport(workspaceFile, sessionsDir) {
  return {
    status: 'clean',
    workspaceFile,
    sessionsDir,
    changed: false,
    repaired: [],
    unresolved: [],
    backupFile: null,
  }
}

function markUnsupported(report, reason, error) {
  report.status = 'unsupported'
  report.reason = reason
  if (error !== undefined) report.error = errorMessage(error)
  return report
}

function markFailed(report, reason, error) {
  report.status = 'failed'
  report.reason = reason
  report.error = errorMessage(error)
  return report
}

/** Expand the same `~` spellings as the harness home-path helper. */
function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Resolve `$DSH_HOME` the way DSH does: a non-blank environment value wins,
 * otherwise `~/.dsh`. Whitespace-only values are ignored, never resolved
 * against the current directory.
 */
export function repairHomeDir(env = process.env) {
  const raw = env && env.DSH_HOME
  const selected = typeof raw === 'string' && raw.trim().length > 0 ? expandHome(raw) : join(homedir(), '.dsh')
  return resolve(selected)
}

/**
 * A comparison key for workspace paths and session `cwd`s. Existing paths are
 * canonicalized (symlinks, junctions, 8.3 names); Windows comparisons ignore
 * case because the same directory is reached through different spellings.
 */
function comparablePath(value) {
  let normalized
  try {
    normalized = typeof realpathSync.native === 'function' ? realpathSync.native(value) : realpathSync(value)
  } catch {
    normalized = resolve(value)
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Find the durable location of one session by reading its log header.
 * @param {string} sessionsRoot - The session persistence root.
 * @param {string} sessionId - The accounted session id.
 * @returns {{ok:true,cwd:string,comparable:string}|{ok:false,reason:string}}
 */
function locateSessionCwd(sessionsRoot, sessionId) {
  let projects
  try {
    projects = readdirSync(sessionsRoot, { withFileTypes: true })
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { ok: false, reason: 'session-log-missing' }
    return { ok: false, reason: 'sessions-directory-unreadable' }
  }
  let encoded
  try {
    encoded = encodeSegment(sessionId)
  } catch {
    return { ok: false, reason: 'session-id-unencodable' }
  }
  let logCount = 0
  let unreliable = false
  const locations = new Map()
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const dir = join(sessionsRoot, project.name, encoded)
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      // Absence under this project proves nothing; any other read fault means
      // another copy could exist, so the owner cannot be established safely.
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) continue
      unreliable = true
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !GENERATION_LOG_RE.test(entry.name)) continue
      logCount++
      try {
        const header = readLogHeader(readFileSync(join(dir, entry.name)), logCompressionOf(entry.name) === 'zstd')
        if (!header || header.id !== sessionId || typeof header.cwd !== 'string' || header.cwd.length === 0) {
          unreliable = true
          continue
        }
        const comparable = comparablePath(header.cwd)
        if (!locations.has(comparable)) locations.set(comparable, header.cwd)
      } catch {
        unreliable = true
      }
    }
  }
  if (unreliable) return { ok: false, reason: 'session-location-unreliable' }
  if (locations.size > 1) return { ok: false, reason: 'session-location-ambiguous' }
  if (locations.size === 0) return { ok: false, reason: logCount === 0 ? 'session-log-missing' : 'session-cwd-missing' }
  const [comparable, cwd] = [...locations][0]
  return { ok: true, cwd, comparable }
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

function writeBackup(workspaceFile, originalBytes, when) {
  const stamp = when.toISOString().replace(/[-:.]/g, '')
  const stem = `${basename(workspaceFile)}.repair-backup-${stamp}`
  let backup = join(dirname(workspaceFile), `${stem}.bak`)
  for (let attempt = 1; existsSync(backup); attempt++) {
    backup = join(dirname(workspaceFile), `${stem}-${attempt}.bak`)
  }
  try {
    writeDurably(backup, originalBytes, 'wx')
  } catch (error) {
    try { rmSync(backup, { force: true }) } catch { /* best effort cleanup */ }
    throw error
  }
  return backup
}

function replaceFileDurably(workspaceFile, text) {
  const temporary = join(dirname(workspaceFile), `.workspace-repair-${process.pid}-${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeDurably(temporary, text, 'wx')
    renameSync(temporary, workspaceFile)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* best effort cleanup */ }
    throw error
  }
}

/**
 * Inspect and, when provably safe, repair duplicate session accounting in the
 * workspace domain file. The function is synchronous so it can finish while
 * the plugin module is still loading, before DSH opens the workspace domain.
 *
 * @param {object} [options]
 * @param {string} [options.home] - DSH home; defaults to `repairHomeDir()`.
 * @param {string} [options.workspaceFile] - Override `<home>/storages/workspace.json`.
 * @param {string} [options.sessionsDir] - Override `<home>/sessions`.
 * @param {() => Date} [options.now] - Clock used only for the backup file name.
 * @returns {object} report; `changed` is true only after the rewrite succeeded.
 */
export function repairWorkspaceAccounting(options = {}) {
  const home = options.home !== undefined ? options.home : repairHomeDir()
  const workspaceFile = options.workspaceFile !== undefined ? options.workspaceFile : join(home, 'storages', 'workspace.json')
  const sessionsDir = options.sessionsDir !== undefined ? options.sessionsDir : join(home, 'sessions')
  const report = emptyReport(workspaceFile, sessionsDir)

  let originalBytes
  try {
    originalBytes = readFileSync(workspaceFile)
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      report.status = 'absent'
      return report
    }
    return markFailed(report, 'read-failed', error)
  }

  let document
  try {
    document = JSON.parse(originalBytes.toString('utf8'))
  } catch (error) {
    return markUnsupported(report, 'invalid-json', error)
  }
  if (!isPlainObject(document) || !isPlainObject(document.unit) || document.unit.name !== UNIT_NAME || typeof document.unit.version !== 'number') {
    return markUnsupported(report, 'foreign-unit')
  }
  const unitVersion = document.unit.version
  if (unitVersion !== LEGACY_UNIT_VERSION && unitVersion !== ENVIRONMENT_UNIT_VERSION) {
    return markUnsupported(report, `unsupported-unit-version-${document.unit.version}`)
  }
  if (!isPlainObject(document.tables) || !isPlainObject(document.tables[WORKSPACES_TABLE])) {
    return markUnsupported(report, 'workspaces-table-missing')
  }
  const workspaces = document.tables[WORKSPACES_TABLE]
  // workspaceId -> every local directory the workspace owns.
  const workspaceDirectories = new Map()
  const environments = unitVersion === ENVIRONMENT_UNIT_VERSION ? document.tables[ENVIRONMENTS_TABLE] : undefined
  if (unitVersion === ENVIRONMENT_UNIT_VERSION && !isPlainObject(environments)) {
    return markUnsupported(report, 'environments-table-missing')
  }
  for (const [workspaceId, record] of Object.entries(workspaces)) {
    if (!isPlainObject(record) || !Array.isArray(record.sessionIds) || record.sessionIds.some(id => typeof id !== 'string')) {
      return markUnsupported(report, `unexpected-workspace-record:${workspaceId}`)
    }
    if (unitVersion === LEGACY_UNIT_VERSION) {
      if (typeof record.path !== 'string' || record.path.length === 0) {
        return markUnsupported(report, `unexpected-workspace-record:${workspaceId}`)
      }
      workspaceDirectories.set(workspaceId, [record.path])
      continue
    }
    if (typeof record.defaultEnvironmentId !== 'string' || record.defaultEnvironmentId.length === 0) {
      return markUnsupported(report, `unexpected-workspace-record:${workspaceId}`)
    }
    const environment = environments[record.defaultEnvironmentId]
    if (!isPlainObject(environment) || !Array.isArray(environment.resources) || environment.resources.length === 0) {
      return markUnsupported(report, `unexpected-environment-record:${workspaceId}`)
    }
    const directories = []
    for (const resource of environment.resources) {
      if (!isPlainObject(resource) || resource.kind !== 'dir' || typeof resource.path !== 'string' || resource.path.length === 0) {
        return markUnsupported(report, `unexpected-environment-resource:${workspaceId}`)
      }
      directories.push(resource.path)
    }
    workspaceDirectories.set(workspaceId, directories)
  }

  // Count every occurrence, including repeats inside a single workspace: DSH
  // reports those as "accounted by both workspace X and workspace X" too.
  const occurrences = new Map()
  for (const [workspaceId, record] of Object.entries(workspaces)) {
    record.sessionIds.forEach((sessionId, index) => {
      let list = occurrences.get(sessionId)
      if (list === undefined) {
        list = []
        occurrences.set(sessionId, list)
      }
      list.push({ workspaceId, index })
    })
  }
  const conflicts = [...occurrences].filter(([, list]) => list.length > 1)
  if (conflicts.length === 0) return report

  const workspaceComparable = new Map()
  for (const [workspaceId, directories] of workspaceDirectories) {
    workspaceComparable.set(workspaceId, directories.map(directory => comparablePath(directory)))
  }

  const planned = []
  for (const [sessionId, held] of conflicts) {
    const holderIds = []
    for (const entry of held) {
      if (!holderIds.includes(entry.workspaceId)) holderIds.push(entry.workspaceId)
    }
    const unresolved = (reason) => report.unresolved.push({ sessionId, holders: holderIds, reason })

    const location = locateSessionCwd(sessionsDir, sessionId)
    if (!location.ok) {
      unresolved(location.reason)
      continue
    }
    const matches = Object.keys(workspaces).filter(workspaceId =>
      (workspaceComparable.get(workspaceId) || []).includes(location.comparable))
    if (matches.length === 0) {
      unresolved('session-cwd-not-a-registered-workspace')
      continue
    }
    if (matches.length > 1) {
      unresolved('session-cwd-matches-multiple-workspaces')
      continue
    }
    const keeper = matches[0]
    if (!holderIds.includes(keeper)) {
      // The real workspace does not account for the session at all; removing
      // both sides would hide the session, so this needs a human decision.
      unresolved('session-workspace-not-among-holders')
      continue
    }

    const removedFrom = []
    let removedDuplicatesFromKept = 0
    for (const workspaceId of holderIds) {
      const record = workspaces[workspaceId]
      if (workspaceId !== keeper) {
        const before = record.sessionIds.length
        record.sessionIds = record.sessionIds.filter(id => id !== sessionId)
        removedFrom.push({ workspaceId, removed: before - record.sessionIds.length })
        continue
      }
      let kept = false
      const next = []
      for (const id of record.sessionIds) {
        if (id !== sessionId) {
          next.push(id)
          continue
        }
        if (!kept) {
          kept = true
          next.push(id)
        } else {
          removedDuplicatesFromKept++
        }
      }
      record.sessionIds = next
    }
    planned.push({
      sessionId,
      keptWorkspaceId: keeper,
      actualCwd: location.cwd,
      removedFrom,
      removedDuplicatesFromKept,
    })
  }

  if (planned.length === 0) {
    report.status = 'unresolved'
    return report
  }

  try {
    report.backupFile = writeBackup(workspaceFile, originalBytes, options.now !== undefined ? options.now() : new Date())
  } catch (error) {
    return markFailed(report, 'backup-failed', error)
  }
  try {
    replaceFileDurably(workspaceFile, `${JSON.stringify(document, null, 2)}\n`)
  } catch (error) {
    return markFailed(report, 'write-failed', error)
  }

  report.repaired = planned
  report.changed = true
  report.status = report.unresolved.length > 0 ? 'partial' : 'repaired'
  return report
}

/**
 * Run the startup repair at most once per process. The report is kept so the
 * plugin's `apply` can log the outcome once a logger is available.
 */
export function runStartupWorkspaceRepair(options = {}) {
  if (attempted) return lastReport
  attempted = true
  try {
    lastReport = repairWorkspaceAccounting(options)
  } catch (error) {
    lastReport = markFailed(emptyReport('', ''), 'unexpected-error', error)
  }
  return lastReport
}

/** The report from {@link runStartupWorkspaceRepair}, or undefined if it never ran. */
export function getStartupRepairReport() {
  return lastReport
}
