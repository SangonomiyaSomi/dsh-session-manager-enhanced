import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { apply, decodeLog, encodeLog, encodeSegment, projectKey, sessionLogName } from '../lib/host.js'
import { sessionTimeRange } from '../lib/merge.js'

const LOG_NAME = sessionLogName(4, 'zstd')

let nextHostTimeBase = 1700000000000
const HOST_TIME_GAP = 10_000_000

function buildSession(id, options = {}) {
  const preset = options.preset ?? 'standard'
  // By default each synthetic session occupies its own disjoint stretch of time.
  const timeBase = typeof options.createdAt === 'number' ? options.createdAt : (nextHostTimeBase += HOST_TIME_GAP)
  const events = []
  const push = (type, data, extra = {}) => events.push({ type, seq: events.length, time: timeBase + events.length, data, ...extra })
  push('permission/preset', { preset: 'danger-full-access' })
  push('sandbox/mode', { mode: 'danger-full-access' })
  push('approval/policy', { policy: 'never' })
  if (options.selected) push('agent-preset/selected', { agentPreset: options.selected })
  const turns = options.turns ?? [{ user: 'hello-' + id, reply: 'reply-' + id }]
  turns.forEach((turn, index) => {
    const turnNo = index + 1
    push('turn/start', { turn: turnNo })
    push('step/start', { turn: turnNo, step: 1 })
    if (index === 0) push('system/message', { turn: turnNo, step: 1, message: { role: 'system', id: 'sys-' + id, content: [{ type: 'text', text: 'SYSTEM-' + id }], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' })
    push('user/message', { role: 'user', id: 'u-' + id + '-' + turnNo, content: [{ type: 'text', text: turn.user }], source: { kind: 'user', rpcId: 'rpc-' + id + '-' + turnNo } }, { surfaceOp: 'append' })
    if (turn.outcome === 'open') return
    if (turn.outcome !== 'error') push('assistant/message', { turn: turnNo, step: 1, message: { role: 'assistant', id: 'a-' + id + '-' + turnNo, content: [{ type: 'text', text: turn.reply ?? ('reply-' + id + '-' + turnNo) }], source: { kind: 'model', provider: 'test', model: 'test-model' } }, stream: [] }, { surfaceOp: 'append' })
    if (turn.echo) push('user/message', { role: 'user', id: 'echo-' + id + '-' + turnNo, content: [{ type: 'text', text: 'ECHO-' + id }], source: { kind: 'spine-checkpoint' } }, { surfaceOp: 'append' })
    push('step/end', { turn: turnNo, step: 1 })
    push('turn/end', { turn: turnNo, reason: turn.outcome === 'error' ? { kind: 'error', error: { message: 'failed', code: 'TEST' } } : { kind: 'completed' } })
  })
  if (options.title) push('session/title', { title: options.title, messageSeqs: [], source: { kind: 'user' } })
  return {
    header: { type: 'session', version: 4, id, createdAt: timeBase, cwd: options.cwd, isSeeded: false, delegationDepth: 0, agentPreset: preset },
    events,
  }
}

async function writeSession(root, session, workspace) {
  const dir = join(root, 'sessions', projectKey(workspace ?? session.header.cwd ?? 'C:\\orphan'), encodeSegment(session.header.id))
  await mkdir(dir, { recursive: true })
  const plain = JSON.stringify(session.header) + '\n' + session.events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  await writeFile(join(dir, LOG_NAME), encodeLog(plain, true))
}

async function listLogs(root) {
  const out = []
  const sessionsRoot = join(root, 'sessions')
  let projects = []
  try { projects = await readdir(sessionsRoot, { withFileTypes: true }) } catch { return out }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    for (const dir of await readdir(join(sessionsRoot, project.name), { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      const directory = join(sessionsRoot, project.name, dir.name)
      for (const name of await readdir(directory)) {
        if (!/^session(?:\.v[0-9]+)?\.jsonl(?:\.zstd)?$/.test(name)) continue
        const logPath = join(directory, name)
        const raw = await readFile(logPath)
        const text = decodeLog(raw, name.endsWith('.zstd'))
        const lines = text.split('\n').filter(Boolean)
        out.push({ header: JSON.parse(lines[0]), events: lines.slice(1).map(JSON.parse), logPath, bucket: project.name, sizeBytes: raw.length })
      }
    }
  }
  return out
}

function makeHost(root, workspacePaths, presets = [{ id: 'standard', name: 'Standard', order: 1 }, { id: 'ops-ptc', name: 'OPS PTC', order: 2 }]) {
  process.env.DSH_HOME = root
  const services = {}
  const routes = new Map()
  const registry = {
    nextId: 1,
    entities: new Map(),
    headers: new Map(),
    sessionPaths: new Map(),
    archivedSessionIds: [],
    get(value) {
      if (this.entities.has(value)) return this.entities.get(value)
      for (const entity of this.entities.values()) if (entity.path === value) return entity
      return undefined
    },
    async resolveByPath(path) {
      for (const entity of this.entities.values()) if (entity.path === path) return entity
      return undefined
    },
    async create(path) {
      const entity = {
        id: 'ws-' + this.nextId++,
        title: basename(path),
        path,
        sessionIds: [],
        async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) },
        async detachSession(id) { this.sessionIds = this.sessionIds.filter((value) => value !== id) },
      }
      this.entities.set(entity.id, entity)
      return entity
    },
    async archiveSession(id) { if (!this.archivedSessionIds.includes(id)) this.archivedSessionIds.push(id) },
    async unarchiveSession(id) { this.archivedSessionIds = this.archivedSessionIds.filter((value) => value !== id) },
  }
  for (const path of workspacePaths) {
    const entity = { id: 'ws-' + registry.nextId++, title: basename(path), path, sessionIds: [], async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) }, async detachSession(id) { this.sessionIds = this.sessionIds.filter((value) => value !== id) } }
    registry.entities.set(entity.id, entity)
  }
  services.workspaceRegistry = registry
  const running = new Set()
  services.agents = { get(id) { return running.has(id) ? { status: 'running' } : undefined } }
  services.agentPresets = {
    defaultId: 'standard',
    async list() { return presets.map((preset) => ({ ...preset })) },
  }
  services.sessionPersistence = {
    root: join(root, 'sessions'),
    config: { compression: 'zstd' },
    async list() {
      return (await listLogs(root)).map((entry) => ({ header: entry.header, sizeBytes: entry.sizeBytes, revision: 1, formatStatus: 'ok' }))
    },
    async stat(id) {
      for (const entry of await listLogs(root)) {
        if (entry.header.id === id) return { header: entry.header, location: { kind: 'jsonl', path: entry.logPath }, sizeBytes: entry.sizeBytes, revision: 1 }
      }
      throw new Error('session not found')
    },
  }
  const ctx = {
    effect(fn) { fn() },
    connection: { fetch: { register(definition) { routes.set(definition.path, definition) } } },
    logger: { warn() {}, info() {} },
    get(key) { return services[key] },
  }
  apply(ctx)
  async function call(name, body, query = '') {
    const definition = routes.get('/api/session-manager-enhanced/' + name)
    assert.ok(definition, 'route registered: ' + name)
    const response = await definition.fetch(new Request('http://localhost' + definition.path + query, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }))
    return { status: response.status, json: await response.json() }
  }
  return { root, registry, services, running, call, listLogs: () => listLogs(root) }
}

