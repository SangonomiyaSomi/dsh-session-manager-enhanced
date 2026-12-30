/**
 * Session merge engine (format v4).
 *
 * Builds a brand-new session log out of several existing session logs:
 *   - every participant drops its trailing run of unfinished / failed turns
 *     (including the user messages inside them);
 *   - the "merge into" target keeps its healthy prefix from the beginning;
 *     every other session contributes its healthy body starting at the first
 *     real user message (its initial system prompt, permission bootstrap and
 *     first request records are dropped);
 *   - all segments are laid out in the caller's order, event sequence numbers,
 *     internal references and turn numbers are rewritten;
 *   - the merged session finally runs under the selected Agent preset. Control
 *     records of a segment produced under another preset are dropped so they
 *     cannot pose as the current preset's prompt / tool registry.
 *   - DSH Agent Teams shared task boards (team/task): the newest kept
 *     self-owned board in merge order is re-homed to the new session id so
 *     DSH's agentTeam projection can show it; other team boards stay
 *     attributed to their original team/session ids as historical records.
 *
 * The functions here are pure: reading logs and writing the new artifact is
 * the host's job (see host.js).
 */

export const MERGE_FORMAT_VERSION = 4

/** Control events that describe the prompt / tool environment of a preset. */
export const MERGE_CONTROL_TYPES = new Set([
  'system/message',
  'developer/message',
  'request/header',
  'request/context',
  'llm/retry',
  'llm/retry-started',
])

/**
 * Only records that cannot be replayed in a different session are dropped.
 *
 * `session/end-seed` is a seed/fork boundary tied to the original session's
 * inherited prefix. `environment/change` names the original workspace's
 * environment; a merged session belongs to a (possibly different) workspace
 * and gets its own environment record from DSH on the next turn.
 *
 * Presentation, audit, integration and plugin records (titles, goals, todos,
 * shared Agent Teams task boards, deliverables, commands, approvals, subagent
 * catalogs, timeline trees, forge bindings, ...) are durable information and
 * must be carried over.
 */
export const MERGE_DROP_TYPES = new Set([
  'session/end-seed',
  // DSH 0.4 records the saved environment at the start of a turn. A merged
  // session belongs to the target workspace, so every participant's record is
  // dropped; DSH 0.4 writes the target workspace's own environment at the
  // start of the next turn (DSH 0.3.x never sees this type).
  'environment/change',
])

/** Records that describe a session rather than extend its active time. */
export const MERGE_NONCONTENT_TYPES = new Set([
  'session/title',
  'session/title-llm-request',
  'web/deepseek-search-llm-request',
  'session/end-seed',
  'session-log-deepseek/delivery-accepted',
  'agent-preset/selected',
  'agent/inbox/spliced',
  'goal/change',
  'todo/write',
  'team/task',
  'team/mode',
  'subagent/catalog',
  'deliverables/presented',
  'command/run',
  'command/done',
  'approval/asked',
  'approval/decided',
  'environment/change',
])

const MERGE_DROP_PREFIXES = ['session-log-deepseek/']
const MERGE_META_PREFIXES = ['plugin:', 'session-log-deepseek/']

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function droppedType(type) {
  if (MERGE_DROP_TYPES.has(type)) return true
  return MERGE_DROP_PREFIXES.some(prefix => type.startsWith(prefix))
}

function noncontentType(type) {
  return droppedType(type) || MERGE_NONCONTENT_TYPES.has(type) || MERGE_META_PREFIXES.some(prefix => type.startsWith(prefix))
}

/** Validate one decoded session log (header + events). */
export function validateMergeInput(header, events) {
  if (!isRecord(header) || header.type !== 'session') throw new Error('merge: not a session log')
  if (header.version !== MERGE_FORMAT_VERSION) throw new Error(`merge: unsupported session format version ${String(header.version)}`)
  if (typeof header.id !== 'string' || header.id.length === 0) throw new Error('merge: session header has no id')
  if (!Array.isArray(events)) throw new Error('merge: session events are missing')
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (!isRecord(event) || event.seq !== index || typeof event.type !== 'string') {
      throw new Error(`merge: event sequence is not contiguous at index ${index}`)
    }
  }
}

