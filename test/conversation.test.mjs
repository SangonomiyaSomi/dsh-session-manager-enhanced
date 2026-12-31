import assert from 'node:assert/strict'
import test from 'node:test'
import { buildTranscript, planUndo } from '../lib/conversation.js'

function ev(seq, type, data = {}, time = 1799000000000 + seq) {
  return { type, seq, time, data }
}

function assistant(seq, turn, content) {
  return ev(seq, 'assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content, source: { kind: 'model' }, id: 'm-' + seq },
  })
}

function completedTurn(startSeq, turn, userText, finalText) {
  return [
    ev(startSeq, 'turn/start', { turn }),
    ev(startSeq + 1, 'step/start', { turn, step: 1 }),
    ev(startSeq + 2, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }], id: 'u-' + turn }),
    assistant(startSeq + 3, turn, [{ type: 'reasoning', text: 'private reasoning must stay hidden' }, { type: 'text', text: finalText }]),
    ev(startSeq + 4, 'step/end', { turn, step: 1 }),
    ev(startSeq + 5, 'turn/end', { turn, reason: { kind: 'completed' } }),
  ]
}

test('read-only transcript preview shows only user-visible dialogue and matched tools', () => {
  const events = [
    ev(0, 'turn/start', { turn: 0 }),
    ev(1, 'user/message', { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'internal injection' }] }),
    ev(2, 'developer/message', { turn: 0, message: { role: 'developer', content: [{ type: 'text', text: 'developer secret' }] } }),
    ev(3, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '<b>hello</b>' }] }),
    assistant(4, 0, [
      { type: 'reasoning', text: 'hidden chain of thought' },
      { type: 'text', text: 'Let me inspect the file.' },
      { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"note.txt"}' },
    ]),
    ev(5, 'tool/result', { turn: 0, message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'file contents' }, { type: 'image', attachment: {} }], isError: false } }),
    ev(6, 'tool/result', { turn: 0, message: { role: 'tool', toolCallId: 'call-2', content: [{ type: 'text', text: 'boom' }], isError: true } }),
    assistant(7, 0, [{ type: 'reasoning', text: 'hidden final reasoning' }, { type: 'text', text: 'Done: <script>alert(1)</script>' }]),
    ev(8, 'step/end', { turn: 0, step: 1 }),
    ev(9, 'turn/end', { turn: 0, reason: { kind: 'completed' } }),
    ev(10, 'session/title', { title: 'Preview title', source: 'model' }),
  ]
  const preview = buildTranscript({ id: 'session-preview', cwd: 'C:\\work', version: 4 }, events)
  assert.equal(preview.readOnly, true)
  assert.equal(preview.title, 'Preview title')
  assert.deepEqual(preview.items.map(item => item.kind), ['user', 'assistant', 'tool-call', 'tool-result', 'tool-result', 'assistant'])
  assert.equal(preview.items[0].text, '<b>hello</b>', 'markup stays plain text for safe rendering')
  assert.equal(preview.items[1].text, 'Let me inspect the file.')
  assert.equal(preview.items[1].final, false)
  assert.equal(preview.items[2].name, 'read_file')
  assert.equal(preview.items[2].text, '{"path":"note.txt"}')
  assert.equal(preview.items[3].name, 'read_file')
  assert.equal(preview.items[3].text, 'file contents\n[Image]')
  assert.equal(preview.items[4].isError, true)
  assert.equal(preview.items[4].name, 'tool')
  assert.equal(preview.items[5].final, true)
  assert.equal(preview.items[5].text, 'Done: <script>alert(1)</script>')
  const serialized = JSON.stringify(preview)
  assert.ok(!serialized.includes('hidden chain of thought'))
  assert.ok(!serialized.includes('hidden final reasoning'))
  assert.ok(!serialized.includes('internal injection'))
  assert.ok(!serialized.includes('developer secret'))
  assert.deepEqual(preview.stats, {
    events: 11,
    totalItems: 6,
    shownItems: 6,
    omittedItems: 0,
    truncatedItems: 0,
    visibleChars: preview.items.reduce((sum, item) => sum + item.text.length, 0),
    userMessages: 1,
    assistantMessages: 2,
    toolCalls: 1,
    toolResults: 2,
  })
})

test('preview bounds long text and keeps head plus tail when many items exist', () => {
  const events = []
  for (let index = 0; index < 12; index += 1) {
    events.push(ev(index, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'message-' + index + '-' + 'x'.repeat(40) }] }))
  }
  const preview = buildTranscript({ id: 's' }, events, { maxItems: 4, maxItemChars: 20, maxToolChars: 10 })
  assert.deepEqual(preview.items.map(item => item.text.slice(0, 12)), ['message-0-xx', 'message-1-xx', 'message-10-x', 'message-11-x'])
  assert.equal(preview.stats.totalItems, 12)
  assert.equal(preview.stats.shownItems, 4)
  assert.equal(preview.stats.omittedItems, 8)
  assert.ok(preview.stats.truncatedItems > 0)
  assert.equal(preview.items[0].truncated, true)
  assert.ok(preview.items[0].text.endsWith('…'))
})