test('host merge: options expose usable presets and effective session presets', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-options-'))
  const ws = join(root, 'ws-main')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeSession(root, buildSession('session-opt-a', { preset: 'ptc', selected: 'ops-ptc', title: 'A', cwd: ws, turns: [{ user: 'hi A', reply: 'yo A' }] }))
  await writeSession(root, buildSession('session-opt-b', { preset: 'standard', title: 'B', cwd: ws, turns: [{ user: 'hi B', reply: 'yo B' }] }))
  const options = await host.call('merge/options', {})
  assert.equal(options.status, 200)
  assert.equal(options.json.ok, true)
  assert.deepEqual(options.json.presets.map((preset) => preset.id), ['standard', 'ops-ptc'])
  assert.equal(options.json.defaultPreset, 'standard')
  const byId = new Map(options.json.sessions.map((session) => [session.id, session]))
  assert.equal(byId.get('session-opt-a').agentPreset, 'ops-ptc')
  assert.equal(byId.get('session-opt-b').agentPreset, 'standard')
  // Titles are read from the logs themselves when no query service is present.
  assert.equal(byId.get('session-opt-a').title, 'A')
  assert.equal(byId.get('session-opt-b').title, 'B')
  assert.equal(byId.get('session-opt-a').workspaceId, host.registry.get(ws).id)
})

test('host merge: DSH 0.4.1 roster without Creator maps old cordis sessions to standard', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-alpha-cordis-'))
  const ws = join(root, 'ws-main')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws], [
    { id: 'ptc', order: 1 }, { id: 'chat', order: 2 }, { id: 'standard', order: 3 }, { id: 'minimal', order: 4 },
  ])
  host.services.agentPresets.defaultId = 'ptc'
  const announced = []
  host.services.sessionController = {
    async resolveAgent(id) {
      assert.ok(await stat(join(root, 'sessions', projectKey(ws), id, LOG_NAME)).then(value => value.isFile()))
      announced.push(id)
      return { agent: { id } }
    },
  }
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeSession(root, buildSession('session-old-cordis-a', { preset: 'standard', selected: 'cordis', title: '旧创造甲', cwd: ws, turns: [{ user: '甲旧问', reply: '甲旧答' }] }))
  await writeSession(root, buildSession('session-old-cordis-b', { preset: 'standard', selected: 'cordis', title: '旧创造乙', cwd: ws, turns: [{ user: '乙旧问', reply: '乙旧答' }] }))
  const options = await host.call('merge/options', {})
  assert.equal(options.status, 200)
  assert.deepEqual(options.json.presets.map(preset => preset.id), ['ptc', 'chat', 'standard', 'minimal'])
  const byId = new Map(options.json.sessions.map(session => [session.id, session]))
  assert.equal(byId.get('session-old-cordis-a').agentPreset, 'standard')
  assert.equal(byId.get('session-old-cordis-b').agentPreset, 'standard')
  const merged = await host.call('merge', {
    targetId: 'session-old-cordis-a',
    sourceIds: ['session-old-cordis-b'],
    preset: 'standard',
    keepOriginals: true,
    targetPath: ws,
  })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.equal(merged.json.ok, true)
  assert.equal(merged.json.session.preset, 'standard')
  assert.equal(merged.json.report.preset, 'standard')
  assert.equal(merged.json.runtimeSession.announced, true)
  assert.equal(merged.json.runtimeSession.live, true)
  assert.deepEqual(announced, [merged.json.session.id])
  assert.deepEqual(merged.json.warnings, [])
  const created = (await host.listLogs()).find(entry => entry.header.id === merged.json.session.id)
  assert.ok(created)
  assert.equal(created.header.agentPreset, 'standard')
  assert.ok(created.events.some(event => event.type === 'agent-preset/selected' && event.data.agentPreset === 'cordis'))
  assert.ok(created.events.some(event => event.type === 'system/message'))
  assert.ok(created.events.some(event => event.type === 'user/message' && JSON.stringify(event.data).includes('甲旧问')))
  assert.ok(created.events.some(event => event.type === 'user/message' && JSON.stringify(event.data).includes('乙旧问')))
  // Even an explicit historical alias in an API request resolves to the shipped standard preset.
  const viaAlias = await host.call('merge', {
    targetId: 'session-old-cordis-a',
    sourceIds: ['session-old-cordis-b'],
    preset: 'cordis',
    keepOriginals: true,
    targetPath: ws,
  })
  assert.equal(viaAlias.status, 200, JSON.stringify(viaAlias.json))
  assert.equal(viaAlias.json.session.preset, 'standard')
})