/** The preset a restored session would actually run: header value, overridden by every selection event. */
export function effectivePresetOf(header, events) {
  let preset = typeof header?.agentPreset === 'string' && header.agentPreset.length > 0 ? header.agentPreset : null
  for (const event of events) {
    if (event.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') preset = event.data.agentPreset
  }
  return preset
}

/**
 * Resolve runtime preset aliases without touching unrelated ids.
 * DSH 0.4.1 removed the shipped `cordis` declaration and continues historical
 * Creator sessions as `standard`, unless a profile declares its own `cordis`.
 * Callers pass that deployment-specific map explicitly.
 */
export function resolvePresetId(id, aliases) {
  if (typeof id !== 'string' || id.length === 0) return id
  return aliases && Object.hasOwn(aliases, id) && typeof aliases[id] === 'string' && aliases[id].length > 0
    ? aliases[id]
    : id
}

/**
 * Whether a segment's historical prompt / tool / request controls belong to
 * the chosen preset and may therefore stay in the merged history.
 */
export function presetCompatibility(header, events, preset, presetAliases = {}) {
  const headerPreset = typeof header?.agentPreset === 'string' && header.agentPreset.length > 0 ? header.agentPreset : null
  const selectedPreset = resolvePresetId(preset, presetAliases)
  const selections = events.filter(event => event.type === 'agent-preset/selected').map(event => resolvePresetId(event.data?.agentPreset, presetAliases))
  const effectivePreset = resolvePresetId(effectivePresetOf(header, events), presetAliases)
  const resolvedHeaderPreset = resolvePresetId(headerPreset, presetAliases)
  // With explicit selection records, the header only names the preset the
  // blank session was created with; every recorded selection must agree with
  // the chosen preset for the historical prompt/tool controls to stay valid.
  const compatible = selections.length > 0
    ? effectivePreset === selectedPreset && selections.every(value => value === selectedPreset)
    : resolvedHeaderPreset === selectedPreset
  return { compatible, effectivePreset, headerPreset: resolvedHeaderPreset, selections }
}

/**
 * Sequence of the protected first system prompt. Durable format v4 only
 * accepts system/message records when the very first surface node is an
 * appended system message; anything else cannot donate an environment head.
 */
export function initialProtectedHead(events) {
  for (const event of events) {
    if (event.surfaceOp === undefined) continue
    if (event.type === 'system/message' && event.surfaceOp === 'append') return event.seq
    return null
  }
  return null
}

/**
 * Effective closed time range a session occupies in a merge.
 *
 * Trailing unfinished / failed turns are removed first: they never enter the
 * merged copy, and the time they happened (for example a context-overflow
 * error that happened long after the last healthy reply) must not stretch the
 * session onto its successor's timeline. Presentation, audit, queue and
 * plugin-private records that are never inherited (session/title,
 * session/end-seed, agent/inbox/spliced, plugin:*, ...) do not count either.
 * The range starts at the creation instant and ends at the last instant of the
 * effective content before the dropped tail.
 */
export function sessionTimeRange(header, events) {
  const list = Array.isArray(events) ? events : []
  const createdAt = header && typeof header.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : null
  const { cut } = trailingFailureCut(list)
  let start = null
  let end = null
  for (let index = 0; index < cut; index++) {
    const event = list[index]
    if (!event || typeof event.time !== 'number' || !Number.isFinite(event.time)) continue
    if (noncontentType(event.type)) continue
    if (start === null || event.time < start) start = event.time
    if (end === null || event.time > end) end = event.time
  }
  if (start === null || end === null) {
    const fallback = createdAt === null ? 0 : createdAt
    return { start: fallback, end: fallback }
  }
  if (createdAt !== null && createdAt < start) start = createdAt
  return { start, end }
}

/** Closed intervals overlap when they share even one instant. */
export function timeRangesOverlap(left, right) {
  return left.start <= right.end && right.start <= left.end
}

/** Last durable title recorded by session/title events, or null. */
export function lastTitleOf(events) {
  let title = null
  for (const event of events) {
    if (event.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.length > 0) title = event.data.title
  }
  return title
}

/**
 * Find the trailing run of turns that did not complete normally. A turn is
 * healthy only when it is closed by turn/end with reason.kind === 'completed';
 * error, aborted, interrupted and still-open turns are all considered failed.
 * Returns the index where the kept prefix ends (events after it are dropped).
 */
export function trailingFailureCut(events) {
  const turns = []
  let open = null
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (event.type === 'turn/start') {
      if (open) turns.push({ ...open, endIndex: null, kind: null, failed: true })
      open = { turn: event.data?.turn, startIndex: index }
    } else if (event.type === 'turn/end') {
      if (open) {
        turns.push({ ...open, endIndex: index, kind: event.data?.reason?.kind ?? null })
        open = null
      } else {
        turns.push({ turn: event.data?.turn, startIndex: index, endIndex: index, kind: event.data?.reason?.kind ?? null })
      }
    }
  }
  if (open) turns.push({ ...open, endIndex: null, kind: null })

  let cut = events.length
  const dropped = []
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]
    const healthy = turn.endIndex !== null && turn.kind === 'completed'
    if (healthy) break
    if (turn.startIndex < cut) cut = turn.startIndex
    dropped.unshift({ turn: turn.turn ?? null, startSeq: events[turn.startIndex]?.seq ?? turn.startIndex, endSeq: turn.endIndex === null ? null : events[turn.endIndex]?.seq ?? null, reason: turn.kind })
  }
  return { cut, droppedTurns: dropped }
}

