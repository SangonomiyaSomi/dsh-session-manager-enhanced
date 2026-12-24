import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ARCHIVE_FORMAT_NAME,
  ARCHIVE_FORMAT_VERSION,
  MODERN_EVENT_TYPES,
  archiveEnvelope,
  convertLogText,
  legacyWorkspaceModel,
  mentionsModernEvents,
  modernWorkspaceModel,
} from '../lib/compat.js'
import { MERGE_DROP_TYPES } from '../lib/merge.js'
import { workspaceKey } from '../lib/preferences.js'

const HEADER = { type: 'session', version: 4, id: 'session-a', createdAt: 1, isSeeded: false, delegationDepth: 0, cwd: 'D:\\Work\\Demo' }
const parse = text => {
  const lines = text.split('\n').filter(line => line.length > 0)
  return { header: JSON.parse(lines[0]), events: lines.slice(1).map(line => JSON.parse(line)) }
}
const sourceText = () => {
  const events = [
    { type: 'turn/start', seq: 0, time: 100, data: { turn: 1 } },
    { type: 'environment/change', seq: 1, time: 101, data: { id: 'remote-env' } },
    { type: 'user/message', seq: 2, time: 102, data: { message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }, surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, sourceEventSeqs: [0, 1] },
    { type: 'session/title', seq: 3, time: 103, data: { title: 'T', messageSeqs: [1, 2] } },
  ]
  return [JSON.stringify(HEADER), ...events.map(event => JSON.stringify(event))].join('\n') + '\n'
}

test('archive envelope describes the modern format for both producing families', () => {
  assert.equal(ARCHIVE_FORMAT_VERSION, 2)
  assert.equal(ARCHIVE_FORMAT_NAME, 'dsh-session-manager-archive')
  for (const family of ['legacy', 'modern']) {
    const envelope = archiveEnvelope(family)
    assert.equal(envelope.formatVersion, 2)
    assert.deepEqual(envelope.format, { name: 'dsh-session-manager-archive', version: 2 })
    assert.equal(envelope.target, 'dsh-0.4+')
    assert.deepEqual(envelope.source, { family })
  }
  assert.deepEqual(archiveEnvelope(undefined).source, { family: 'legacy' })
  assert.ok(MODERN_EVENT_TYPES.has('environment/change'))
  assert.ok(MERGE_DROP_TYPES.has('environment/change'))
  assert.equal(mentionsModernEvents('{"type":"environment/change"}'), true)
  assert.equal(mentionsModernEvents('{"type":"turn/start"}'), false)
  assert.equal(mentionsModernEvents(null), false)
})

test('portable workspace models synthesize legacy workspaces and clean modern resources', () => {
  const path = 'D:\\Work\\Demo'
  const legacy = legacyWorkspaceModel({ id: 'ws-1', title: 'Demo', path, sessionIds: ['s1'] })
  const key = workspaceKey(path)
  assert.equal(legacy.key, key)
  assert.equal(legacy.workspaceId, 'ws-1')
  assert.equal(legacy.title, 'Demo')
  assert.equal(legacy.path, path)
  assert.deepEqual(legacy.directories, [path])
  assert.equal(legacy.defaultEnvironmentId, `legacy-env-${key}`)
  assert.deepEqual(legacy.environments, [{ id: `legacy-env-${key}`, resources: [{ kind: 'dir', path }] }])
  assert.deepEqual(legacy.sessionIds, ['s1'])
  assert.notEqual(legacy.sessionIds, undefined)
  assert.equal(legacyWorkspaceModel({ path: '' }), null)
  assert.equal(legacyWorkspaceModel({}), null)

  const main = 'D:\\Work\\Main'
  const second = 'D:\\Work\\Second'
  const modern = modernWorkspaceModel({
    id: 'ws-2', title: 'Modern', environmentId: 'env-local', key,
    resources: [{ kind: 'dir', path: main }, { kind: 'file', path: 'ignored' }, { kind: 'dir', path: second }],
  })
  assert.equal(modern.key, key)
  assert.equal(modern.path, main)
  assert.deepEqual(modern.directories, [main, second])
  assert.equal(modern.defaultEnvironmentId, 'env-local')
  assert.deepEqual(modern.environments, [{ id: 'env-local', resources: [{ kind: 'dir', path: main }, { kind: 'dir', path: second }] }])
  assert.equal('sessionIds' in modern, false)
  const noEnv = modernWorkspaceModel({ resources: [{ kind: 'dir', path: main }] })
  assert.equal(noEnv.defaultEnvironmentId, `legacy-env-${workspaceKey(main)}`)
  assert.equal(modernWorkspaceModel({ resources: [{ kind: 'file', path: main }] }), null)
})

