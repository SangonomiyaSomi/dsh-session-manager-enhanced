/**
 * Pure conversation-log helpers used by the host's read-only preview and by
 * the undo planner. Nothing here touches the filesystem or DSH services.
 *
 * Preview deliberately keeps only user-visible conversation material:
 *   - user/message with source.kind === 'user'
 *   - assistant/message visible text (never hidden reasoning)
 *   - tool calls and their matching tool/result output as compact, escaped text
 * Internal runtime injections (runtime-context, skill catalogs, checkpoints,
 * reminders, developer/system messages) are not part of the displayed dialogue.
 */

const DEFAULT_MAX_ITEM_CHARS = 12000
const DEFAULT_MAX_TOOL_CHARS = 6000
const DEFAULT_MAX_ITEMS = 320

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function trimmedString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

export function clampPreviewText(value, limit = DEFAULT_MAX_ITEM_CHARS) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  if (text.length <= limit) return { text, truncated: false }
  return { text: text.slice(0, limit) + '\n…', truncated: true }
}

function contentParts(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  return Array.isArray(content) ? content.filter(isObject) : []
}

function textFromContent(content) {
  const parts = []
  for (const part of contentParts(content)) {
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
    else if (part.type === 'image') parts.push('[Image]')
  }
  return parts.join('\n')
}

function visibleAssistantText(content) {
  return contentParts(content)
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n\n')
    .trim()
}

function excerpt(text, max = 240) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim()
  return normalized.length > max ? normalized.slice(0, max - 1) + '…' : normalized
}

function addItem(items, item, options, stats) {
  const limit = item.kind === 'tool-call' || item.kind === 'tool-result'
    ? (options.maxToolChars || DEFAULT_MAX_TOOL_CHARS)
    : (options.maxItemChars || DEFAULT_MAX_ITEM_CHARS)
  const clamped = clampPreviewText(item.text, limit)
  if (clamped.truncated) stats.truncatedItems += 1
  const next = { ...item, text: clamped.text }
  if (clamped.truncated) next.truncated = true
  items.push(next)
}

/**
 * Build a bounded, JSON-serialisable transcript preview from decoded events.
 * The caller has already verified the header/event JSON; malformed individual
 * events are skipped rather than allowed to break the whole preview.
 */
export function buildTranscript(header, events, options = {}) {
  const items = []
  const stats = { totalItems: 0, truncatedItems: 0 }
  const toolNames = new Map()
  let userMessages = 0
  let assistantMessages = 0
  let toolCalls = 0
  let toolResults = 0

  const push = item => {
    stats.totalItems += 1
    addItem(items, item, options, stats)
  }

  for (const event of events) {
    if (!isObject(event) || typeof event.type !== 'string') continue
    const data = isObject(event.data) ? event.data : {}
    if (event.type === 'user/message') {
      if (!isObject(data.source) || data.source.kind !== 'user') continue
      const text = textFromContent(data.content).trim()
      if (!text) continue
      userMessages += 1
      push({ kind: 'user', text, seq: event.seq, time: event.time })
      continue
    }
    if (event.type === 'assistant/message') {
      const message = isObject(data.message) ? data.message : null
      if (!message || message.role !== 'assistant') continue
      const parts = contentParts(message.content)
      let displayed = false
      const text = visibleAssistantText(message.content)
      if (text) {
        assistantMessages += 1
        displayed = true
        push({
          kind: 'assistant',
          text,
          seq: event.seq,
          time: event.time,
          turn: data.turn ?? null,
          step: data.step ?? null,
          final: !parts.some(part => part.type === 'tool-call'),
        })
      }
      for (const part of parts) {
        if (part.type !== 'tool-call') continue
        const callId = trimmedString(part.id) || null
        const name = trimmedString(part.name) || 'tool'
        if (callId) toolNames.set(callId, name)
        toolCalls += 1
        let args = part.arguments
        if (typeof args !== 'string') {
          try { args = JSON.stringify(args ?? {}, null, 2) } catch { args = String(args ?? '') }
        }
        push({
          kind: 'tool-call',
          text: args || '',
          seq: event.seq,
          time: event.time,
          callId,
          name,
        })
      }
      if (displayed) continue
      continue
    }
    if (event.type === 'tool/result') {
      const message = isObject(data.message) ? data.message : null
      if (!message || message.role !== 'tool') continue
      const callId = trimmedString(message.toolCallId) || null
      if (callId && !toolNames.has(callId)) toolNames.set(callId, trimmedString(data.name) || 'tool')
      toolResults += 1
      push({
        kind: 'tool-result',
        text: textFromContent(message.content),
        seq: event.seq,
        time: event.time,
        callId,
        name: callId && toolNames.has(callId) ? toolNames.get(callId) : (trimmedString(data.name) || 'tool'),
        isError: message.isError === true,
      })
    }
  }

  const maxItems = options.maxItems || DEFAULT_MAX_ITEMS
  const shown = items.slice()
  let omittedItems = 0
  if (shown.length > maxItems) {
    const head = Math.ceil(maxItems / 2)
    const tail = maxItems - head
    omittedItems = shown.length - maxItems
    shown.splice(head, omittedItems)
  }
  const visibleChars = shown.reduce((sum, item) => sum + item.text.length, 0)
  const titleEvent = [...events].reverse().find(event => event && event.type === 'session/title' && event.data && typeof event.data.title === 'string')
  return {
    readOnly: true,
    title: titleEvent ? titleEvent.data.title : null,
    header: {
      id: header && header.id,
      cwd: header && header.cwd,
      createdAt: header && header.createdAt,
      version: header && header.version,
      agentPreset: header && header.agentPreset,
      origin: header && header.origin,
    },
    items: shown,
    stats: {
      events: events.length,
      totalItems: stats.totalItems,
      shownItems: shown.length,
      omittedItems,
      truncatedItems: stats.truncatedItems,
      visibleChars,
      userMessages,
      assistantMessages,
      toolCalls,
      toolResults,
    },
  }
}