/**
 * Locate where a source session's contribution starts: its first real user
 * message (user/message with source.kind === 'user'). The turn/start and
 * step/start shells that enclose that message are kept so the appended history
 * has a well-formed opening.
 */
export function sourceStartOf(events) {
  const firstRealIndex = events.findIndex(event => event.type === 'user/message' && event.data?.source?.kind === 'user')
  if (firstRealIndex === -1) return null
  let turnStartIndex = -1
  let stepStartIndex = -1
  for (let index = firstRealIndex - 1; index >= 0; index--) {
    const type = events[index].type
    if (type === 'turn/start' && turnStartIndex === -1) { turnStartIndex = index; break }
  }
  for (let index = firstRealIndex - 1; index >= 0; index--) {
    const type = events[index].type
    if (type === 'step/start' && stepStartIndex === -1) {
      if (turnStartIndex === -1 || index > turnStartIndex) stepStartIndex = index
      break
    }
    if (type === 'turn/start') break
  }
  return { firstRealIndex, turnStartIndex, stepStartIndex }
}

/** Old sequence numbers an event points at, for the reference closure. */
export function referencesOf(event) {
  const refs = []
  const push = (value) => { if (typeof value === 'number' && Number.isSafeInteger(value)) refs.push(value) }
  if (Array.isArray(event.sourceEventSeqs)) for (const value of event.sourceEventSeqs) push(value)
  if (isRecord(event.surfaceOp)) {
    push(event.surfaceOp.startSeq)
    push(event.surfaceOp.endSeq)
  }
  const data = isRecord(event.data) ? event.data : null
  if (data) {
    if (Object.hasOwn(data, 'headerSeq')) push(data.headerSeq)
    if (Object.hasOwn(data, 'requestSeq')) push(data.requestSeq)
    if (Object.hasOwn(data, 'contextSeq')) push(data.contextSeq)
    if (isRecord(data.report) && Object.hasOwn(data.report, 'contextSeq')) push(data.report.contextSeq)
    if (Array.isArray(data.messageSeqs)) for (const value of data.messageSeqs) push(value)
    if (Array.isArray(data.shadowedSeqs)) for (const value of data.shadowedSeqs) push(value)
    if (isRecord(data.shadowedRange)) {
      push(data.shadowedRange.start)
      push(data.shadowedRange.end)
    }
  }
  return refs
}