test('host merge: a profile that declares its own cordis keeps it distinct from standard', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-custom-cordis-'))
  const ws = join(root, 'ws-main')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws], [{ id: 'standard', order: 1 }, { id: 'cordis', name: 'My Cordis', order: 2 }])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeSession(root, buildSession('session-custom-cordis-a', { preset: 'standard', selected: 'cordis', title: '自定义创造甲', cwd: ws, turns: [{ user: '自定甲', reply: '答甲' }] }))
  await writeSession(root, buildSession('session-custom-cordis-b', { preset: 'standard', selected: 'cordis', title: '自定义创造乙', cwd: ws, turns: [{ user: '自定乙', reply: '答乙' }] }))
  const options = await host.call('merge/options', {})
  assert.equal(options.status, 200)
  assert.deepEqual(options.json.presets.map(preset => preset.id), ['standard', 'cordis'])
  assert.equal(options.json.sessions.find(session => session.id === 'session-custom-cordis-a').agentPreset, 'cordis')
  const merged = await host.call('merge', {
    targetId: 'session-custom-cordis-a',
    sourceIds: ['session-custom-cordis-b'],
    preset: 'cordis',
    keepOriginals: true,
    targetPath: ws,
  })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.equal(merged.json.session.preset, 'cordis')
  const created = (await host.listLogs()).find(entry => entry.header.id === merged.json.session.id)
  assert.equal(created.header.agentPreset, 'cordis')
})

test('host merge: writes a new zstd session, registers it and keeps originals by default', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-write-'))
  const wsA = join(root, 'ws-a')
  const wsB = join(root, 'ws-b')
  await mkdir(wsA, { recursive: true })
  await mkdir(wsB, { recursive: true })
  const host = makeHost(root, [wsA, wsB])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  // C is the oldest session, then D, B and finally the target A; the requested order C → D → B → A is chronological.
  await writeSession(root, buildSession('session-A', { title: '甲会话', cwd: wsA, createdAt: 4_000_000, turns: [{ user: 'A-第一问', reply: 'A-答一' }, { user: 'A-第二问', reply: 'A-答二' }, { user: 'A-失败问', outcome: 'error' }, { user: 'A-未闭合', outcome: 'open' }] }))
  await writeSession(root, buildSession('session-B', { title: '乙会话', cwd: wsA, createdAt: 3_000_000, turns: [{ user: 'B-问候', reply: 'B-回复' }] }))
  await writeSession(root, buildSession('session-C', { title: '丙会话', preset: 'ptc', selected: 'ops-ptc', cwd: wsA, createdAt: 1_000_000, turns: [{ user: 'C-问候', reply: 'C-回复' }] }))
  await writeSession(root, buildSession('session-D', { cwd: wsA, createdAt: 2_000_000, turns: [{ user: 'D-问候', reply: 'D-回复' }] }))
  const before = await host.listLogs()
  const beforeBytes = new Map(before.map((entry) => [entry.header.id, entry.sizeBytes]))

  const merged = await host.call('merge', {
    sourceIds: ['session-B', 'session-C', 'session-D'],
    targetId: 'session-A',
    order: ['session-C', 'session-D', 'session-B', 'session-A'],
    preset: 'standard',
    keepOriginals: true,
    targetPath: wsB,
  })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.equal(merged.json.ok, true)
  const created = merged.json.session
  assert.match(created.id, /^session-[0-9a-f-]{36}$/)
  assert.equal(created.title, '甲会话')
  assert.equal(created.preset, 'standard')
  assert.equal(created.cwd, wsB)
  assert.equal(created.eventCount, merged.json.report.eventCount)
  assert.deepEqual(merged.json.report.order, ['session-C', 'session-D', 'session-B', 'session-A'])
  assert.deepEqual(merged.json.deleted, [])
  assert.deepEqual(merged.json.warnings, [])

  // Original logs stay untouched (same files and sizes).
  const originals = (await host.listLogs()).filter((entry) => entry.header.id !== created.id)
  assert.equal(originals.length, 4)
  for (const entry of originals) assert.equal(entry.sizeBytes, beforeBytes.get(entry.header.id))
  const stillThere = await stat(originals.find((entry) => entry.header.id === 'session-A').logPath)
  assert.ok(stillThere.isFile())

  // New session lives in the chosen workspace bucket as a checksummed zstd log.
  const written = (await host.listLogs()).find((entry) => entry.header.id === created.id)
  assert.ok(written)
  assert.equal(written.bucket, projectKey(wsB))
  assert.equal(written.header.cwd, wsB)
  assert.equal(written.header.agentPreset, 'standard')
  assert.equal(written.header.isSeeded, false)
  const raw = await readFile(written.logPath)
  assert.equal(raw.readUInt32LE(0), 0xFD2FB528)
  assert.ok(raw.length > 0)

  // Registered in the workspace registry and listed as a normal session.
  const entityB = host.registry.get(wsB)
  assert.ok(entityB.sessionIds.includes(created.id))
  assert.deepEqual(host.registry.headers.get(created.id), written.header)
  assert.equal(host.registry.sessionPaths.get(created.id), wsB)
  const listed = await host.call('list', {})
  const summary = listed.json.sessions.find((session) => session.id === created.id)
  assert.ok(summary)
  assert.equal(summary.cwd, wsB)
  assert.equal(summary.agentPreset, 'standard')
  assert.equal(summary.title, '甲会话')
  assert.equal(summary.running, false)

  // Content: CDBA order, target failed turns removed, source initial prompts removed, preset applied.
  const userTexts = written.events.filter((event) => event.type === 'user/message').map((event) => event.data.content[0].text)
  assert.deepEqual(userTexts, ['C-问候', 'D-问候', 'B-问候', 'A-第一问', 'A-第二问'])
  const systemTexts = written.events.filter((event) => event.type === 'system/message').map((event) => event.data.message.content[0].text)
  assert.deepEqual(systemTexts, ['SYSTEM-session-A'])
  assert.equal(written.events.at(-1).type, 'session/title')
  assert.equal(written.events.at(-1).data.title, '甲会话')
  written.events.forEach((event, index) => assert.equal(event.seq, index))
  assert.deepEqual([...new Set(written.events.filter((event) => event.type === 'turn/start').map((event) => event.data.turn))], [1, 2, 3, 4, 5])
})

