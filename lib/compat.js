/**
 * Cross-version compatibility between DSH 0.3.x (workspace unit v2) and
 * DSH 0.4.x (workspace unit v3 with saved environments).
 *
 * Archives (single/multi-session exports and sync backups) are always written
 * in the modern format: formatVersion 2 with modern workspace models
 * (environments/resources). Session logs keep their original events. On
 * import/restore the target DSH family decides how to convert the data:
 *   - DSH 0.4 accepts the old logs as-is, and re-points any
 *     `environment/change` events at the local target workspace environment;
 *   - DSH 0.3.x rejects `environment/change` without `ignorable: true`, so
 *     legacy targets mark those log-only events ignorable (DSH 0.3 keeps them
 *     without interpreting them); no seq/reference renumbering is needed.
 */
import { workspaceKey } from './preferences.js'

/** Version written into every archive produced by this plugin. */
export const ARCHIVE_FORMAT_VERSION = 2
export const ARCHIVE_FORMAT_NAME = 'dsh-session-manager-archive'
/** Event types introduced by DSH 0.4 that DSH 0.3 readers reject. */
export const MODERN_EVENT_TYPES = new Set(['environment/change'])

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Envelope fields added to export/sync manifests and indexes.
 * @param {'legacy'|'modern'} family - The DSH family the archive was produced on.
 */
export function archiveEnvelope(family) {
  return {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    format: { name: ARCHIVE_FORMAT_NAME, version: ARCHIVE_FORMAT_VERSION },
    target: 'dsh-0.4+',
    source: { family: family === 'modern' ? 'modern' : 'legacy' },
  }
}

/** Modern archive model synthesized from a DSH 0.3 v2 workspace record. */
export function legacyWorkspaceModel({ id, title, path, sessionIds } = {}) {
  if (typeof path !== 'string' || path.length === 0) return null
  const key = workspaceKey(path)
  const environmentId = `legacy-env-${key}`
  const model = {
    key,
    workspaceId: typeof id === 'string' ? id : null,
    title: typeof title === 'string' && title.length > 0 ? title : path,
    path,
    directories: [path],
    defaultEnvironmentId: environmentId,
    environments: [{ id: environmentId, resources: [{ kind: 'dir', path }] }],
  }
  if (Array.isArray(sessionIds)) model.sessionIds = [...sessionIds]
  return model
}

/** Modern archive model built from a DSH 0.4 workspace and its environment. */
export function modernWorkspaceModel({ id, title, environmentId, resources, sessionIds, key } = {}) {
  const cleaned = (Array.isArray(resources) ? resources : [])
    .filter(item => item && item.kind === 'dir' && typeof item.path === 'string' && item.path.length > 0)
    .map(item => ({ kind: 'dir', path: item.path }))
  if (cleaned.length === 0) return null
  const directories = cleaned.map(item => item.path)
  const main = directories[0]
  const envId = typeof environmentId === 'string' && environmentId.length > 0 ? environmentId : `legacy-env-${workspaceKey(main)}`
  const model = {
    key: typeof key === 'string' && key.length > 0 ? key : workspaceKey(main),
    workspaceId: typeof id === 'string' ? id : null,
    title: typeof title === 'string' && title.length > 0 ? title : main,
    path: main,
    directories,
    defaultEnvironmentId: envId,
    environments: [{ id: envId, resources: cleaned }],
  }
  if (Array.isArray(sessionIds)) model.sessionIds = [...sessionIds]
  return model
}

function serializeLog(header, events) {
  return JSON.stringify(header) + '\n' + events.map(event => JSON.stringify(event)).join('\n') + (events.length > 0 ? '\n' : '')
}

/**
 * Convert a decoded session log (header line + event lines) for a target DSH family.
 *
 * @param {string} text - Complete decoded JSONL text.
 * @param {object} options - `{ target: 'modern'|'legacy', environmentId?: string }`.
 * @returns {{text:string,changed:boolean,removed:number,retargeted:number,markedIgnorable:number,reactivated:number,environmentEvents:number}}
 */
export function convertLogText(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('compat: session log text is empty')
  const target = options.target === 'legacy' ? 'legacy' : 'modern'
  const environmentId = typeof options.environmentId === 'string' && options.environmentId.length > 0 ? options.environmentId : null
  // Nothing to convert unless a DSH 0.4 environment event is present; leave
  // the original text untouched when no such event exists.
  if (!text.includes('environment/change')) {
    return { text, changed: false, removed: 0, retargeted: 0, markedIgnorable: 0, reactivated: 0, environmentEvents: 0 }
  }
  const newline = text.indexOf('\n')
  const headerLine = (newline === -1 ? text : text.slice(0, newline)).replace(/\r$/, '')
  let header
  try { header = JSON.parse(headerLine) } catch { throw new Error('compat: session log header is not valid JSON') }
  const events = []
  if (newline !== -1) {
    for (const rawLine of text.slice(newline + 1).split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (line.length === 0) continue
      let event
      try { event = JSON.parse(line) } catch { throw new Error('compat: session log contains a non-JSON event line') }
      if (!isRecord(event)) throw new Error('compat: session log contains an invalid event')
      events.push(event)
    }
  }
  const modernIndexes = []
  for (let index = 0; index < events.length; index++) {
    if (MODERN_EVENT_TYPES.has(events[index].type)) modernIndexes.push(index)
  }
  if (target === 'modern') {
    let retargeted = 0
    let reactivated = 0
    for (const index of modernIndexes) {
      const event = events[index]
      if (environmentId !== null && (!isRecord(event.data) || event.data.id !== environmentId)) {
        event.data = { ...(isRecord(event.data) ? event.data : {}), id: environmentId }
        retargeted++
      }
      // Restore a standard, required environment event if a previous legacy
      // round-trip marked it ignorable for DSH 0.3 readers.
      if (Object.hasOwn(event, 'ignorable')) { delete event.ignorable; reactivated++ }
    }
    const changed = retargeted > 0 || reactivated > 0
    return {
      text: changed ? serializeLog(header, events) : text,
      changed,
      removed: 0,
      retargeted,
      markedIgnorable: 0,
      reactivated,
      environmentEvents: modernIndexes.length,
    }
  }
  // Legacy DSH 0.3.x rejects unknown required events. environment/change is
  // log-only and not ignorable in DSH 0.4; DSH 0.3 accepts unknown events that
  // carry `ignorable: true` and preserves them without interpreting them.
  // Marking instead of removing keeps every seq and reference untouched, so
  // the conversion is lossless and reversible when restored to DSH 0.4.
  if (modernIndexes.length === 0) {
    return { text, changed: false, removed: 0, retargeted: 0, markedIgnorable: 0, environmentEvents: 0 }
  }
  let markedIgnorable = 0
  for (const index of modernIndexes) {
    const event = events[index]
    if (event.ignorable !== true) { event.ignorable = true; markedIgnorable++ }
  }
  return {
    text: markedIgnorable > 0 ? serializeLog(header, events) : text,
    changed: markedIgnorable > 0,
    removed: 0,
    retargeted: 0,
    markedIgnorable,
    environmentEvents: modernIndexes.length,
  }
}

/** True when the log mentions DSH 0.4-only events (quick byte/text precheck). */
export function mentionsModernEvents(text) {
  if (typeof text !== 'string') return false
  for (const type of MODERN_EVENT_TYPES) if (text.includes(type)) return true
  return false
}