test('undo plan removes the newest turn and repeatedly restores earlier completed final answers', () => {
  const turn0 = completedTurn(0, 0, 'first question', 'FIRST FINAL')
  const turn1 = [
    ev(6, 'turn/start', { turn: 1 }),
    ev(7, 'step/start', { turn: 1, step: 1 }),
    ev(8, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'tool question' }] }),
    assistant(9, 1, [
      { type: 'reasoning', text: 'think' },
      { type: 'text', text: 'interim narration' },
      { type: 'tool-call', id: 'c1', name: 'tool', arguments: '{}' },
    ]),
    ev(10, 'tool/result', { turn: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] } }),
    ev(11, 'step/end', { turn: 1, step: 1 }),
    ev(12, 'step/start', { turn: 1, step: 2 }),
    assistant(13, 1, [{ type: 'text', text: 'SECOND FINAL' }]),
    ev(14, 'step/end', { turn: 1, step: 2 }),
    ev(15, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ev(16, 'session/title', { title: 'after turn 1' }),
  ]
  const turn2 = [
    ...completedTurn(17, 2, 'third question', 'THIRD FINAL'),
    ev(23, 'session/title', { title: 'after turn 2' }),
  ]
  const events = [...turn0, ...turn1, ...turn2]
  const first = planUndo({ id: 's' }, events)
  assert.equal(first.totalEvents, events.length)
  assert.equal(first.keptEvents, 17)
  assert.equal(first.removedEvents, events.length - 17)
  assert.equal(first.target.turn, 1)
  assert.equal(first.target.excerpt, 'SECOND FINAL')
  assert.equal(first.undoneFinal.turn, 2)
  assert.equal(first.undoneFinal.excerpt, 'THIRD FINAL')
  assert.deepEqual(first.removedTurns.map(item => item.turn), [2])
  assert.equal(first.trailingIncomplete, false)

  const afterFirst = events.slice(0, first.keptEvents)
  const second = planUndo({ id: 's' }, afterFirst)
  assert.equal(second.keptEvents, 6)
  assert.equal(second.target.turn, 0)
  assert.equal(second.target.excerpt, 'FIRST FINAL')
  assert.equal(second.undoneFinal.turn, 1)
  assert.equal(second.undoneFinal.excerpt, 'SECOND FINAL')

  assert.equal(planUndo({ id: 's' }, events.slice(0, 6)), null, 'a single turn has no previous assistant final output')
  assert.equal(planUndo({ id: 's' }, []), null)
})

test('undo plan trims a trailing incomplete or failed turn and skips failed turns without a final answer', () => {
  const turn0 = completedTurn(0, 0, 'q0', 'GOOD ZERO')
  const failed = [
    ev(6, 'turn/start', { turn: 1 }),
    ev(7, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'failed question' }] }),
    assistant(8, 1, [{ type: 'reasoning', text: 'x' }, { type: 'text', text: 'partial before failure' }, { type: 'tool-call', id: 'c', name: 'tool', arguments: '{}' }]),
    ev(9, 'turn/end', { turn: 1, reason: { kind: 'error' } }),
  ]
  const complete2 = completedTurn(10, 2, 'q2', 'GOOD TWO')
  const incomplete3 = [
    ev(16, 'turn/start', { turn: 3 }),
    ev(17, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'waiting' }] }),
    assistant(18, 3, [{ type: 'text', text: 'not closed yet' }]),
  ]
  const plan = planUndo({ id: 's' }, [...turn0, ...failed, ...complete2, ...incomplete3])
  assert.equal(plan.target.turn, 2)
  assert.equal(plan.target.excerpt, 'GOOD TWO')
  assert.equal(plan.keptEvents, 16)
  assert.equal(plan.trailingIncomplete, true)
  assert.deepEqual(plan.removedTurns.map(item => item.turn), [3])

  // If the newest completed turn follows only a failed turn and an earlier final answer, undo skips both.
  const skipped = planUndo({ id: 's' }, [...turn0, ...failed, ...complete2])
  assert.equal(skipped.target.turn, 0)
  assert.equal(skipped.keptEvents, 6)
  assert.deepEqual(skipped.removedTurns.map(item => item.turn), [1, 2])
  assert.equal(skipped.undoneFinal.turn, 2)
})