test('host merge: keepOriginals=false deletes every participating original after the new log is written', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-delete-'))
  const ws = join(root, 'ws')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeSession(root, buildSession('session-A', { title: 'A', cwd: ws, turns: [{ user: 'qa', reply: 'ra' }] }))
  await writeSession(root, buildSession('session-B', { title: 'B', cwd: ws, turns: [{ user: 'qb', reply: 'rb' }] }))
  const entity = host.registry.get(ws)
  entity.sessionIds.push('session-A', 'session-B')
  const merged = await host.call('merge', { sourceIds: ['session-B'], targetId: 'session-A', preset: 'standard', keepOriginals: false, targetPath: ws })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.equal(merged.json.ok, true)
  const newId = merged.json.session.id
  assert.deepEqual([...merged.json.deleted].sort(), ['session-A', 'session-B'])
  const logs = await host.listLogs()
  assert.deepEqual(logs.map((entry) => entry.header.id), [newId])
  assert.deepEqual(entity.sessionIds, [newId])
  assert.ok(!host.registry.headers.has('session-A'))
  assert.ok(!host.registry.headers.has('session-B'))
})

test('host merge: keepOriginals=false releases idle held originals before deleting them', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-held-delete-'))
  const ws = join(root, 'ws')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeSession(root, buildSession('session-A', { title: 'A', cwd: ws, turns: [{ user: 'qa', reply: 'ra' }] }))
  await writeSession(root, buildSession('session-B', { title: 'B', cwd: ws, turns: [{ user: 'qb', reply: 'rb' }] }))
  const entity = host.registry.get(ws)
  entity.sessionIds.push('session-A', 'session-B')

  const activeWriters = new Set(['session-A', 'session-B'])
  const disposed = []
  const detached = []
  const sessionA = { id: 'session-A' }
  const sessionB = { id: 'session-B' }
  const agentEntryA = {
    id: 'session-A',
    agent: {
      status: 'idle',
      session: sessionA,
      async dispose() {
        disposed.push('session-A')
        activeWriters.delete('session-A')
        agents.store.delete('session-A')
      },
    },
  }
  const agents = {
    store: new Map([['session-A', agentEntryA]]),
    get(id) { return this.store.get(id)?.agent },
    detachEntered(entry) { this.store.delete(entry.id) },
  }
  const sessions = {
    store: new Map(),
    get(id) { return this.store.get(id)?.session },
  }
  sessions.store.set('session-A', {
    id: 'session-A', session: sessionA,
    detach() { detached.push('session-A'); this.store.delete('session-A') },
  })
  sessions.store.set('session-B', {
    id: 'session-B', session: sessionB,
    detach() {
      detached.push('session-B')
      activeWriters.delete('session-B')
      this.store.delete('session-B')
    },
  })
  for (const entry of sessions.store.values()) entry.store = sessions.store
  host.services.agents = agents
  host.services.sessions = sessions
  host.services.sessionPersistence.reserveDeletion = async id => {
    if (activeWriters.has(id)) {
      const error = new Error(`session "${id}" is already owned by an active write handle`)
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    return {
      async release() {},
      async delete() { await rm(join(root, 'sessions', projectKey(ws), encodeSegment(id)), { recursive: true, force: true }) },
    }
  }

  // Keeping originals never releases their live holders.
  const kept = await host.call('merge', { sourceIds: ['session-B'], targetId: 'session-A', preset: 'standard', keepOriginals: true, targetPath: ws })
  assert.equal(kept.status, 200, JSON.stringify(kept.json))
  assert.deepEqual(kept.json.deleted, [])
  assert.deepEqual(kept.json.releasedHeld, [])
  assert.equal(activeWriters.size, 2)
  assert.deepEqual(disposed, [])
  assert.deepEqual(detached, [])
  assert.equal((await host.listLogs()).filter(entry => entry.header.id === 'session-A' || entry.header.id === 'session-B').length, 2)

  const merged = await host.call('merge', { sourceIds: ['session-B'], targetId: 'session-A', preset: 'standard', keepOriginals: false, targetPath: ws })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.equal(merged.json.ok, true)
  assert.deepEqual([...merged.json.deleted].sort(), ['session-A', 'session-B'])
  assert.deepEqual([...merged.json.releasedHeld].sort(), ['session-A', 'session-B'])
  assert.deepEqual(merged.json.warnings, [])
  assert.deepEqual(disposed, ['session-A'], 'an idle Agent with public dispose() is released')
  assert.ok(detached.includes('session-B'), 'a published Session holding the writer alone is detached')
  assert.equal(activeWriters.size, 0)
  const remaining = await host.listLogs()
  assert.equal(remaining.some(entry => entry.header.id === 'session-A' || entry.header.id === 'session-B'), false, 'both held originals are actually deleted')
  assert.equal(remaining.filter(entry => entry.header.id === merged.json.session.id).length, 1)
  assert.equal(entity.sessionIds.includes('session-A'), false)
  assert.equal(entity.sessionIds.includes('session-B'), false)
})