function finalAssistantOutputOf(event) {
  if (!isObject(event) || event.type !== 'assistant/message') return null
  const data = isObject(event.data) ? event.data : {}
  const message = isObject(data.message) ? data.message : null
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return null
  const parts = message.content.filter(isObject)
  if (parts.some(part => part.type === 'tool-call')) return null
  const text = visibleAssistantText(parts)
  if (!text) return null
  return {
    seq: event.seq ?? null,
    time: event.time ?? null,
    turn: data.turn ?? null,
    step: data.step ?? null,
    text,
    excerpt: excerpt(text),
    messageId: message.id ?? null,
  }
}

function readTurns(events) {
  const turns = []
  const open = new Map()
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!isObject(event)) continue
    const data = isObject(event.data) ? event.data : {}
    if (event.type === 'turn/start') {
      const turn = { turn: data.turn ?? null, startIndex: index, endIndex: null, completed: false, reason: null }
      turns.push(turn)
      if (data.turn !== undefined && data.turn !== null) open.set(data.turn, turn)
    } else if (event.type === 'turn/end') {
      let target = data.turn !== undefined && data.turn !== null ? open.get(data.turn) : undefined
      if (!target) target = [...turns].reverse().find(turn => turn.endIndex === null)
      if (!target || target.endIndex !== null) continue
      target.endIndex = index
      const reason = isObject(data.reason) ? data.reason : {}
      target.reason = typeof reason.kind === 'string' ? reason.kind : null
      target.completed = target.reason === 'completed'
      if (data.turn !== undefined && data.turn !== null) open.delete(data.turn)
    }
  }
  return turns
}

/**
 * Plan a single undo: remove the newest turn (or the trailing incomplete turn
 * and any newer failed turns) and stop at the state right after the previous
 * completed assistant final answer. The previous final answer must carry
 * visible text and no tool call, and its turn must end with reason completed.
 *
 * The cut point is the next `turn/start` after that completed turn, so metadata
 * written after the finished turn (titles, end-seed, inbox/accounting) stays
 * attached to the state being restored. Returns a serialisable plan or null
 * when no previous completed final answer exists.
 */
export function planUndo(header, events) {
  const turns = readTurns(events)
  if (turns.length === 0) return null
  const checkpoints = []
  for (const turn of turns) {
    if (!turn.completed || turn.endIndex === null) continue
    let final = null
    for (let index = turn.startIndex + 1; index < turn.endIndex; index += 1) {
      const output = finalAssistantOutputOf(events[index])
      if (output) final = { ...output, eventIndex: index, turn: output.turn ?? turn.turn }
    }
    if (final) checkpoints.push({ turn, final })
  }
  if (checkpoints.length === 0) return null
  const lastTurn = turns[turns.length - 1]
  const previous = [...checkpoints].reverse().find(item => item.turn.startIndex < lastTurn.startIndex)
  if (!previous) return null
  const next = turns.find(turn => turn.startIndex > previous.turn.endIndex)
  if (!next) return null
  const cutIndex = next.startIndex
  if (!(cutIndex > 0) || cutIndex >= events.length) return null
  const removedTurns = turns.filter(turn => turn.startIndex >= cutIndex).map(turn => ({
    turn: turn.turn,
    completed: turn.completed,
    reason: turn.reason,
    startSeq: events[turn.startIndex]?.seq ?? null,
    endSeq: turn.endIndex === null ? null : (events[turn.endIndex]?.seq ?? null),
  }))
  const latestFinal = [...checkpoints].reverse().find(item => item.turn.startIndex >= cutIndex)
  return {
    totalEvents: events.length,
    keptEvents: cutIndex,
    removedEvents: events.length - cutIndex,
    keepThroughSeq: cutIndex > 0 ? (events[cutIndex - 1]?.seq ?? null) : null,
    cutSeq: events[cutIndex]?.seq ?? null,
    target: {
      turn: previous.turn.turn,
      endSeq: events[previous.turn.endIndex]?.seq ?? null,
      outputSeq: previous.final.seq,
      outputTime: previous.final.time,
      outputStep: previous.final.step,
      excerpt: previous.final.excerpt,
    },
    removedTurns,
    undoneFinal: latestFinal ? {
      turn: latestFinal.turn.turn,
      outputSeq: latestFinal.final.seq,
      outputTime: latestFinal.final.time,
      excerpt: latestFinal.final.excerpt,
    } : null,
    trailingIncomplete: !lastTurn.completed || lastTurn.endIndex === null,
  }
}

export { excerpt, visibleAssistantText }