test('a legacy target marks DSH 0.4 environment events ignorable without renumbering', () => {
  const original = sourceText()
  const result = convertLogText(original, { target: 'legacy' })
  assert.equal(result.changed, true)
  assert.equal(result.removed, 0)
  assert.equal(result.markedIgnorable, 1)
  assert.equal(result.environmentEvents, 1)
  const { header, events } = parse(result.text)
  assert.deepEqual(header, HEADER)
  events.forEach((event, index) => assert.equal(event.seq, index))
  assert.equal(events[1].type, 'environment/change')
  assert.equal(events[1].ignorable, true)
  assert.deepEqual(events[1].data, { id: 'remote-env' })
  // Every event payload and every sequence reference is byte-level preserved.
  assert.deepEqual(events[2].surfaceOp, { op: 'replace', startSeq: 0, endSeq: 1 })
  assert.deepEqual(events[2].sourceEventSeqs, [0, 1])
  assert.deepEqual(events[3].data.messageSeqs, [1, 2])
  // Idempotent: an already-marked log is returned unchanged.
  const again = convertLogText(result.text, { target: 'legacy' })
  assert.equal(again.changed, false)
  assert.equal(again.markedIgnorable, 0)
  assert.equal(again.text, result.text)
})

test('a modern target retargets environment events and removes the legacy ignorable marker', () => {
  const legacyText = convertLogText(sourceText(), { target: 'legacy' }).text
  const modern = convertLogText(legacyText, { target: 'modern', environmentId: 'local-env' })
  assert.equal(modern.changed, true)
  assert.equal(modern.retargeted, 1)
  assert.equal(modern.reactivated, 1)
  assert.equal(modern.removed, 0)
  const { header, events } = parse(modern.text)
  assert.deepEqual(header, HEADER)
  events.forEach((event, index) => assert.equal(event.seq, index))
  assert.deepEqual(events[1], { type: 'environment/change', seq: 1, time: 101, data: { id: 'local-env' } })
  assert.equal('ignorable' in events[1], false)
  assert.deepEqual(events[2].surfaceOp, { op: 'replace', startSeq: 0, endSeq: 1 })
  assert.deepEqual(events[3].data.messageSeqs, [1, 2])
  // Already converted for the local environment: returned unchanged.
  const again = convertLogText(modern.text, { target: 'modern', environmentId: 'local-env' })
  assert.equal(again.changed, false)
  assert.equal(again.retargeted, 0)
  assert.equal(again.reactivated, 0)
  assert.equal(again.text, modern.text)
  // Without a target environment id the id is preserved but the marker is removed.
  const noTarget = convertLogText(legacyText, { target: 'modern' })
  assert.equal(noTarget.changed, true)
  assert.equal(noTarget.retargeted, 0)
  assert.equal(noTarget.reactivated, 1)
  assert.deepEqual(parse(noTarget.text).events[1], { type: 'environment/change', seq: 1, time: 101, data: { id: 'remote-env' } })
})

test('logs without DSH 0.4-only events are returned byte-for-byte untouched', () => {
  const original = '{"type":"session","version":4,"id":"s"}\n{"type":"turn/start","seq":7,"time":1,"data":{"turn":1}}\n'
  const modern = convertLogText(original, { target: 'modern', environmentId: 'env' })
  const legacy = convertLogText(original, { target: 'legacy' })
  for (const result of [modern, legacy]) {
    assert.equal(result.text, original)
    assert.equal(result.changed, false)
    assert.equal(result.removed, 0)
    assert.equal(result.retargeted, 0)
    assert.equal(result.markedIgnorable, 0)
    assert.equal(result.environmentEvents, 0)
  }
  assert.throws(() => convertLogText('', { target: 'legacy' }), /empty/)
})