test('host merge: a held original that cannot be released is kept and reported without failing the merged session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-held-fail-'))
  const ws = join(root, 'ws')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeSession(root, buildSession('session-A', { title: 'A', cwd: ws, turns: [{ user: 'qa', reply: 'ra' }] }))
  await writeSession(root, buildSession('session-B', { title: 'B', cwd: ws, turns: [{ user: 'qb', reply: 'rb' }] }))
  const sessionB = { id: 'session-B' }
  const stuckSessionEntry = {
    id: 'session-B', session: sessionB,
    detach() { throw new Error('simulated refusal to detach the published Session') },
  }
  host.services.sessions = {
    store: new Map([['session-B', stuckSessionEntry]]),
    get(id) { return this.store.get(id)?.session },
  }
  host.services.sessionPersistence.reserveDeletion = async id => {
    if (id === 'session-B') {
      const error = new Error('session is already owned by an active write handle')
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    return {
      async release() {},
      async delete() { await rm(join(root, 'sessions', projectKey(ws), encodeSegment(id)), { recursive: true, force: true }) },
    }
  }
  const merged = await host.call('merge', { sourceIds: ['session-B'], targetId: 'session-A', preset: 'standard', keepOriginals: false, targetPath: ws })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.equal(merged.json.ok, true)
  assert.deepEqual(merged.json.deleted, ['session-A'])
  assert.deepEqual(merged.json.releasedHeld, [])
  assert.ok(merged.json.warnings.some(warning => warning.includes('delete session-B') && warning.includes('Could not release')), JSON.stringify(merged.json.warnings))
  const logs = await host.listLogs()
  assert.ok(logs.some(entry => entry.header.id === 'session-B'), 'the held original is retained when its writer cannot be released')
  assert.ok(logs.some(entry => entry.header.id === merged.json.session.id), 'the merged session remains usable')
  assert.equal(logs.some(entry => entry.header.id === 'session-A'), false)
})

test('host merge: invalid requests are rejected without writing or deleting anything', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-errors-'))
  const ws = join(root, 'ws')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeSession(root, buildSession('session-A', { title: 'A', cwd: ws, turns: [{ user: 'qa', reply: 'ra' }] }))
  await writeSession(root, buildSession('session-B', { title: 'B', cwd: ws, turns: [{ user: 'qb', reply: 'rb' }] }))
  await writeSession(root, { header: { type: 'session', version: 4, id: 'session-empty', createdAt: 1, cwd: ws, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }, events: [] })
  const base = { sourceIds: ['session-B'], targetId: 'session-A', preset: 'standard', targetPath: ws, keepOriginals: false }

  const cases = [
    [{ ...base, sourceIds: [] }, 400, 'nothing-selected'],
    [{ ...base, targetId: '' }, 400, 'merge-invalid-request'],
    [{ ...base, sourceIds: ['session-B', 'session-B'] }, 400, 'merge-invalid-request'],
    [{ ...base, sourceIds: ['session-A'] }, 400, 'merge-invalid-request'],
    [{ ...base, order: ['session-A'] }, 400, 'merge-invalid-request'],
    [{ ...base, order: ['session-A', 'session-A'] }, 400, 'merge-invalid-request'],
    [{ ...base, preset: '' }, 400, 'merge-invalid-request'],
    [{ ...base, preset: 'missing-preset' }, 400, 'merge-preset-invalid'],
    [{ ...base, targetPath: join(root, 'no-such-workspace') }, 404, 'target-not-exists'],
    [{ ...base, sourceIds: ['session-empty'] }, 400, 'merge-invalid-log'],
  ]
  for (const [body, status, code] of cases) {
    const response = await host.call('merge', body)
    assert.equal(response.status, status, JSON.stringify(response.json))
    assert.equal(response.json.ok, false)
    assert.equal(response.json.error.code, code)
  }
  host.running.add('session-A')
  const running = await host.call('merge', base)
  assert.equal(running.status, 409)
  assert.equal(running.json.error.code, 'session-running')
  assert.equal((await host.listLogs()).length, 3)
  assert.deepEqual(host.registry.get(ws).sessionIds, [])
})