/**
 * Prepare one segment.
 * @param {object} input { id, role: 'target'|'source', header, events, preset }
 */
export function prepareSegment(input) {
  const { id, role, header, events, preset, keepHead, presetAliases = {} } = input
  validateMergeInput(header, events)
  if (header.id !== id) throw new Error(`merge: header id "${String(header.id)}" does not match requested session "${id}"`)
  const total = events.length
  const keep = new Array(total).fill(false)
  const selectedPreset = resolvePresetId(preset, presetAliases)
  const { compatible, effectivePreset } = presetCompatibility(header, events, preset, presetAliases)
  const headSeq = initialProtectedHead(events)
  let providerHeadKept = false
  let droppedPrefix = 0
  let droppedFailedTurns = []
  let firstRealSeq = null
  let shellSeqs = []

  // Every participant loses its trailing run of unfinished / failed turns.
  // This also applies to sources: a failed last turn (for example a context
  // overflow hours later) must neither leak into the merged conversation nor
  // stretch the session's effective time range.
  const { cut, droppedTurns } = trailingFailureCut(events)
  droppedFailedTurns = droppedTurns
  if (role === 'target') {
    if (cut <= 0) throw new Error(`merge: target session has no healthy content left after removing trailing failed turns: ${id}`)
    for (let index = 0; index < cut; index++) keep[index] = true
  } else {
    const start = sourceStartOf(events)
    if (!start) throw new Error(`merge: session has no real user message to start from: ${id}`)
    if (start.firstRealIndex >= cut) throw new Error(`merge: source session has no healthy user turn left after removing trailing failed turns: ${id}`)
    firstRealSeq = events[start.firstRealIndex].seq
    for (const shell of [start.turnStartIndex, start.stepStartIndex]) {
      if (shell >= 0 && shell < start.firstRealIndex && shell < cut && !keep[shell]) {
        keep[shell] = true
        shellSeqs.push(events[shell].seq)
      }
    }
    // A source normally loses its bootstrap prefix, but durable catalogs and
    // plugin records created before its first user message are data, not
    // bootstrap chatter. Keep them when they lie before the failure cut; the
    // reference closure below still removes any record whose target vanished.
    for (let index = 0; index < Math.min(start.firstRealIndex, cut); index++) {
      const type = events[index].type
      if (type === 'subagent/catalog' || type.startsWith('plugin:')) keep[index] = true
    }
    droppedPrefix = start.firstRealIndex
    for (let index = start.firstRealIndex; index < cut; index++) keep[index] = true
    // Only the segment that donates the selected preset's environment keeps
    // its initial system prompt; every other source starts at its first user message.
    if (keepHead === true && compatible && headSeq !== null && headSeq < cut) {
      keep[headSeq] = true
      providerHeadKept = true
    }
  }

  const droppedTypes = {}
  const drop = (index, why) => {
    if (!keep[index]) return false
    keep[index] = false
    droppedTypes[why] = (droppedTypes[why] || 0) + 1
    return true
  }
  for (let index = 0; index < total; index++) {
    if (!keep[index]) continue
    const type = events[index].type
    if (droppedType(type)) { drop(index, type); continue }
    if (type === 'agent-preset/selected' && resolvePresetId(events[index].data?.agentPreset, presetAliases) !== selectedPreset) {
      drop(index, `${type} (foreign preset)`)
      continue
    }
    if (!compatible && MERGE_CONTROL_TYPES.has(type)) drop(index, type)
  }

  // Reference closure: a kept event may only cite kept events. Replacement
  // nodes whose shadowed origin was removed, and metadata whose target left
  // the segment, are dropped together with their dependants.
  let changed = true
  let droppedForReferences = 0
  while (changed) {
    changed = false
    for (let index = 0; index < total; index++) {
      if (!keep[index]) continue
      let missing = false
      for (const ref of referencesOf(events[index])) {
        if (ref < 0 || ref >= total) { missing = true; break }
        if (!keep[ref]) { missing = true; break }
      }
      if (missing) {
        keep[index] = false
        droppedForReferences += 1
        changed = true
      }
    }
  }

  const keptSeqs = []
  for (let index = 0; index < total; index++) if (keep[index]) keptSeqs.push(events[index].seq)

  // Structural sanity: every kept surface replacement must only shadow nodes
  // that are still present in the folded surface at that point.
  const surfaceNodes = []
  for (const index of keptSeqs) {
    const event = events[index]
    const op = event.surfaceOp
    if (op === undefined) continue
    if (op === 'append') { surfaceNodes.push(event.seq); continue }
    if (!isRecord(op)) throw new Error(`merge: invalid surface operation at seq ${event.seq}`)
    const startIdx = surfaceNodes.indexOf(op.startSeq)
    const endIdx = surfaceNodes.indexOf(op.endSeq)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      throw new Error(`merge: surface replacement at seq ${event.seq} no longer matches the surface`)
    }
    surfaceNodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
  }

  const keptIndexSet = new Set(keptSeqs)
  const remaining = {}
  for (let index = 0; index < total; index++) {
    if (!keep[index]) continue
    const type = events[index].type
    remaining[type] = (remaining[type] || 0) + 1
  }

  return {
    id,
    role,
    title: lastTitleOf(events),
    sourcePreset: effectivePreset,
    compatible,
    headSeq,
    providerHeadKept,
    keptSeqs,
    keptIndexSet,
    report: {
      id,
      role,
      title: lastTitleOf(events),
      sourcePreset: effectivePreset,
      compatible,
      headSeq,
      providerHeadKept,
      totalEvents: total,
      keptEvents: keptSeqs.length,
      firstRealUserSeq: firstRealSeq,
      shellSeqs,
      droppedPrefixEvents: role === 'source' ? Math.max(0, droppedPrefix - shellSeqs.length) : 0,
      droppedFailedTurns,
      droppedTypeCounts: droppedTypes,
      droppedForReferences,
      remainingTypeCounts: remaining,
    },
  }
}