test('host merge: order defaults to earliest to latest creation time and later sessions cannot move forward', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-chronology-'))
  const ws = join(root, 'ws')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeSession(root, buildSession('session-early', { title: '早', cwd: ws, createdAt: 1000, turns: [{ user: 'hello-early', reply: 'r-early' }] }))
  await writeSession(root, buildSession('session-middle', { title: '中', cwd: ws, createdAt: 2000, turns: [{ user: 'hello-middle', reply: 'r-middle' }] }))
  await writeSession(root, buildSession('session-late', { title: '晚', cwd: ws, createdAt: 3000, turns: [{ user: 'hello-late', reply: 'r-late' }] }))

  // The target is the latest session and no order is sent: earliest → latest is derived automatically.
  const merged = await host.call('merge', {
    sourceIds: ['session-early', 'session-middle'],
    targetId: 'session-late',
    preset: 'standard',
    keepOriginals: true,
    targetPath: ws,
  })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.deepEqual(merged.json.report.order, ['session-early', 'session-middle', 'session-late'])
  assert.equal(merged.json.report.headProvider, 'session-late')
  const createdId = merged.json.session.id
  const created = (await host.listLogs()).find((entry) => entry.header.id === createdId)
  assert.ok(created)
  assert.deepEqual(created.events.filter((event) => event.type === 'user/message').map((event) => event.data.content[0].text), ['hello-early', 'hello-middle', 'hello-late'])
  // The latest target's system prompt is hosted in the opening step of the earliest session.
  const head = created.events.find((event) => event.surfaceOp !== undefined)
  assert.equal(head.type, 'system/message')
  assert.equal(head.surfaceOp, 'append')
  assert.equal(head.data.message.id, 'sys-session-late')
  assert.equal(head.data.turn, 1)
  assert.equal(head.data.step, 1)
  assert.equal(created.events[head.seq - 1].type, 'step/start')
  assert.equal(created.events.some((event) => event.type === 'system/message' && event.data.message.id !== 'sys-session-late'), false)
  assert.equal(created.events.at(-1).type, 'session/title')
  assert.equal(created.events.at(-1).data.title, '晚')
  const logCount = (await host.listLogs()).length
  assert.equal(logCount, 4)

  // Placing a newer session in front of an earlier one is rejected before any write.
  for (const order of [
    ['session-late', 'session-early', 'session-middle'],
    ['session-early', 'session-late', 'session-middle'],
    ['session-middle', 'session-early', 'session-late'],
  ]) {
    const rejected = await host.call('merge', { sourceIds: ['session-early', 'session-middle'], targetId: 'session-late', order, preset: 'standard', keepOriginals: true, targetPath: ws })
    assert.equal(rejected.status, 400, JSON.stringify(rejected.json))
    assert.equal(rejected.json.ok, false)
    assert.equal(rejected.json.error.code, 'merge-invalid-request')
    assert.match(rejected.json.error.message, /newer sessions belong at the end/)
  }
  assert.equal((await host.listLogs()).length, logCount)
  assert.deepEqual(host.registry.get(ws).sessionIds, [createdId])

  // A chronological explicit order is accepted and produces the same layout.
  const explicit = await host.call('merge', { sourceIds: ['session-early', 'session-middle'], targetId: 'session-late', order: ['session-early', 'session-middle', 'session-late'], preset: 'standard', keepOriginals: true, targetPath: ws })
  assert.equal(explicit.status, 200, JSON.stringify(explicit.json))
  assert.deepEqual(explicit.json.report.order, ['session-early', 'session-middle', 'session-late'])
  const second = (await host.listLogs()).find((entry) => entry.header.id === explicit.json.session.id)
  assert.deepEqual(second.events.filter((event) => event.type === 'user/message').map((event) => event.data.content[0].text), ['hello-early', 'hello-middle', 'hello-late'])

  // A preset none of the participating sessions ever ran has no system prompt to keep.
  const noPrompt = await host.call('merge', { sourceIds: ['session-early'], targetId: 'session-late', preset: 'chat', keepOriginals: true, targetPath: ws })
  assert.equal(noPrompt.status, 400, JSON.stringify(noPrompt.json))
  assert.equal(noPrompt.json.error.code, 'merge-preset-invalid')
  assert.equal((await host.listLogs()).length, logCount + 1)
})

test('host merge: overlapping session time ranges are rejected and nothing is written', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-overlap-'))
  const ws = join(root, 'ws')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const first = buildSession('session-first', { title: '较早', cwd: ws, createdAt: 1_000_000, turns: [{ user: 'hello-first', reply: 'r-first' }] })
  const firstRange = sessionTimeRange(first.header, first.events)
  // The late session/title record is not inherited and must not stretch the effective range.
  assert.ok(firstRange.end < first.events.at(-1).time)
  // Starts exactly at the last event instant of the first session: sharing even one instant is an overlap.
  const touching = buildSession('session-touching', { title: '相接', cwd: ws, createdAt: firstRange.end, turns: [{ user: 'hello-touching', reply: 'r-touching' }] })
  // Starts one millisecond earlier still inside the first session's range.
  const inside = buildSession('session-inside', { title: '重叠', cwd: ws, createdAt: firstRange.end - 1, turns: [{ user: 'hello-inside', reply: 'r-inside' }] })
  await writeSession(root, first)
  await writeSession(root, touching)
  await writeSession(root, inside)

  // Options publish each session's closed time range so the client can warn before submitting.
  const options = await host.call('merge/options', {})
  assert.equal(options.status, 200)
  const listed = new Map(options.json.sessions.map((session) => [session.id, session]))
  assert.deepEqual(listed.get('session-first').timeRange, firstRange)
  assert.deepEqual(listed.get('session-touching').timeRange, sessionTimeRange(touching.header, touching.events))

  const before = (await host.listLogs()).length
  assert.equal(before, 3)
  for (const [targetId, sourceId] of [['session-touching', 'session-first'], ['session-inside', 'session-first'], ['session-first', 'session-touching']]) {
    const rejected = await host.call('merge', { sourceIds: [sourceId], targetId, preset: 'standard', keepOriginals: true, targetPath: ws })
    assert.equal(rejected.status, 400, JSON.stringify(rejected.json))
    assert.equal(rejected.json.ok, false)
    assert.equal(rejected.json.error.code, 'merge-invalid-request')
    assert.match(rejected.json.error.message, /time ranges overlap/)
    assert.match(rejected.json.error.message, /newer sessions belong at the end/)
  }
  // A multi-source request where only two of the sessions overlap is refused as a whole.
  const mixed = await host.call('merge', { sourceIds: ['session-first'], targetId: 'session-touching', preset: 'standard', keepOriginals: true, targetPath: ws, order: ['session-first', 'session-touching'] })
  assert.equal(mixed.status, 400)
  assert.deepEqual(mixed.json.error.code, 'merge-invalid-request')
  assert.equal((await host.listLogs()).length, before)
  assert.deepEqual(host.registry.get(ws).sessionIds, [])
  assert.equal(host.registry.headers.size, 0)
})

function childContext(id, parentId, createdAt, cwd, marker) {
  return {
    header: { type: 'session', version: 4, id, createdAt, cwd, parentSession: parentId, isSeeded: false, origin: 'subagent', delegationDepth: 1, agentPreset: 'standard' },
    events: [
      { type: 'subagent/descriptor', seq: 0, time: createdAt + 1, data: { version: 3, mode: 'continuable', provider: 'spawn', label: marker } },
      { type: 'user/message', seq: 1, time: createdAt + 2, data: { role: 'user', id: 'u-' + id, content: [{ type: 'text', text: '上下文-' + marker }], source: { kind: 'user', rpcId: 'rpc-' + marker } }, surfaceOp: 'append' },
    ],
  }
}

test('host merge: relocates every referenced subagent context to the new parent and keeps originals intact', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-subagents-'))
  const ws = join(root, 'ws-main')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const childA = '11111111-1111-4111-8111-111111111111'
  const childB = '22222222-2222-4222-8222-222222222222'
  const targetId = 'session-subagent-target'
  const sourceId = 'session-subagent-source'
  const target = buildSession(targetId, { title: '带子智能体的目标', cwd: ws, createdAt: 2_000_000, turns: [{ user: '目标问题', reply: '目标回复' }] })
  target.events.push({ type: 'subagent/catalog', seq: target.events.length, time: 2_000_100, data: { version: 3, childId: childA, childCreatedAt: 1_500_001, mode: 'continuable', label: '目标子代理', name: 'target-worker' } })
  const source = buildSession(sourceId, { title: '带子智能体的来源', cwd: ws, createdAt: 1_000_000, turns: [{ user: '来源问题', reply: '来源回复' }] })
  source.events.push({ type: 'subagent/catalog', seq: source.events.length, time: 1_000_100, data: { version: 3, childId: childB, childCreatedAt: 1_500_002, mode: 'continuable', label: '来源子代理', name: 'source-worker' } })
  const childOne = childContext(childA, targetId, 1_500_001, ws, '目标子代理')
  const childTwo = childContext(childB, sourceId, 1_500_002, ws, '来源子代理')
  for (const session of [target, source, childOne, childTwo]) await writeSession(root, session)
  const before = new Map((await host.listLogs()).map((entry) => [entry.header.id, entry.logPath]))
  const beforeBuffers = new Map()
  for (const [id, path] of before) beforeBuffers.set(id, await readFile(path))

  const merged = await host.call('merge', { sourceIds: [sourceId], targetId, order: [sourceId, targetId], preset: 'standard', keepOriginals: true, targetPath: ws })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  const created = merged.json.session
  assert.equal(merged.json.subagents.copied, 2)
  const contexts = new Map(merged.json.subagents.contexts.map((item) => [item.sourceId, item]))
  assert.deepEqual([...contexts.keys()].sort(), [childA, childB].sort())
  for (const [oldId, item] of contexts) {
    assert.match(item.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.notEqual(item.id, oldId)
    assert.equal(item.parentSession, created.id)
  }
  assert.equal(contexts.get(childA).parentSource, targetId)
  assert.equal(contexts.get(childB).parentSource, sourceId)

  const after = await host.listLogs()
  const newParent = after.find((entry) => entry.header.id === created.id)
  assert.ok(newParent)
  const catalogIds = newParent.events.filter((event) => event.type === 'subagent/catalog').map((event) => event.data.childId)
  assert.deepEqual(catalogIds, [contexts.get(childB).id, contexts.get(childA).id])
  for (const item of contexts.values()) {
    const copied = after.find((entry) => entry.header.id === item.id)
    assert.ok(copied, 'copied child is persisted: ' + item.id)
    assert.equal(basename(join(copied.logPath, '..')), item.id)
    assert.equal(copied.header.parentSession, created.id)
    assert.equal(copied.header.origin, 'subagent')
    assert.equal(copied.header.delegationDepth, 1)
    assert.equal(copied.header.cwd, ws)
    const body = copied.events.map((event) => JSON.stringify(event)).join('\n')
    assert.equal(body.includes(item.sourceId), false)
    assert.ok(body.includes(item.id))
    assert.equal(copied.events[0].type, 'subagent/descriptor')
  }
  const listed = await host.call('list', {})
  for (const item of contexts.values()) {
    const row = listed.json.sessions.find((session) => session.id === item.id)
    assert.ok(row, 'copied child listed: ' + item.id)
    assert.equal(row.subagent, true)
    assert.equal(row.parentSessionId, created.id)
    assert.equal(row.parentExists, true)
  }
  for (const [id, buffer] of beforeBuffers) {
    const current = after.find((entry) => entry.header.id === id)
    assert.ok(current, 'original remains: ' + id)
    assert.deepEqual(await readFile(current.logPath), buffer, 'original bytes unchanged: ' + id)
  }
})

test('host merge: keeps an orphan catalog reference without blocking the merge', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-subagent-missing-'))
  const ws = join(root, 'ws-main')
  await mkdir(ws, { recursive: true })
  const host = makeHost(root, [ws])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const targetId = 'session-subagent-orphan-target'
  const sourceId = 'session-subagent-orphan-source'
  const target = buildSession(targetId, { title: '目录存在且日志缺失', cwd: ws, createdAt: 2_000_000 })
  target.events.push({ type: 'subagent/catalog', seq: target.events.length, time: 2_000_100, data: { version: 3, childId: '33333333-3333-4333-8333-333333333333', childCreatedAt: 1_500_003, mode: 'continuable', label: '缺失子代理', name: 'missing-worker' } })
  const source = buildSession(sourceId, { title: '来源', cwd: ws, createdAt: 1_000_000 })
  await writeSession(root, target)
  await writeSession(root, source)
  const before = await host.listLogs()
  const merged = await host.call('merge', { sourceIds: [sourceId], targetId, order: [sourceId, targetId], preset: 'standard', keepOriginals: true, targetPath: ws })
  assert.equal(merged.status, 200, JSON.stringify(merged.json))
  assert.equal(merged.json.ok, true)
  assert.equal(merged.json.subagents.copied, 0)
  assert.deepEqual(merged.json.subagents.unresolved, ['33333333-3333-4333-8333-333333333333'])
  assert.equal(merged.json.warnings.filter((warning) => warning.includes('subagent catalog entries have no persisted child log')).length, 1)
  const after = await host.listLogs()
  assert.equal(after.length, before.length + 1)
  for (const entry of before) assert.equal(after.find((e) => e.logPath === entry.logPath)?.sizeBytes, entry.sizeBytes)
  const parent = after.find((entry) => entry.header.id === merged.json.session.id)
  assert.ok(parent)
  assert.deepEqual(parent.events.filter((event) => event.type === 'subagent/catalog').map((event) => event.data.childId), ['33333333-3333-4333-8333-333333333333'])
})