function remapTurnOfSource(source, turnMap) {
  if (!isRecord(source)) return
  if (Number.isInteger(source.turn) && turnMap.has(source.turn)) source.turn = turnMap.get(source.turn)
}

/** Rewrite SessionId fields in a plugin record so it follows the merged session. */
function rewriteSessionIds(value, fromId, toId) {
  if (Array.isArray(value)) {
    for (const item of value) rewriteSessionIds(item, fromId, toId)
    return
  }
  if (!isRecord(value)) return
  for (const key of Object.keys(value)) {
    const child = value[key]
    if (key === 'sessionId' && child === fromId) value[key] = toId
    else rewriteSessionIds(child, fromId, toId)
  }
}

/**
 * Build the merged log.
 * @param {object} options
 *   target: { id, header, events }
 *   sources: Array<{ id, header, events }>
 *   order: array of session ids (all participants, result order)
 *   preset: selected Agent preset id
 *   newId: id of the new session
 *   cwd: workspace path written into the new header
 *   createdAt: creation timestamp (defaults to Date.now())
 *   title: explicit title; defaults to the target's last title, else the first titled segment
 */
export function mergeLogs(options) {
  const { target, sources, newId, cwd, presetAliases = {} } = options
  if (!target || typeof target.id !== 'string') throw new Error('merge: a target session is required')
  if (!Array.isArray(sources) || sources.length === 0) throw new Error('merge: at least one source session is required')
  if (typeof options.preset !== 'string' || options.preset.length === 0) throw new Error('merge: an Agent preset is required')
  const preset = resolvePresetId(options.preset, presetAliases)
  if (typeof newId !== 'string' || newId.length === 0) throw new Error('merge: a new session id is required')
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('merge: a workspace path is required')

  const byId = new Map()
  byId.set(target.id, target)
  for (const source of sources) {
    if (source.id === target.id) throw new Error('merge: the target cannot also be a source')
    if (byId.has(source.id)) throw new Error(`merge: duplicated session ${source.id}`)
    byId.set(source.id, source)
  }
  const participantOrder = [target.id, ...sources.map(source => source.id)]
  const ranges = new Map()
  for (const id of participantOrder) {
    const input = byId.get(id)
    validateMergeInput(input.header, input.events)
    ranges.set(id, sessionTimeRange(input.header, input.events))
  }
  // Every participating session must occupy its own disjoint stretch of time.
  // Two overlapping ranges are rejected regardless of the order the caller
  // chose: no ordering can make interleaved histories conflict-free.
  for (let leftIndex = 0; leftIndex < participantOrder.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < participantOrder.length; rightIndex++) {
      const leftId = participantOrder[leftIndex]
      const rightId = participantOrder[rightIndex]
      if (timeRangesOverlap(ranges.get(leftId), ranges.get(rightId))) {
        throw new Error(`merge: session time ranges overlap between ${leftId} and ${rightId}; each session must occupy a disjoint time range, newer sessions belong at the end, and overlapping sessions cannot be merged`)
      }
    }
  }
  let order
  if (Array.isArray(options.order) && options.order.length > 0) {
    order = options.order.slice()
    if (order.length !== participantOrder.length || new Set(order).size !== order.length || order.some(id => !byId.has(id))) {
      throw new Error('merge: the order must list every participating session exactly once')
    }
    // Earlier sessions first, strictly newer sessions behind them. Placing a
    // newer session in front of an older one is rejected.
    for (let index = 1; index < order.length; index++) {
      const previous = ranges.get(order[index - 1])
      const current = ranges.get(order[index])
      if (previous.start > current.start || previous.end > current.start) {
        throw new Error('merge: sessions must be ordered from earlier to later; newer sessions belong at the end')
      }
    }
  } else {
    const baseIndex = new Map(participantOrder.map((id, index) => [id, index]))
    order = participantOrder.slice().sort((left, right) => (ranges.get(left).start - ranges.get(right).start) || (baseIndex.get(left) - baseIndex.get(right)))
  }

  // The durable v4 format only admits system/message records after a protected
  // first system head, so the selected preset must come from a participating
  // segment that actually carries such a head. Prefer the target; when the
  // target ran another preset, borrow the head of the first compatible source.
  const compatibility = new Map()
  const initialHeads = new Map()
  for (const id of participantOrder) {
    const input = byId.get(id)
    validateMergeInput(input.header, input.events)
    compatibility.set(id, presetCompatibility(input.header, input.events, preset, presetAliases))
    initialHeads.set(id, initialProtectedHead(input.events))
  }
  let headProvider = null
  if (compatibility.get(target.id).compatible && initialHeads.get(target.id) !== null) {
    headProvider = target.id
  } else {
    for (const id of order) {
      if (id === target.id) continue
      if (compatibility.get(id).compatible && initialHeads.get(id) !== null) { headProvider = id; break }
    }
  }
  if (headProvider === null) {
    throw new Error('merge: the selected Agent preset has no compatible initial system prompt among the participating sessions')
  }

  const createdAt = Number.isSafeInteger(options.createdAt) ? options.createdAt : Date.now()
  const prepared = new Map()
  for (const id of participantOrder) {
    prepared.set(id, prepareSegment({
      id,
      role: id === target.id ? 'target' : 'source',
      header: byId.get(id).header,
      events: byId.get(id).events,
      preset,
      presetAliases,
      keepHead: id === headProvider,
    }))
  }

  // DSH's Agent Teams projection accepts a `team/task` record only while its
  // `data.teamId` equals the root Session id (the projection initializes its
  // `id` from the header). Each original root owned its board under its own
  // id, so after a merge the adopted board must be re-homed to `newId`.
  // Adopt the newest kept self-owned board in merge order. Only one board is
  // re-homed: merging two boards into one teamId can duplicate task ids and
  // revisions and make the new board fail validation. Other boards stay
  // historical records with their original teamIds, just like foreign-team
  // task records already did in each source session.
  let teamBoardDonor = null
  for (const id of order) {
    const segment = prepared.get(id)
    const sourceEvents = byId.get(id).events
    const ownsKeptBoard = segment.keptSeqs.some(seq => {
      const event = sourceEvents[seq]
      return Boolean(event && event.type === 'team/task' && isRecord(event.data) && event.data.teamId === id)
    })
    if (ownsKeptBoard) teamBoardDonor = id
  }

  let title = typeof options.title === 'string' && options.title.length > 0 ? options.title : null
  if (!title) title = prepared.get(target.id).title
  if (!title) {
    for (const id of order) {
      const candidate = prepared.get(id).title
      if (candidate) { title = candidate; break }
    }
  }

  const header = {
    type: 'session',
    version: MERGE_FORMAT_VERSION,
    id: newId,
    createdAt,
    cwd,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: preset,
  }

  // Lay out every kept event in the selected chronological order. The initial
  // protected system head of the head-provider segment leaves its original
  // position and becomes the first surface node inside the opening step of
  // the first segment, so durable format v4 accepts all remaining system
  // records and the chosen preset keeps a valid environment prompt.
  const items = []
  let headInserted = false
  let firstStep = null
  const firstId = order[0]
  const headSeq = prepared.get(headProvider).headSeq
  for (const id of order) {
    const segment = prepared.get(id)
    const original = byId.get(id).events
    for (const oldSeq of segment.keptSeqs) {
      if (id === headProvider && oldSeq === headSeq) continue
      const event = original[oldSeq]
      items.push({ segId: id, oldSeq, globalHead: false })
      if (id === firstId && firstStep === null && event.type === 'step/start') {
        firstStep = { turn: event.data?.turn, step: event.data?.step }
        items.push({ segId: headProvider, oldSeq: headSeq, globalHead: true })
        headInserted = true
      }
    }
  }
  if (!headInserted) throw new Error('merge: the first segment has no open step to host the protected system prompt')

  const seqMaps = new Map()
  for (const id of order) seqMaps.set(id, new Map())
  items.forEach((item, index) => { seqMaps.get(item.segId).set(item.oldSeq, index) })

  const turnMaps = new Map()
  let nextTurn = 1
  for (const id of order) {
    const turnMap = new Map()
    for (const item of items) {
      if (item.segId !== id || item.globalHead) continue
      const event = byId.get(id).events[item.oldSeq]
      if (event.type !== 'turn/start') continue
      const oldTurn = event.data?.turn
      if (Number.isInteger(oldTurn) && !turnMap.has(oldTurn)) turnMap.set(oldTurn, nextTurn++)
    }
    turnMaps.set(id, turnMap)
  }
  const hostTurn = Number.isInteger(firstStep.turn) ? turnMaps.get(firstId).get(firstStep.turn) : null
  if (!Number.isInteger(hostTurn)) throw new Error('merge: cannot place the protected system prompt inside the first turn')

  const merged = []
  const extras = new Map(order.map(id => [id, { firstNewSeq: null, globalHeadSeq: null }]))
  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    const { segId, oldSeq, globalHead } = item
    const original = byId.get(segId).events[oldSeq]
    const seqMap = seqMaps.get(segId)
    const turnMap = turnMaps.get(segId)
    const mapRef = (oldRef, field) => {
      if (!seqMap.has(oldRef)) throw new Error(`merge: ${segId} seq ${oldSeq} cites dropped event ${String(oldRef)} (${field})`)
      return seqMap.get(oldRef)
    }
    const event = structuredClone(original)
    event.seq = index
    if (Array.isArray(event.sourceEventSeqs)) event.sourceEventSeqs = event.sourceEventSeqs.map(ref => mapRef(ref, 'sourceEventSeqs'))
    if (isRecord(event.surfaceOp)) {
      event.surfaceOp.startSeq = mapRef(event.surfaceOp.startSeq, 'surfaceOp.startSeq')
      event.surfaceOp.endSeq = mapRef(event.surfaceOp.endSeq, 'surfaceOp.endSeq')
    }
    const data = event.data
    if (isRecord(data)) {
      if (Number.isInteger(data.turn)) {
        if (!turnMap.has(data.turn)) throw new Error(`merge: ${segId} seq ${oldSeq} refers to unknown turn ${data.turn}`)
        data.turn = turnMap.get(data.turn)
      }
      if (Object.hasOwn(data, 'headerSeq')) data.headerSeq = mapRef(data.headerSeq, 'headerSeq')
      if (Object.hasOwn(data, 'requestSeq')) data.requestSeq = mapRef(data.requestSeq, 'requestSeq')
      if (Object.hasOwn(data, 'contextSeq')) data.contextSeq = mapRef(data.contextSeq, 'contextSeq')
      if (Array.isArray(data.messageSeqs)) data.messageSeqs = data.messageSeqs.map(ref => mapRef(ref, 'messageSeqs'))
      if (Array.isArray(data.shadowedSeqs)) data.shadowedSeqs = data.shadowedSeqs.map(ref => mapRef(ref, 'shadowedSeqs'))
      if (isRecord(data.shadowedRange)) {
        data.shadowedRange.start = mapRef(data.shadowedRange.start, 'shadowedRange.start')
        data.shadowedRange.end = mapRef(data.shadowedRange.end, 'shadowedRange.end')
      }
      if (isRecord(data.report) && Object.hasOwn(data.report, 'contextSeq')) {
        data.report.contextSeq = mapRef(data.report.contextSeq, 'report.contextSeq')
      }
      if (event.type.startsWith('plugin:')) rewriteSessionIds(data, segId, newId)
      remapTurnOfSource(data.source, turnMap)
      if (isRecord(data.message)) remapTurnOfSource(data.message.source, turnMap)
      if (data.owner === segId) data.owner = newId
      if (data.sessionId === segId) data.sessionId = newId
      if (isRecord(data.request) && data.request.sessionId === segId) data.request.sessionId = newId
      if (isRecord(data.toolCall) && data.toolCall.owner === segId) data.toolCall.owner = newId
      if (segId === teamBoardDonor && event.type === 'team/task' && data.teamId === segId) {
        data.teamId = newId
        if (isRecord(data.task) && data.task.ownerId === segId) data.task.ownerId = newId
      }
      if (globalHead) {
        data.turn = hostTurn
        data.step = firstStep.step
      }
    }
    merged.push(event)
    const extra = extras.get(segId)
    if (extra.firstNewSeq === null) extra.firstNewSeq = index
    if (globalHead) extra.globalHeadSeq = index
  }

  if (title) {
    const time = Number.isSafeInteger(options.now) ? options.now : Date.now()
    merged.push({
      type: 'session/title',
      seq: merged.length,
      time,
      data: { title, messageSeqs: [], source: { kind: 'user' } },
    })
  }

  merged.forEach((event, index) => {
    if (event.seq !== index) throw new Error(`merge: internal sequence error at ${index}`)
  })

  const segments = []
  for (const id of order) {
    const segment = prepared.get(id)
    const extra = extras.get(id)
    segments.push({
      id,
      role: segment.role,
      report: {
        ...segment.report,
        headProvider: id === headProvider,
        globalHeadSeq: id === headProvider ? extra.globalHeadSeq : undefined,
      },
      turnMap: Object.fromEntries(turnMaps.get(id)),
      firstNewSeq: extra.firstNewSeq,
    })
  }

  return {
    header,
    events: merged,
    title,
    report: {
      newId,
      preset,
      cwd,
      title,
      eventCount: merged.length,
      order,
      headProvider,
      teamBoardDonor,
      protectedHeadSeq: extras.get(headProvider).globalHeadSeq,
      segments: segments.map(segment => segment.report),
    },
  }
}