test('host merge: picks and accounts the result by workspace id when directories are shared or multiple', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-merge-workspace-id-'))
  const shared = join(root, 'shared')
  const added = join(root, 'added')
  await mkdir(shared, { recursive: true })
  await mkdir(added, { recursive: true })
  const canonicalShared = await realpath(shared)
  const canonicalAdded = await realpath(added)
  const host = makeHost(root, [])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  // DSH 0.4 workspace entities own directories through an environment and
  // account sessions durably. Build a registry with two workspaces sharing
  // the same main directory and a third that owns both shared and added.
  const environments = new Map()
  host.registry.environments = {
    get(id) { return environments.get(id) },
    mainDirectory(id) {
      const environment = environments.get(id)
      return environment && environment.resources[0] ? environment.resources[0].path : undefined
    },
  }
  const addWorkspace = (id, title, dirs) => {
    const environmentId = 'env-' + id
    environments.set(environmentId, {
      resources: dirs.map(path => ({ kind: 'dir', path })),
      async setResources(resources) { this.resources = resources },
    })
    const entity = {
      id,
      title,
      defaultEnvironmentId: environmentId,
      sessionIds: [],
      accounts(sessionId) { return this.sessionIds.includes(sessionId) },
      async attachSession(sessionId) { if (!this.sessionIds.includes(sessionId)) this.sessionIds.push(sessionId) },
      async detachSession(sessionId) { this.sessionIds = this.sessionIds.filter(value => value !== sessionId) },
    }
    host.registry.entities.set(id, entity)
    return entity
  }
  const defaultWorkspace = addWorkspace('ws-shared-default', 'Default', [shared])
  const educationWorkspace = addWorkspace('ws-shared-education', 'Education', [shared])
  const multiWorkspace = addWorkspace('ws-multi', 'Multi', [shared, added])
  defaultWorkspace.sessionIds.push('session-shared-a', 'session-shared-b')
  await writeSession(root, buildSession('session-shared-a', { title: '共享目录目标', cwd: shared }))
  await writeSession(root, buildSession('session-shared-b', { title: '共享目录来源', cwd: shared }))

  const options = await host.call('merge/options', {})
  assert.equal(options.status, 200, JSON.stringify(options.json))
  assert.deepEqual(options.json.workspaces.map(row => [row.id, row.title, row.path]), [
    ['ws-shared-default', 'Default', shared],
    ['ws-shared-education', 'Education', shared],
    ['ws-multi', 'Multi', shared],
  ], 'every workspace stays separately addressable by id even when paths are identical')
  assert.equal(options.json.sessions.find(row => row.id === 'session-shared-a').workspaceId, defaultWorkspace.id)

  const base = { sourceIds: ['session-shared-b'], targetId: 'session-shared-a', preset: 'standard', keepOriginals: true }
  const beforeLogs = (await host.listLogs()).length
  const toEducation = await host.call('merge', { ...base, targetPath: shared, targetWorkspaceId: educationWorkspace.id })
  assert.equal(toEducation.status, 200, JSON.stringify(toEducation.json))
  const firstId = toEducation.json.session.id
  assert.equal(toEducation.json.session.workspaceId, educationWorkspace.id)
  assert.equal(toEducation.json.session.cwd, canonicalShared)
  assert.ok(educationWorkspace.sessionIds.includes(firstId), 'durable account goes to the explicitly selected workspace')
  assert.ok(!defaultWorkspace.sessionIds.includes(firstId), 'the other workspace sharing the directory is not charged')
  assert.ok(!multiWorkspace.sessionIds.includes(firstId))
  assert.equal((await host.listLogs()).length, beforeLogs + 1)
  const educationListed = await host.call('list', {})
  assert.equal(educationListed.json.sessions.find(row => row.id === firstId).workspaceId, educationWorkspace.id, 'listing resolves the merged conversation through durable membership, not the first shared path')

  const ambiguous = await host.call('merge', { ...base, targetPath: shared })
  assert.equal(ambiguous.status, 409, JSON.stringify(ambiguous.json))
  assert.equal(ambiguous.json.error.code, 'target-ambiguous')
  assert.equal((await host.listLogs()).length, beforeLogs + 1, 'an ambiguous legacy path writes nothing')
  assert.ok(!defaultWorkspace.sessionIds.includes(ambiguous.json.session?.id))

  const notMember = await host.call('merge', { ...base, targetPath: added, targetWorkspaceId: defaultWorkspace.id })
  assert.equal(notMember.status, 400, JSON.stringify(notMember.json))
  assert.equal(notMember.json.error.code, 'target-invalid')
  assert.equal((await host.listLogs()).length, beforeLogs + 1, 'a directory outside the selected workspace writes nothing')

  const unknown = await host.call('merge', { ...base, targetPath: shared, targetWorkspaceId: 'ws-does-not-exist' })
  assert.equal(unknown.status, 400, JSON.stringify(unknown.json))
  assert.equal(unknown.json.error.code, 'target-invalid')

  const toAdded = await host.call('merge', { ...base, targetPath: added, targetWorkspaceId: multiWorkspace.id })
  assert.equal(toAdded.status, 200, JSON.stringify(toAdded.json))
  const secondId = toAdded.json.session.id
  assert.equal(toAdded.json.session.workspaceId, multiWorkspace.id)
  assert.equal(toAdded.json.session.cwd, canonicalAdded, 'the selected added directory becomes the merged session cwd')
  assert.ok(multiWorkspace.sessionIds.includes(secondId))
  assert.ok(!defaultWorkspace.sessionIds.includes(secondId))
  const addedLog = (await host.listLogs()).find(entry => entry.header.id === secondId)
  assert.ok(addedLog)
  assert.equal(addedLog.header.cwd, canonicalAdded)
  assert.equal(addedLog.bucket, projectKey(canonicalAdded))
})
