import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  __hostTestInternals,
  apply,
  decodeLog,
  encodeLog,
  encodeSegment,
  launchReveal,
  projectKey,
  revealBackupArchiveFile,
  revealCommand,
  revealSessionFile,
  sessionLogName,
} from '../lib/host.js'
import { writeArchive } from '../lib/archive.js'
import { workspaceKey } from '../lib/preferences.js'
import { indexFile, preferencesFile, readPendingPreferences, readPreferences, readPreferencesMirror, stateFile } from '../lib/sync.js'

const LOG_NAME = sessionLogName(4, 'zstd')

async function writeSession(root, header, body = '{"type":"event"}\n') {
  const cwd = typeof header.cwd === 'string' && header.cwd.length > 0 ? header.cwd : 'C:\\orphan-bucket'
  const dir = join(root, 'sessions', projectKey(cwd), encodeSegment(header.id))
  await mkdir(dir, { recursive: true })
  const logPath = join(dir, LOG_NAME)
  await writeFile(logPath, encodeLog(JSON.stringify(header) + '\n' + body, true))
  return logPath
}

async function listLogs(root) {
  const out = []
  const sessionsRoot = join(root, 'sessions')
  let projects = []
  try { projects = await readdir(sessionsRoot, { withFileTypes: true }) } catch { return out }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    let dirs = []
    try { dirs = await readdir(join(sessionsRoot, project.name), { withFileTypes: true }) } catch { continue }
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue
      const directory = join(sessionsRoot, project.name, dir.name)
      for (const name of await readdir(directory)) {
        if (!/^session(?:\.v[0-9]+)?\.jsonl(?:\.zstd)?$/.test(name)) continue
        const logPath = join(directory, name)
        const raw = await readFile(logPath)
        const text = decodeLog(raw, name.endsWith('.zstd'))
        const header = JSON.parse(text.slice(0, text.indexOf('\n')))
        out.push({ header, logPath, sizeBytes: raw.length })
      }
    }
  }
  return out
}

function makeEntity(registry, path) {
  const entity = {
    id: 'ws-' + registry.nextId++,
    title: basename(path),
    path,
    sessionIds: [],
    async attachSession(id) {
      if (!this.sessionIds.includes(id)) this.sessionIds.push(id)
    },
    async detachSession(id) {
      this.sessionIds = this.sessionIds.filter(value => value !== id)
    },
  }
  registry.entities.set(entity.id, entity)
  return entity
}

function makeHost(root, workspacePaths) {
  process.env.DSH_HOME = root
  const services = {}
  const routes = new Map()
  const registry = {
    nextId: 1,
    entities: new Map(),
    headers: new Map(),
    sessionPaths: new Map(),
    archivedSessionIds: [],
    pinnedSessionIds: [],
    pinFailuresRemaining: 0,
    pinAlwaysFails: false,
    get(value) {
      if (this.entities.has(value)) return this.entities.get(value)
      for (const entity of this.entities.values()) if (entity.path === value) return entity
      return undefined
    },
    async resolveByPath(path) {
      for (const entity of this.entities.values()) if (entity.path === path) return entity
      return undefined
    },
    async create(path) { return makeEntity(this, path) },
    async archiveSession(id) {
      if (!this.archivedSessionIds.includes(id)) this.archivedSessionIds.push(id)
    },
    async unarchiveSession(id) {
      this.archivedSessionIds = this.archivedSessionIds.filter(value => value !== id)
    },
    async pinSession(id) {
      if (this.pinAlwaysFails) throw new Error('simulated pin refusal')
      if (this.pinFailuresRemaining > 0) {
        this.pinFailuresRemaining -= 1
        throw new Error('session is not indexed yet')
      }
      if (!this.pinnedSessionIds.includes(id)) this.pinnedSessionIds = [id, ...this.pinnedSessionIds]
    },
    async unpinSession(id) {
      this.pinnedSessionIds = this.pinnedSessionIds.filter(value => value !== id)
    },
  }
  for (const path of workspacePaths) makeEntity(registry, path)
  services.workspaceRegistry = registry
  const running = new Set()
  services.agents = { get(id) { return running.has(id) ? { status: 'running' } : undefined } }
  services.sessionPersistence = {
    root: join(root, 'sessions'),
    config: { compression: 'zstd' },
    async list() {
      return (await listLogs(root)).map(entry => ({
        header: entry.header,
        sizeBytes: entry.sizeBytes,
        revision: 1,
        formatStatus: 'ok',
      }))
    },
    async stat(id) {
      for (const entry of await listLogs(root)) {
        if (entry.header.id === id) {
          return { header: entry.header, location: { kind: 'jsonl', path: entry.logPath }, sizeBytes: entry.sizeBytes, revision: 1 }
        }
      }
      throw new Error('session not found')
    },
  }
  const cacheRecords = new Map()
  const cacheTable = {
    keys() { return cacheRecords.keys() },
    entries() { return cacheRecords.entries() },
    get(id) { return cacheRecords.get(id) },
    get size() { return cacheRecords.size },
    async put(id, value) { cacheRecords.set(id, value) },
    async delete(id) { return cacheRecords.delete(id) },
    async deleteMany(ids) {
      let removed = 0
      for (const id of ids) if (cacheRecords.delete(id)) removed += 1
      return removed
    },
  }
  services.sessionProjectionCache = {
    table: cacheTable,
    recordFor(id) { return cacheRecords.get(id) },
    async put(id, identity, rows) {
      cacheRecords.set(id, { identity, rows })
      const dir = join(root, 'storages', 'session_projcache', 'sessions')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, `${id}.json`), JSON.stringify({ version: 7, record: { identity, rows } }))
    },
  }
  services.sessionData = {
    async open(id) {
      const entry = (await listLogs(root)).find(candidate => candidate.header.id === id)
      if (!entry) throw new Error('session not found')
      return {
        header: entry.header,
        inheritedEventCount: 0,
        getStates() {
          return {
            asOfSeq: 0,
            states: { title: { value: 'title-' + id } },
            meta: { title: { stateVersion: 1, seq: 0 } },
          }
        },
      }
    },
  }
  const ctx = {
    effect(fn) { fn() },
    connection: { fetch: { register(definition) { routes.set(definition.path, definition) } } },
    logger: { warn() {} },
    get(key) { return services[key] },
  }
  apply(ctx)
  async function call(name, body, query = '') {
    const definition = routes.get('/api/session-manager-enhanced/' + name)
    assert.ok(definition, 'route registered: ' + name)
    const init = { method: 'POST' }
    if (body !== undefined) {
      if (body instanceof Uint8Array) {
        init.body = body
      } else {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(body)
      }
    }
    const response = await definition.fetch(new Request('http://localhost' + definition.path + query, init))
    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      return { status: response.status, json: await response.json(), response }
    }
    return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()), response }
  }
  return { root, registry, routes, services, running, cacheRecords, ctx, call, listLogs: () => listLogs(root) }
}

// Add the workspace v3/environment surface a DSH 0.4 registry exposes on top of
// the legacy stand-in: durable membership through accounts(id), a default
// environment per workspace and directory resources.
function makeModernHost(root, workspacePaths) {
  const host = makeHost(root, workspacePaths)
  const resources = new Map()
  const normalize = value => {
    const text = String(value || '').replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? text.toLowerCase() : text
  }
  const baseCreate = host.registry.create.bind(host.registry)
  for (const entity of host.registry.entities.values()) {
    const environmentId = 'env-' + entity.id
    entity.defaultEnvironmentId = environmentId
    entity.accounts = function (id) { return this.sessionIds.includes(id) }
    entity.setTitle = async function (title) { this.title = title }
    resources.set(environmentId, [{ kind: 'dir', path: entity.path }])
  }
  host.registry.environments = {
    get(id) { return resources.has(id) ? { id, resources: resources.get(id) } : undefined },
    mainDirectory(id) { const list = resources.get(id); return list && list[0] ? list[0].path : undefined },
    async setResources(id, value) { resources.set(id, value) },
  }
  // Match the real DSH 0.4 registry: create returns the first workspace whose
  // MAIN directory already equals the requested canonical directory, ignoring
  // the new title. Extra directories may be shared with other workspaces.
  host.registry.create = async function (path, title) {
    let canonical
    try { canonical = await realpath(path) } catch { canonical = path }
    for (const existing of host.registry.entities.values()) {
      const list = resources.get(existing.defaultEnvironmentId)
      const main = list && list[0] ? list[0].path : existing.path
      if (normalize(main) === normalize(canonical)) return existing
    }
    const entity = await baseCreate(canonical)
    if (typeof title === 'string' && title.length > 0) entity.title = title
    const environmentId = 'env-' + entity.id
    entity.defaultEnvironmentId = environmentId
    entity.accounts = function (id) { return this.sessionIds.includes(id) }
    entity.setTitle = async function (value) { this.title = value }
    resources.set(environmentId, [{ kind: 'dir', path: canonical }])
    return entity
  }
  host.registry.delete = async function (id) {
    const entity = host.registry.entities.get(id)
    if (!entity) return false
    host.registry.entities.delete(id)
    if (entity.defaultEnvironmentId) resources.delete(entity.defaultEnvironmentId)
    return true
  }
  return host
}

function eventLines(events) {
  return events.map(event => JSON.stringify(event)).join('\n') + '\n'
}

function subagentEvents(label, text, extra = []) {
  return eventLines([
    { type: 'subagent/descriptor', seq: 0, time: 1797000000100, data: { version: 3, mode: 'continuable', provider: 'stub-subagent', label } },
    { type: 'user/message', seq: 1, time: 1797000000101, data: { text } },
    ...extra,
  ])
}

test('host routes move, archive, export, import and delete real logs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-routes-'))
  const workspaceA = join(root, 'workspace-a')
  const workspaceB = join(root, 'workspace-b')
  await mkdir(workspaceA, { recursive: true })
  await mkdir(workspaceB, { recursive: true })
  const host = makeHost(root, [workspaceA, workspaceB])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  await writeSession(root, { id: 's-one', version: 4, cwd: workspaceA, createdAt: 1, title: 'One' })
  await writeSession(root, { id: 's-two', version: 4, createdAt: 2 })
  // s-three sits in B's bucket without a cwd or a registry membership.
  await writeSession(root, { id: 's-three', version: 4, cwd: workspaceB, createdAt: 3 })
  const entityA = host.registry.get(workspaceA)
  const entityB = host.registry.get(workspaceB)
  entityA.sessionIds.push('s-one')

  const listed = await host.call('list', {})
  assert.equal(listed.status, 200)
  assert.equal(listed.json.sessions.length, 3)
  const byId = new Map(listed.json.sessions.map(session => [session.id, session]))
  assert.equal(byId.get('s-one').workspaceId, entityA.id)
  assert.equal(byId.get('s-two').cwd, null)
  assert.equal(byId.get('s-two').workspaceId, undefined)

  // Move a normal session to B.
  const moved = await host.call('move', { ids: ['s-one'], targetPath: workspaceB })
  assert.equal(moved.status, 200)
  assert.equal(moved.json.results[0].ok, true)
  assert.equal(moved.json.results[0].value.to, workspaceB)
  const afterMove = await host.listLogs()
  const oneLog = afterMove.find(entry => entry.header.id === 's-one')
  assert.equal(oneLog.header.cwd, workspaceB)
  assert.ok(oneLog.logPath.includes(projectKey(workspaceB)))
  assert.ok(entityB.sessionIds.includes('s-one'))
  assert.ok(!entityA.sessionIds.includes('s-one'))

  // A session without cwd can be moved too.
  const orphanMove = await host.call('move', { ids: ['s-two'], targetPath: workspaceB })
  assert.equal(orphanMove.json.results[0].ok, true)
  const twoLog = (await host.listLogs()).find(entry => entry.header.id === 's-two')
  assert.equal(twoLog.header.cwd, workspaceB)
  assert.ok(entityB.sessionIds.includes('s-two'))

  // Moving again reports already-in-workspace instead of silently succeeding.
  const again = await host.call('move', { ids: ['s-one'], targetPath: workspaceB })
  assert.equal(again.json.results[0].ok, false)
  assert.equal(again.json.results[0].error.code, 'already-in-workspace')

  // A session already in the target bucket but missing cwd gets its header repaired.
  const sameBucket = await host.call('move', { ids: ['s-three'], targetPath: workspaceB })
  assert.equal(sameBucket.json.results[0].ok, true)
  const threeLog = (await host.listLogs()).find(entry => entry.header.id === 's-three')
  assert.equal(threeLog.header.cwd, workspaceB)
  assert.ok(entityB.sessionIds.includes('s-three'))

  // Archive and unarchive.
  const archived = await host.call('archive', { ids: ['s-one'], archived: true })
  assert.equal(archived.json.results[0].ok, true)
  assert.deepEqual(archived.json.archivedSessionIds, ['s-one'])
  assert.equal((await host.call('list', {})).json.sessions.find(s => s.id === 's-one').archived, true)
  const unarchived = await host.call('archive', { ids: ['s-one'], archived: false })
  assert.equal(unarchived.json.results[0].ok, true)
  assert.deepEqual(unarchived.json.archivedSessionIds, [])

  // Export s-one, then import it back into A under a fresh id.
  const exported = await host.call('export', { ids: ['s-one'], format: 'zip' })
  assert.equal(exported.status, 200)
  assert.ok(exported.bytes.length > 0)
  const imported = await host.call('import', exported.bytes, '?targetPath=' + encodeURIComponent(workspaceA))
  assert.equal(imported.status, 200)
  assert.equal(imported.json.ok, true)
  assert.equal(imported.json.sessions.length, 1)
  const importedId = imported.json.sessions[0].sessionId
  assert.notEqual(importedId, 's-one')
  // The legacy id gets the required prefix instead of a bare random UUID.
  assert.equal(importedId, 'session-s-one')
  const importedLog = (await host.listLogs()).find(entry => entry.header.id === importedId)
  assert.ok(importedLog, 'imported log exists')
  assert.equal(importedLog.header.cwd, workspaceA)
  assert.ok(entityA.sessionIds.includes(importedId))

  // Delete the imported session: log gone, registry membership gone.
  const deleted = await host.call('delete', { ids: [importedId] })
  assert.equal(deleted.json.results[0].ok, true)
  assert.equal((await host.listLogs()).some(entry => entry.header.id === importedId), false)
  assert.ok(!entityA.sessionIds.includes(importedId))

  // Running sessions are refused by move, archive and delete.
  host.running.add('s-one')
  const busyMove = await host.call('move', { ids: ['s-one'], targetPath: workspaceA })
  assert.equal(busyMove.json.results[0].error.code, 'session-running')
  const busyArchive = await host.call('archive', { ids: ['s-one'], archived: true })
  assert.equal(busyArchive.json.results[0].error.code, 'session-running')
  const busyDelete = await host.call('delete', { ids: ['s-one'] })
  assert.equal(busyDelete.json.results[0].error.code, 'session-running')
  host.running.delete('s-one')

  // Bad destinations are rejected with a client error, not a crash.
  const missing = await host.call('move', { ids: ['s-one'], targetPath: join(root, 'nope') })
  assert.equal(missing.status, 404)
  assert.equal(missing.json.error.code, 'target-not-exists')
})

test('host move detaches the old workspace when its sessionIds getter is path-filtered (issue #2)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-issue2-'))
  const workspaceA = join(root, 'workspace-a')
  const workspaceB = join(root, 'workspace-b')
  const workspaceC = join(root, 'workspace-c')
  for (const path of [workspaceA, workspaceB, workspaceC]) await mkdir(path, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const canonicalB = await realpath(workspaceB)
  const canonicalC = await realpath(workspaceC)
  const host = makeHost(root, [canonicalA, canonicalB, canonicalC])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const sessionId = 'session-11111111-1111-4111-8111-111111111111'
  await writeSession(root, { type: 'session', version: 4, id: sessionId, cwd: canonicalA, createdAt: 1, isSeeded: false, delegationDepth: 0 })

  const entityA = host.registry.get(canonicalA)
  const entityB = host.registry.get(canonicalB)
  const entityC = host.registry.get(canonicalC)
  const calls = { attach: [], detach: [] }
  for (const entity of [entityA, entityB, entityC]) {
    // DSH WorkspaceEntity keeps persisted membership in `record` and exposes a
    // getter filtered by sessionPaths (candidateMatches). The old plugin used
    // that getter to decide whether to detach, which skipped the old workspace
    // once sessionPaths already pointed at the destination.
    entity.record = { path: entity.path, sessionIds: entity === entityA ? [sessionId] : [] }
    Object.defineProperty(entity, 'sessionIds', {
      configurable: true,
      get() { return this.record.sessionIds.filter(id => host.registry.sessionPaths.get(id) === this.record.path) },
    })
    entity.attachSession = async function attachSession(id) {
      calls.attach.push({ workspace: this.id, id })
      if (!this.record.sessionIds.includes(id)) this.record.sessionIds = [...this.record.sessionIds, id]
    }
    entity.detachSession = async function detachSession(id) {
      calls.detach.push({ workspace: this.id, id })
      if (this.record.sessionIds.includes(id)) this.record.sessionIds = this.record.sessionIds.filter(value => value !== id)
    }
  }
  host.registry.sessionPaths.set(sessionId, canonicalA)
  assert.deepEqual(entityA.sessionIds, [sessionId])

  const moved = await host.call('move', { ids: [sessionId], targetPath: canonicalB })
  assert.equal(moved.status, 200)
  const result = moved.json.results[0]
  assert.equal(result.ok, true)
  assert.equal(result.value.warnings, undefined)
  assert.equal(result.value.to, canonicalB)
  // The persisted records must account the session only in the destination.
  assert.deepEqual(entityA.record.sessionIds, [])
  assert.deepEqual(entityB.record.sessionIds, [sessionId])
  assert.deepEqual(entityC.record.sessionIds, [])
  assert.deepEqual(entityA.sessionIds, [])
  assert.deepEqual(entityB.sessionIds, [sessionId])
  assert.equal(host.registry.sessionPaths.get(sessionId), canonicalB)
  // Every non-target workspace receives the idempotent detach call.
  assert.ok(calls.attach.some(call => call.workspace === entityB.id && call.id === sessionId))
  assert.ok(calls.detach.some(call => call.workspace === entityA.id && call.id === sessionId))
  assert.ok(calls.detach.some(call => call.workspace === entityC.id && call.id === sessionId))
  // Simulate DSH WorkspaceRegistry.validateStoredState's duplicate-accounting check.
  const owners = new Map()
  for (const entity of [entityA, entityB, entityC]) {
    for (const id of entity.record.sessionIds) owners.set(id, [...(owners.get(id) || []), entity.id])
  }
  assert.deepEqual(owners.get(sessionId), [entityB.id])

  const log = (await host.listLogs()).find(entry => entry.header.id === sessionId)
  assert.equal(log.header.cwd, canonicalB)
  assert.ok(log.logPath.includes(projectKey(canonicalB)))
  const again = await host.call('move', { ids: [sessionId], targetPath: canonicalB })
  assert.equal(again.json.results[0].ok, false)
  assert.equal(again.json.results[0].error.code, 'already-in-workspace')
})

test('host reveals only the real located session log with platform-native file manager commands', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-reveal-'))
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const host = makeHost(root, [workspace])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const id = 'session-reveal'
  const logPath = await writeSession(root, { id, version: 4, cwd: workspace, createdAt: 10, title: 'Reveal me' })

  assert.deepEqual(revealCommand(logPath, 'win32'), { command: 'explorer.exe', args: ['/select,', logPath] })
  assert.deepEqual(revealCommand(logPath, 'darwin'), { command: 'open', args: ['-R', logPath] })
  assert.deepEqual(revealCommand(logPath, 'linux'), { command: 'xdg-open', args: [dirname(logPath)] })

  const launched = []
  const fakeSpawn = (command, args, options) => {
    const child = new EventEmitter()
    child.unrefCalls = 0
    child.unref = () => { child.unrefCalls += 1 }
    launched.push({ command, args, options, child })
    setImmediate(() => child.emit('spawn'))
    return child
  }
  const result = await revealSessionFile(host.ctx, { id, path: 'C:\\Windows\\System32\\calc.exe' }, { platform: 'win32', spawnImpl: fakeSpawn })
  assert.equal(result.ok, true)
  assert.equal(result.revealed, true)
  assert.equal(result.file, basename(logPath))
  assert.equal(result.directory, dirname(logPath))
  assert.equal(launched.length, 1)
  assert.equal(launched[0].command, 'explorer.exe')
  assert.deepEqual(launched[0].args, ['/select,', logPath], 'request-supplied paths are ignored')
  assert.equal(launched[0].options.detached, true)
  assert.equal(launched[0].options.stdio, 'ignore')
  assert.equal(launched[0].child.unrefCalls, 1)

  await assert.rejects(
    revealSessionFile(host.ctx, { id }, { platform: 'win32', spawnImpl: () => { throw new Error('no launcher') } }),
    error => error.code === 'reveal-failed' && /no launcher/.test(error.message),
  )
  await assert.rejects(
    launchReveal(logPath, { platform: 'win32', spawnImpl: (command, args, options) => {
      const child = new EventEmitter()
      child.unref = () => {}
      setImmediate(() => child.emit('error', new Error('access denied')))
      return child
    } }),
    error => error.code === 'reveal-failed' && /access denied/.test(error.message),
  )
  await assert.rejects(revealSessionFile(host.ctx, {}), error => error.code === 'session-id-required')
  const missingId = await host.call('reveal', {})
  assert.equal(missingId.status, 400)
  assert.equal(missingId.json.error.code, 'session-id-required')
  assert.equal(host.routes.has('/api/session-manager-enhanced/reveal'), true)
  await assert.rejects(revealSessionFile(host.ctx, { id: 'session-unknown' }), error => error.code === 'session-not-found')
  await rm(logPath)
  await assert.rejects(revealSessionFile(host.ctx, { id }, { platform: 'win32', spawnImpl: fakeSpawn }), error => error.code === 'session-not-found')
  assert.equal(launched.length, 1, 'no launcher is started for an invalid or missing log')
})

test('host reveals only the configured backup archive of a pending locally-deleted main session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-sync-reveal-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const repo = join(root, 'backup')
  const home = join(root, 'dsh-home')
  await mkdir(home, { recursive: true })
  const host = makeHost(root, [root])
  const id = 'session-pending-main'
  const child = 'session-pending-child'
  const archiveRel = 'workspaces/ws-1/sessions/' + encodeSegment(id) + '.zip'
  const archive = join(repo, ...archiveRel.split('/'))
  await mkdir(dirname(archive), { recursive: true })
  await writeFile(archive, 'zip bytes')
  const index = {
    schema: 1,
    updatedAt: '2027-01-01T00:00:00.000Z',
    sessions: {
      [id]: { archivePath: archiveRel, title: '待确认主会话', subagent: false },
      [child]: { archivePath: 'workspaces/ws-1/sessions/' + encodeSegment(child) + '.zip', title: '子智能体上下文', subagent: true },
    },
  }
  await mkdir(dirname(indexFile(repo, 'git')), { recursive: true })
  await writeFile(indexFile(repo, 'git'), JSON.stringify(index))
  const env = { ...process.env, DSH_HOME: home }
  const state = {
    schema: 1,
    sessions: {
      [id]: { hash: 'a', remoteHash: 'a', archived: false, deleted: true, archivePath: archiveRel },
      [child]: { hash: 'b', remoteHash: 'b', archived: false, deleted: true, archivePath: 'workspaces/ws-1/sessions/' + encodeSegment(child) + '.zip' },
    },
  }
  await mkdir(dirname(stateFile(repo, env)), { recursive: true })
  await writeFile(stateFile(repo, env), JSON.stringify(state))
  const config = { provider: 'git', localDir: repo }
  const launched = []
  const fakeSpawn = (command, args, options) => {
    const spawned = new EventEmitter()
    spawned.unref = () => {}
    launched.push({ command, args, options })
    setImmediate(() => spawned.emit('spawn'))
    return spawned
  }
  const options = { config, env, platform: 'win32', spawnImpl: fakeSpawn }
  const result = await revealBackupArchiveFile({ id, path: 'C:\\Windows\\System32\\calc.exe' }, options)
  assert.equal(result.ok, true)
  assert.equal(result.revealed, true)
  assert.equal(result.provider, 'git')
  assert.equal(result.sessionId, id)
  assert.equal(result.file, basename(archive))
  assert.equal(result.directory, dirname(archive))
  assert.equal(launched.length, 1)
  assert.equal(launched[0].command, 'explorer.exe')
  assert.deepEqual(launched[0].args, ['/select,', archive], 'the archive comes only from the configured backup index, never from the request path')
  await assert.rejects(revealBackupArchiveFile({}, options), error => error.code === 'session-id-required')
  await assert.rejects(revealBackupArchiveFile({ id: child }, options), error => error.code === 'pending-deletion-not-found', 'subagent contexts cannot be revealed as main-session archives')
  await assert.rejects(revealBackupArchiveFile({ id: 'session-not-pending' }, options), error => error.code === 'pending-deletion-not-found')
  assert.equal(launched.length, 1, 'rejected ids never start a file manager')
  await rm(archive, { force: true })
  await assert.rejects(revealBackupArchiveFile({ id }, options), error => error.code === 'archive-missing')
  await assert.rejects(revealBackupArchiveFile({ id: child }, { ...options, config: null }), error => error.code === 'sync-not-configured')
  assert.equal(host.routes.has('/api/session-manager-enhanced/sync/reveal'), true, 'the sync archive reveal route is registered separately from session-log reveal')
})

function conversationEvents(startAt, count, label = '') {
  const events = []
  let seq = startAt
  for (let turn = 0; turn < count; turn += 1) {
    events.push(
      { type: 'turn/start', seq: seq++, time: 1799000000000 + seq, data: { turn } },
      { type: 'step/start', seq: seq++, time: 1799000000000 + seq, data: { turn, step: 1 } },
      { type: 'user/message', seq: seq++, time: 1799000000000 + seq, data: { role: 'user', source: { kind: 'user' }, id: 'user-' + turn, content: [{ type: 'text', text: label + ' question ' + turn }] } },
      { type: 'assistant/message', seq: seq++, time: 1799000000000 + seq, data: { turn, step: 1, message: { role: 'assistant', source: { kind: 'model' }, id: 'assistant-' + turn, content: [{ type: 'reasoning', text: 'hidden reasoning' }, { type: 'text', text: label + ' FINAL ' + turn }] } } },
      { type: 'step/end', seq: seq++, time: 1799000000000 + seq, data: { turn, step: 1 } },
      { type: 'turn/end', seq: seq++, time: 1799000000000 + seq, data: { turn, reason: { kind: 'completed' } } },
      { type: 'session/title', seq: seq++, time: 1799000000000 + seq, data: { title: label + ' title ' + turn, source: 'model' } },
    )
  }
  return events
}

test('archived preview is read-only and undo restores the previous assistant final output with backups and safety gates', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-conversation-'))
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const host = makeHost(root, [workspace])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const archivedId = 'session-undo-archived'
  const archivedHeader = { id: archivedId, version: 4, cwd: workspace, createdAt: 100 }
  const archivedEvents = [...conversationEvents(0, 2, 'ARCHIVED')]
  const archivedBody = archivedEvents.map(event => JSON.stringify(event)).join('\n') + '\n'
  const archivedLog = await writeSession(root, archivedHeader, archivedBody)
  host.registry.archivedSessionIds.push(archivedId)
  const originalRaw = await readFile(archivedLog)
  const beforeEntries = await readdir(dirname(archivedLog))

  const preview = await host.call('preview', { id: archivedId })
  assert.equal(preview.status, 200)
  assert.equal(preview.json.preview.readOnly, true)
  assert.equal(preview.json.session.archived, true)
  assert.deepEqual(preview.json.preview.items.map(item => item.kind), ['user', 'assistant', 'user', 'assistant'])
  assert.equal(preview.json.preview.items[1].text, 'ARCHIVED FINAL 0')
  assert.equal(preview.json.preview.items[3].text, 'ARCHIVED FINAL 1')
  assert.ok(!JSON.stringify(preview.json).includes('hidden reasoning'))
  assert.ok((await readFile(archivedLog)).equals(originalRaw), 'preview must not modify the log bytes')
  assert.deepEqual(await readdir(dirname(archivedLog)), beforeEntries, 'preview creates no files')
  assert.ok(host.registry.archivedSessionIds.includes(archivedId), 'preview never unarchives')
  const listedBeforeUndo = await host.call('list', {})
  const undoableRow = listedBeforeUndo.json.sessions.find(row => row.id === archivedId)
  assert.equal(undoableRow.undoAvailable, true, 'a two-turn session with a completed previous answer is exposed as undoable')
  assert.equal(undoableRow.undoTargetTurn, 0)

  const noConfirm = await host.call('undo', { id: archivedId })
  assert.equal(noConfirm.status, 400)
  assert.equal(noConfirm.json.error.code, 'undo-confirm-required')
  assert.ok((await readFile(archivedLog)).equals(originalRaw))

  // A held idle session is planned for display but cannot be rewritten.
  host.services.sessions = { get(id) { return id === archivedId ? { held: true } : undefined } }
  const heldPlan = await host.call('undo', { id: archivedId, dryRun: true })
  assert.equal(heldPlan.status, 200)
  assert.equal(heldPlan.json.blockedReason, 'session-held')
  const heldAttempt = await host.call('undo', { id: archivedId, confirm: true })
  assert.equal(heldAttempt.status, 409)
  assert.equal(heldAttempt.json.error.code, 'session-held')
  assert.ok((await readFile(archivedLog)).equals(originalRaw))
  delete host.services.sessions

  host.running.add(archivedId)
  const runningPlan = await host.call('undo', { id: archivedId, dryRun: true })
  assert.equal(runningPlan.json.blockedReason, 'session-running')
  const runningAttempt = await host.call('undo', { id: archivedId, confirm: true })
  assert.equal(runningAttempt.status, 409)
  assert.equal(runningAttempt.json.error.code, 'session-running')
  assert.ok((await readFile(archivedLog)).equals(originalRaw))
  host.running.delete(archivedId)

  let announcements = 0
  host.services.sessionController = {
    async resolveAgent(id) {
      announcements += 1
      assert.equal(id, archivedId)
      return { agent: { status: 'idle' } }
    },
  }
  const plan = await host.call('undo', { id: archivedId, dryRun: true })
  assert.equal(plan.status, 200)
  assert.equal(plan.json.dryRun, true)
  assert.equal(plan.json.plan.totalEvents, archivedEvents.length)
  assert.equal(plan.json.plan.keptEvents, 7)
  assert.equal(plan.json.plan.target.turn, 0)
  assert.equal(plan.json.plan.target.excerpt, 'ARCHIVED FINAL 0')
  assert.equal(plan.json.plan.undoneFinal.turn, 1)
  assert.equal(plan.json.plan.undoneFinal.excerpt, 'ARCHIVED FINAL 1')
  assert.ok((await readFile(archivedLog)).equals(originalRaw))

  const undone = await host.call('undo', { id: archivedId, confirm: true })
  assert.equal(undone.status, 200)
  assert.equal(undone.json.dryRun, false)
  assert.equal(undone.json.session.archived, true)
  assert.equal(undone.json.runtimeSession, null)
  assert.equal(announcements, 0, 'archived logs are not resumed into DSH')
  assert.ok(existsSync(undone.json.backupPath))
  assert.ok((await readFile(undone.json.backupPath)).equals(originalRaw), 'backup keeps original compressed bytes')
  const restored = decodeLog(await readFile(archivedLog), true)
  const restoredLines = restored.trim().split('\n')
  assert.equal(restoredLines.length, 8, 'header plus seven retained events')
  assert.equal(JSON.parse(restoredLines[0]).id, archivedId)
  const last = JSON.parse(restoredLines[7])
  assert.equal(last.type, 'session/title')
  assert.equal(last.data.title, 'ARCHIVED title 0')
  assert.ok(host.registry.archivedSessionIds.includes(archivedId), 'undo keeps archived state')
  assert.ok((await readdir(dirname(archivedLog))).some(name => name.includes('.undo-backup-')))
  assert.ok(!(await readdir(dirname(archivedLog))).some(name => name.endsWith('.tmp')), 'atomic temp files are gone')

  const afterPreview = await host.call('preview', { id: archivedId })
  assert.deepEqual(afterPreview.json.preview.items.map(item => item.text), ['ARCHIVED question 0', 'ARCHIVED FINAL 0'])

  const unavailable = await host.call('undo', { id: archivedId, dryRun: true })
  assert.equal(unavailable.status, 409)
  assert.equal(unavailable.json.error.code, 'undo-unavailable')
  const listedAfterUndo = await host.call('list', {})
  const exhaustedRow = listedAfterUndo.json.sessions.find(row => row.id === archivedId)
  assert.equal(exhaustedRow.undoAvailable, false, 'after undoing a two-turn session only one turn remains and the button is hidden')

  // Held idle sessions can be released and undone in one confirmed operation.
  const heldId = 'session-undo-held'
  const heldLog = await writeSession(root, { id: heldId, version: 4, cwd: workspace, createdAt: 220 }, archivedBody)
  host.registry.archivedSessionIds.push(heldId)
  const heldRaw = await readFile(heldLog)
  const originalAgents = host.services.agents
  const originalSessions = host.services.sessions
  const originalReserve = host.services.sessionPersistence.reserveDeletion
  let holdDetached = 0
  let heldWriterActive = true
  const heldSession = { id: heldId, header: { id: heldId, title: 'Held sidebar sample', cwd: workspace } }
  const heldAgent = {
    status: 'idle',
    session: heldSession,
    async dispose() { /* idle agent disposal succeeds */ },
  }
  const heldAgentEntry = { id: heldId, agent: heldAgent }
  const heldSessionEntry = {
    id: heldId,
    session: heldSession,
    detach() {
      holdDetached += 1
      this.store.delete(heldId)
      heldWriterActive = false
    },
  }
  const heldAgents = {
    store: new Map([[heldId, heldAgentEntry]]),
    get(id) { return this.store.get(id)?.agent },
    detachEntered(entry) { this.store.delete(heldId) },
  }
  const heldSessions = {
    store: new Map([[heldId, heldSessionEntry]]),
    get(id) { return this.store.get(id)?.session },
  }
  heldSessionEntry.store = heldSessions.store
  host.services.agents = heldAgents
  host.services.sessions = heldSessions
  const sidebarAnnouncements = []
  host.ctx.emit = (name, payload) => { sidebarAnnouncements.push({ name, payload }) }
  host.services.sessionController = {
    listState: {
      summaryFor(session) {
        assert.equal(session, heldSession, 'the sidebar summary is captured from the attached Session before detaching it')
        return { sessionId: heldId, title: 'Held sidebar sample', running: true, agentAvailable: true, updatedAt: 123 }
      },
    },
  }
  host.services.sessionPersistence.reserveDeletion = async id => {
    if (id === heldId && heldWriterActive) {
      const error = new Error('session is already owned by an active write handle')
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    return { async release() {} }
  }
  const heldDry = await host.call('undo', { id: heldId, dryRun: true })
  assert.equal(heldDry.status, 200)
  assert.equal(heldDry.json.blockedReason, 'session-held')
  assert.equal(heldDry.json.canReleaseHold, true)
  const heldNoRelease = await host.call('undo', { id: heldId, confirm: true })
  assert.equal(heldNoRelease.status, 409)
  assert.equal(heldNoRelease.json.error.code, 'session-held')
  assert.equal(holdDetached, 0)
  assert.ok((await readFile(heldLog)).equals(heldRaw))
  const releasedUndo = await host.call('undo', { id: heldId, confirm: true, releaseHold: true })
  assert.equal(releasedUndo.status, 200)
  assert.equal(holdDetached, 1, 'the live session holder is detached')
  assert.equal(heldSessions.store.size, 0)
  assert.equal(heldAgents.store.size, 0)
  assert.equal(releasedUndo.json.releasedHold.mode, 'dispose')
  assert.equal(releasedUndo.json.session.archived, true)
  assert.equal(releasedUndo.json.runtimeSession, null)
  assert.deepEqual(sidebarAnnouncements, [{
    name: 'api-session/added',
    payload: { sessionId: heldId, title: 'Held sidebar sample', running: false, agentAvailable: false, updatedAt: 123, formatStatus: 'current' },
  }], 'after detach removal, the still-on-disk session is re-announced to the sidebar as cold instead of staying missing until refresh')
  assert.ok((await readFile(heldLog)).equals(heldRaw) === false)
  assert.equal(decodeLog(await readFile(heldLog), true).trim().split('\n').length, 8)
  assert.ok(existsSync(releasedUndo.json.backupPath))
  host.services.agents = originalAgents
  delete host.services.sessions
  delete host.services.sessionController
  delete host.ctx.emit
  if (originalReserve === undefined) delete host.services.sessionPersistence.reserveDeletion
  else host.services.sessionPersistence.reserveDeletion = originalReserve

  // Non-archived idle sessions are announced to DSH after the rewrite.
  const liveId = 'session-undo-live'
  const liveLog = await writeSession(root, { id: liveId, version: 4, cwd: workspace, createdAt: 200 }, archivedBody)
  host.services.sessionController = {
    async resolveAgent(id) {
      announcements += 1
      assert.equal(id, liveId)
      return { agent: { status: 'idle' } }
    },
  }
  const liveUndo = await host.call('undo', { id: liveId, confirm: true })
  assert.equal(liveUndo.status, 200)
  assert.equal(liveUndo.json.session.archived, false)
  assert.deepEqual(liveUndo.json.runtimeSession, { announced: true, live: true })
  assert.equal(announcements, 1)
  assert.equal(decodeLog(await readFile(liveLog), true).trim().split('\n').length, 8)
  assert.ok(existsSync(liveUndo.json.backupPath))

  // Dependent contexts cannot be undone on their own.
  const subagentId = 'session-undo-subagent'
  await writeSession(root, { id: subagentId, version: 4, cwd: workspace, origin: 'subagent', parentSession: liveId, createdAt: 300 }, archivedBody)
  const subagent = await host.call('undo', { id: subagentId, confirm: true })
  assert.equal(subagent.status, 409)
  assert.equal(subagent.json.error.code, 'subagent-context')
})

test('host import normalizes ids and removes subagent markers (issue #1)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-issue1-'))
  const workspaceA = join(root, 'workspace-a')
  const workspaceB = join(root, 'workspace-b')
  for (const path of [workspaceA, workspaceB]) await mkdir(path, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const canonicalB = await realpath(workspaceB)
  const host = makeHost(root, [canonicalA, canonicalB])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const legacyId = randomUUID()
  const parentId = `session-${randomUUID()}`
  const legacyHeader = { type: 'session', version: 4, id: legacyId, cwd: canonicalA, createdAt: 1, isSeeded: false, delegationDepth: 1, origin: 'subagent', parentSession: parentId, agentPreset: 'standard' }
  const legacyEvents = [
    { type: 'job/registered', seq: 0, time: 1, data: { jobId: 'job-1', owner: legacyId, sessionId: legacyId, parentSession: legacyId, request: { sessionId: legacyId }, toolCall: { owner: legacyId } } },
    { type: 'message', seq: 1, time: 2, data: { text: `keep ${legacyId} in message text`, owner: legacyId, source: { sessionId: legacyId }, message: { source: { sessionId: legacyId } } } },
  ].map(event => JSON.stringify(event)).join('\n') + '\n'
  await writeSession(root, legacyHeader, legacyEvents)
  const exported = await host.call('export', { ids: [legacyId], format: 'zip' })
  assert.equal(exported.status, 200)
  // Remove the source so the prefixed id is free and can be observed directly.
  await rm(join(root, 'sessions', projectKey(canonicalA), encodeSegment(legacyId)), { recursive: true, force: true })

  const imported = await host.call('import', exported.bytes, '?targetPath=' + encodeURIComponent(canonicalB))
  assert.equal(imported.status, 200)
  assert.equal(imported.json.ok, true)
  assert.deepEqual(imported.json.warnings, [])
  assert.equal(imported.json.sessions.length, 1)
  const newId = imported.json.sessions[0].sessionId
  assert.equal(newId, 'session-' + legacyId)
  assert.match(newId, /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

  const entry = (await host.listLogs()).find(item => item.header.id === newId)
  assert.ok(entry)
  assert.equal(entry.header.version, 4)
  assert.equal(entry.header.cwd, canonicalB)
  assert.equal(entry.header.delegationDepth, 0)
  assert.equal('origin' in entry.header, false)
  assert.equal('parentSession' in entry.header, false)
  assert.equal(entry.header.agentPreset, 'standard')
  assert.equal(entry.header.type, 'session')
  assert.equal(host.registry.headers.get(newId).id, newId)
  assert.equal(host.registry.headers.has(legacyId), false)
  assert.equal(host.registry.sessionPaths.get(newId), canonicalB)
  assert.ok(host.registry.get(canonicalB).sessionIds.includes(newId))

  const text = decodeLog(await readFile(entry.logPath), true)
  const bodyLines = text.slice(text.indexOf('\n') + 1).trimEnd().split('\n')
  assert.equal(bodyLines.length, 2)
  const [job, message] = bodyLines.map(line => JSON.parse(line))
  assert.equal(job.data.owner, newId)
  assert.equal(job.data.sessionId, newId)
  assert.equal(job.data.parentSession, newId)
  assert.equal(job.data.request.sessionId, newId)
  assert.equal(job.data.toolCall.owner, newId)
  assert.equal(message.data.owner, newId)
  assert.equal(message.data.source.sessionId, newId)
  assert.equal(message.data.message.source.sessionId, newId)
  assert.equal(message.data.text, `keep ${legacyId} in message text`)

  // A prefixed id whose log is still present conflicts with the import and
  // must be replaced by a fresh, still-prefixed session-<uuid> id.
  const canonicalId = `session-${randomUUID()}`
  await writeSession(root, { type: 'session', version: 4, id: canonicalId, cwd: canonicalA, createdAt: 2, isSeeded: false, delegationDepth: 2, origin: 'subagent', parentSession: parentId, agentPreset: 'standard' })
  const exportedAgain = await host.call('export', { ids: [canonicalId], format: 'zip' })
  assert.equal(exportedAgain.status, 200)
  const reimported = await host.call('import', exportedAgain.bytes, '?targetPath=' + encodeURIComponent(canonicalB))
  assert.equal(reimported.status, 200)
  assert.equal(reimported.json.ok, true)
  const freshId = reimported.json.sessions[0].sessionId
  assert.match(freshId, /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.notEqual(freshId, canonicalId)
  const freshEntry = (await host.listLogs()).find(item => item.header.id === freshId)
  assert.ok(freshEntry)
  assert.equal('origin' in freshEntry.header, false)
  assert.equal('parentSession' in freshEntry.header, false)
  assert.equal(freshEntry.header.delegationDepth, 0)
  // The source log is untouched while the imported copy is registered.
  const original = (await host.listLogs()).find(item => item.header.id === canonicalId)
  assert.ok(original)
  assert.equal(original.header.origin, 'subagent')
  assert.equal(host.registry.headers.has(canonicalId), false)
  assert.equal(host.registry.headers.get(freshId).id, freshId)
})

test('host scans and removes only orphan projection cache files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-cache-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const host = makeHost(root, [workspaceA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  await writeSession(root, { id: 's-one', version: 4, cwd: workspaceA, createdAt: 1 })
  await writeSession(root, { id: 's-two', version: 4, createdAt: 2 })
  const cacheDir = join(root, 'storages', 'session_projcache', 'sessions')
  await mkdir(join(cacheDir, 'not-a-cache'), { recursive: true })
  await writeFile(join(cacheDir, 's-one.json'), '{}')
  await writeFile(join(cacheDir, 'gone.json'), '{}')
  // A backup file and a directory must never be considered cache records.
  await writeFile(join(cacheDir, 's-one.json.bak.1'), '{}')
  // The projection table is a separate store and must remain untouched.
  host.cacheRecords.set('s-one', { identity: {}, rows: {} })
  host.cacheRecords.set('gone', { identity: {}, rows: {} })

  const listed = await host.call('list', {})
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.json.cache, {
    dir: cacheDir,
    sessionsDir: join(root, 'sessions'),
    available: true,
    sessionCount: 2,
    fileCount: 2,
    orphanCount: 1,
    keptCount: 1,
    skippedCount: 2,
  })

  const cleaned = await host.call('cache/clean', {})
  assert.equal(cleaned.status, 200)
  assert.equal(cleaned.json.ok, true)
  assert.equal(cleaned.json.removed, 1)
  assert.equal(cleaned.json.removedFiles, 1)
  assert.deepEqual(cleaned.json.failed, [])
  assert.equal(cleaned.json.cache.fileCount, 1)
  assert.equal(cleaned.json.cache.orphanCount, 0)
  assert.equal(cleaned.json.cache.keptCount, 1)
  assert.equal(cleaned.json.cache.skippedCount, 2)
  assert.deepEqual((await readdir(cacheDir)).sort(), ['not-a-cache', 's-one.json', 's-one.json.bak.1'])
  // No missing cache was rebuilt and the projection table is unchanged.
  assert.deepEqual([...host.cacheRecords.keys()].sort(), ['gone', 's-one'])

  // Deleting a session no longer removes its cache automatically.
  const deleted = await host.call('delete', { ids: ['s-one'] })
  assert.equal(deleted.json.results[0].ok, true)
  assert.deepEqual((await readdir(cacheDir)).sort(), ['not-a-cache', 's-one.json', 's-one.json.bak.1'])
  assert.equal(host.cacheRecords.has('s-one'), true)
  // The next cleanup sees it as an orphan and removes only that .json file.
  const cleanedAgain = await host.call('cache/clean', {})
  assert.equal(cleanedAgain.json.removed, 1)
  assert.deepEqual((await readdir(cacheDir)).sort(), ['not-a-cache', 's-one.json.bak.1'])
})

test('cache cleanup refuses missing, empty or invalid session roots', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-cache-safe-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const host = makeHost(root, [workspaceA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const cacheDir = join(root, 'storages', 'session_projcache', 'sessions')
  await mkdir(cacheDir, { recursive: true })
  await writeFile(join(cacheDir, 'gone.json'), '{}')

  const missingRoot = await host.call('cache/clean', {})
  assert.equal(missingRoot.status, 409)
  assert.equal(missingRoot.json.error.code, 'sessions-dir-missing')
  assert.deepEqual(await readdir(cacheDir), ['gone.json'])

  await mkdir(join(root, 'sessions'))
  const emptyRoot = await host.call('cache/clean', {})
  assert.equal(emptyRoot.status, 409)
  assert.equal(emptyRoot.json.error.code, 'sessions-empty')
  assert.deepEqual(await readdir(cacheDir), ['gone.json'])

  // A workspace bucket with no session directory is still an empty scan.
  await mkdir(join(root, 'sessions', 'bucket-only'))
  const emptyBucket = await host.call('cache/clean', {})
  assert.equal(emptyBucket.status, 409)
  assert.equal(emptyBucket.json.error.code, 'sessions-empty')
  assert.deepEqual(await readdir(cacheDir), ['gone.json'])

  await rm(join(root, 'sessions'), { recursive: true, force: true })
  await writeFile(join(root, 'sessions'), 'not a directory')
  const invalidRoot = await host.call('cache/clean', {})
  assert.equal(invalidRoot.status, 409)
  assert.equal(invalidRoot.json.error.code, 'sessions-dir-invalid')
  assert.deepEqual(await readdir(cacheDir), ['gone.json'])
})

test('host exposes OneDrive folder browsing, status and OneDrive provider settings', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-onedrive-routes-'))
  const workspace = join(root, 'workspace')
  const oneDriveRoot = join(root, 'OneDrive')
  const repo = join(oneDriveRoot, 'DSH-Session-Sync')
  await mkdir(workspace, { recursive: true })
  await mkdir(join(oneDriveRoot, 'Projects', 'Alpha'), { recursive: true })
  const previousRoot = process.env.DSH_SYNC_ONEDRIVE_ROOT
  process.env.DSH_SYNC_ONEDRIVE_ROOT = oneDriveRoot
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.DSH_SYNC_ONEDRIVE_ROOT
    else process.env.DSH_SYNC_ONEDRIVE_ROOT = previousRoot
    await rm(root, { recursive: true, force: true })
  })
  const host = makeHost(root, [workspace])

  const listed = await host.call('sync/onedrive/folders', {})
  assert.equal(listed.status, 200)
  assert.equal(listed.json.ok, true)
  assert.deepEqual(listed.json.roots, [oneDriveRoot])
  assert.equal(listed.json.root, oneDriveRoot)
  assert.equal(listed.json.path, oneDriveRoot)
  assert.equal(listed.json.parent, null)
  assert.equal(listed.json.suggestedDir, join(oneDriveRoot, 'DSH-Session-Sync'))
  assert.deepEqual(listed.json.folders, [{ name: 'Projects', path: join(oneDriveRoot, 'Projects') }])

  const nested = await host.call('sync/onedrive/folders', { path: join(oneDriveRoot, 'Projects') })
  assert.equal(nested.status, 200)
  assert.equal(nested.json.parent, oneDriveRoot)
  assert.deepEqual(nested.json.folders, [{ name: 'Alpha', path: join(oneDriveRoot, 'Projects', 'Alpha') }])

  const outside = await host.call('sync/onedrive/folders', { path: root })
  assert.equal(outside.status, 500)
  assert.equal(outside.json.ok, false)
  assert.equal(outside.json.error.code, 'onedrive-outside')

  // Status reports the detected OneDrive roots even before anything is configured.
  const initial = await host.call('sync/status', {})
  assert.equal(initial.status, 200)
  assert.equal(initial.json.configured, false)
  assert.deepEqual(initial.json.oneDrive.roots, [oneDriveRoot])
  assert.equal(initial.json.oneDrive.suggestedDir, join(oneDriveRoot, 'DSH-Session-Sync'))

  const config = {
    provider: 'onedrive', localDir: repo, branch: 'main', authMode: 'credential', deleteMode: 'keep',
    autoBackup: false, autoRestore: false, scope: 'all', workspacePaths: [], includeAttachments: true,
    fallbackWorkspacePath: workspace, restoreDeleted: false,
  }
  // The OneDrive root itself is rejected with a client-facing validation error.
  const invalid = await host.call('sync/save', { config: { ...config, localDir: oneDriveRoot } })
  assert.equal(invalid.json.ok, false)
  assert.equal(invalid.json.error.code, 'config-invalid')
  assert.match(invalid.json.error.message, /subfolder inside OneDrive/)
  assert.equal((await host.call('sync/status', {})).json.configured, false, 'invalid settings are not saved')

  const saved = await host.call('sync/save', { config })
  assert.equal(saved.status, 200)
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.configured, true)
  assert.equal(saved.json.config.provider, 'onedrive')
  assert.equal(saved.json.config.localDir, repo)
  assert.deepEqual(saved.json.repo, { provider: 'onedrive', localDir: repo, root: oneDriveRoot, exists: false, initialized: false })
  assert.equal(saved.json.oneDrive.currentRoot, oneDriveRoot)

  const tested = await host.call('sync/test', {})
  assert.equal(tested.status, 200)
  assert.equal(tested.json.result.provider, 'onedrive')
  assert.equal(tested.json.result.exists, false)
  assert.equal(tested.json.result.localDir, repo)

  const status = await host.call('sync/status', {})
  assert.equal(status.json.configured, true)
  assert.equal(status.json.config.provider, 'onedrive')
  assert.equal(status.json.state.pendingPush, false)
})

test('host bridges renderer view preferences to OneDrive and applies the remote pinned order on restore', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-pref-routes-'))
  const workspace = join(root, 'workspace')
  const oneDriveRoot = join(root, 'OneDrive')
  const repo = join(oneDriveRoot, 'DSH-Session-Sync')
  await mkdir(workspace, { recursive: true })
  await mkdir(oneDriveRoot, { recursive: true })
  const previousRoot = process.env.DSH_SYNC_ONEDRIVE_ROOT
  process.env.DSH_SYNC_ONEDRIVE_ROOT = oneDriveRoot
  t.after(async () => {
    if (previousRoot === undefined) delete process.env.DSH_SYNC_ONEDRIVE_ROOT
    else process.env.DSH_SYNC_ONEDRIVE_ROOT = previousRoot
    await rm(root, { recursive: true, force: true })
  })
  const host = makeHost(root, [workspace])
  await writeSession(root, { id: 's-one', version: 4, cwd: workspace, createdAt: 1, title: 'One' })
  await writeSession(root, { id: 's-two', version: 4, cwd: workspace, createdAt: 2, title: 'Two' })
  await mkdir(join(root, 'storages'), { recursive: true })
  const workspaceId = 'ws-preferences'
  await writeFile(join(root, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: [], pinnedSessionIds: ['s-two', 's-one'] },
    tables: { workspaces: { [workspaceId]: { id: workspaceId, path: workspace, title: 'Preferences WS', sessionIds: ['s-one', 's-two'] } } },
  }, null, 2))
  host.registry.pinnedSessionIds = ['s-two', 's-one']

  const config = {
    provider: 'onedrive', localDir: repo, branch: 'main', authMode: 'credential', deleteMode: 'keep',
    autoBackup: false, autoRestore: false, scope: 'all', workspacePaths: [], includeAttachments: true,
    fallbackWorkspacePath: '', restoreDeleted: false, syncPreferences: true,
  }
  const saved = await host.call('sync/save', { config })
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.config.syncPreferences, true)

  const view = {
    groupBy: 'workspace', orderBy: 'manual', groupExpansion: { [workspaceId]: true }, archivedFilter: 'default',
    sessionOrderByAccount: { [workspaceId]: ['s-two', 's-one'], '': [], __flat_session_order__: ['s-two', 's-one'] },
  }
  // Invalid mirror payloads are rejected.
  const invalidMirror = await host.call('sync/preferences/mirror', { view: 'not-an-object' })
  assert.equal(invalidMirror.json.ok, false)
  assert.equal(invalidMirror.json.error.code, 'preferences-invalid')

  const mirrored = await host.call('sync/preferences/mirror', { view })
  assert.equal(mirrored.status, 200)
  assert.equal(mirrored.json.ok, true)
  assert.equal(mirrored.json.saved, true)
  assert.equal(mirrored.json.confirmed, false)
  assert.equal(mirrored.json.orderBy, 'manual')
  assert.equal(mirrored.json.pinned, 2)
  const mirror = await readPreferencesMirror(process.env)
  assert.equal(mirror.orderBy, 'manual')
  assert.deepEqual(mirror.pinnedSessionIds, ['s-two', 's-one'])
  assert.deepEqual(mirror.accounts.workspaces[workspaceKey(workspace)].sessionIds, ['s-two', 's-one'])
  assert.deepEqual(mirror.accounts.flat, ['s-two', 's-one'])

  const backup = await host.call('sync/backup', { view })
  assert.equal(backup.status, 200)
  assert.equal(backup.json.ok, true)
  assert.equal(backup.json.preferences.synced, true)
  assert.equal(backup.json.preferences.changed, true)
  assert.equal(backup.json.preferences.orderBy, 'manual')
  const shared = await readPreferences(repo, 'onedrive')
  assert.equal(shared.orderBy, 'manual')
  assert.deepEqual(shared.pinnedSessionIds, ['s-two', 's-one'])

  const status = await host.call('sync/status', {})
  assert.equal(status.json.preferences.enabled, true)
  assert.equal(status.json.preferences.mirrored, true)
  assert.equal(status.json.preferences.orderBy, 'manual')
  assert.equal(status.json.preferences.pinned, 2)
  assert.equal(status.json.preferences.baseline.synced, true)
  assert.equal(status.json.preferences.baseline.awaitingLocalHash, false)

  // Simulate the peer backing up a different layout (updated mode, one pin)
  // while this device's mirror and baseline still describe the earlier backup.
  const peerSnapshot = {
    schema: 1, kind: 'dsh-session-sync-preferences', orderBy: 'updated', pinnedSessionIds: ['s-one'],
    accounts: { workspaces: {}, ungrouped: [], flat: [] }, updatedAt: new Date(Date.now() + 1000).toISOString(),
  }
  await writeFile(preferencesFile(repo, 'onedrive'), JSON.stringify(peerSnapshot, null, 2) + '\n')

  // The host keeps the local mirror untouched (the renderer will apply it),
  // applies the remote pinned list to the live registry and queues pending prefs.
  host.registry.pinnedSessionIds = ['s-two', 's-one']
  // Simulate the real-world race: a freshly restored session is not visible to
  // the registry's first pin attempts, then becomes pinnable during the retries.
  host.registry.pinFailuresRemaining = 2
  const restored = await host.call('sync/restore', {})
  assert.equal(restored.status, 200)
  assert.equal(restored.json.ok, true)
  assert.equal(restored.json.preferences.action, 'apply')
  assert.equal(restored.json.preferences.snapshot.orderBy, 'updated')
  assert.deepEqual(restored.json.preferences.pinnedApplication, {
    applied: true, verified: true, partial: false, changed: 3, pinned: 1, pinnedSessionIds: ['s-one'], failures: [],
  })
  assert.deepEqual(host.registry.pinnedSessionIds, ['s-one'])
  assert.equal((await readPreferencesMirror(process.env)).orderBy, 'manual', 'mirror stays the renderer’s old view until it applies the snapshot')

  const pending = await host.call('sync/preferences/pending', {})
  assert.equal(pending.json.ok, true)
  assert.equal(pending.json.preferences.orderBy, 'updated')
  assert.deepEqual(pending.json.preferences.pinnedSessionIds, ['s-one'])
  const acked = await host.call('sync/preferences/ack', {})
  assert.equal(acked.json.ok, true)
  assert.equal(await readPendingPreferences(process.env), null)
  assert.equal((await host.call('sync/preferences/pending', {})).json.preferences, null)

  // The renderer applied the snapshot and explicitly confirms its new local baseline.
  const appliedView = { ...view, orderBy: 'updated', sessionOrderByAccount: {} }
  const confirmed = await host.call('sync/preferences/mirror', { view: appliedView, confirm: true })
  assert.equal(confirmed.json.ok, true)
  assert.equal(confirmed.json.confirmed, true)
  const afterConfirm = await host.call('sync/status', {})
  assert.equal(afterConfirm.json.preferences.orderBy, 'updated')
  assert.equal(afterConfirm.json.preferences.baseline.awaitingLocalHash, false)
  assert.equal(afterConfirm.json.preferences.baseline.synced, true)

  // Upgrade/healing case: the renderer layout was already applied earlier,
  // but the live registry lost its pins. The next restore reports `unchanged`
  // for the layout yet still re-verifies and repairs the pinned membership.
  host.registry.pinnedSessionIds = []
  const healed = await host.call('sync/restore', {})
  assert.equal(healed.status, 200)
  assert.equal(healed.json.preferences.action, 'unchanged')
  assert.deepEqual(healed.json.preferences.snapshot.pinnedSessionIds, ['s-one'])
  assert.equal(healed.json.preferences.pinnedApplication.applied, true)
  assert.equal(healed.json.preferences.pinnedApplication.pinned, 1)
  assert.equal(healed.json.preferences.pinnedApplication.changed, 1)
  assert.deepEqual(host.registry.pinnedSessionIds, ['s-one'])
  assert.equal((await host.call('sync/preferences/pending', {})).json.preferences, null, 'unchanged layout does not requeue renderer work')

  // Another peer layout pins s-two, but this registry keeps refusing the pin.
  // The restore must report the failed pin instead of silently claiming success.
  const secondPeerSnapshot = {
    schema: 1, kind: 'dsh-session-sync-preferences', orderBy: 'updated', pinnedSessionIds: ['s-two'],
    accounts: { workspaces: {}, ungrouped: [], flat: [] }, updatedAt: new Date(Date.now() + 2000).toISOString(),
  }
  await writeFile(preferencesFile(repo, 'onedrive'), JSON.stringify(secondPeerSnapshot, null, 2) + '\n')
  // This device also has local layout edits since its baseline (dirty manual layout).
  const dirtyView = { ...appliedView, orderBy: 'manual', sessionOrderByAccount: { [workspaceId]: ['s-one', 's-two'], '': [], __flat_session_order__: ['s-one', 's-two'] } }
  const dirtyMirror = await host.call('sync/preferences/mirror', { view: dirtyView })
  assert.equal(dirtyMirror.json.confirmed, false)
  host.registry.pinAlwaysFails = true
  // The manual restore route passes forcePreferences through the engine.
  const failedPin = await host.call('sync/restore', { forcePreferences: true, view: dirtyView })
  assert.equal(failedPin.status, 200)
  assert.equal(failedPin.json.preferences.action, 'apply')
  assert.equal(failedPin.json.preferences.forced, true)
  assert.equal(failedPin.json.preferences.overrode, 'conflict')
  assert.equal(failedPin.json.preferences.pinnedApplication.applied, false)
  assert.equal(failedPin.json.preferences.pinnedApplication.verified, true)
  assert.equal(failedPin.json.preferences.pinnedApplication.partial, false)
  assert.equal(failedPin.json.preferences.pinnedApplication.pinned, 0)
  assert.deepEqual(failedPin.json.preferences.pinnedApplication.failures.map(item => item.id), ['s-two'])
  assert.match(failedPin.json.preferences.pinnedApplication.failures[0].message, /simulated pin refusal/)
  assert.deepEqual(host.registry.pinnedSessionIds, [])
  const logText = await readFile(join(root, 'session-manager-enhanced', 'sync.log'), 'utf8')
  assert.match(logText, /restore pinned/)
  assert.match(logText, /simulated pin refusal/)
})

test('host list identifies subagent contexts (label, parent chain, workspace) and keeps them out of merge and bulk management', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-subagent-host-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const host = makeModernHost(root, [canonicalA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const parentId = 'session-00000000-0000-4000-8000-0000000000a1'
  const childId = '7ffda79f-0000-4000-8000-0000000000c1'
  const grandId = 'd9700a1d-0000-4000-8000-0000000000d1'
  const orphanId = 'e1a0a1d0-0000-4000-8000-0000000000e1'
  // A regular titled root conversation and three untitled subagent contexts:
  // one direct child, one grandchild and one whose parent is missing.
  await writeSession(root, {
    type: 'session', version: 4, id: parentId, cwd: canonicalA, createdAt: 100,
    isSeeded: false, delegationDepth: 0, agentPreset: 'standard',
  }, eventLines([
    { type: 'session/title', seq: 0, time: 1797000000110, data: { title: '父会话标题', messageSeqs: [], source: { kind: 'user' } } },
    { type: 'user/message', seq: 1, time: 1797000000111, data: { text: '父会话正文' } },
  ]))
  await writeSession(root, {
    type: 'session', version: 4, id: childId, cwd: canonicalA, createdAt: 110,
    isSeeded: false, delegationDepth: 1, origin: 'subagent', parentSession: parentId, agentPreset: 'standard',
  }, subagentEvents('核对格式', '子智能体正文'))
  await writeSession(root, {
    type: 'session', version: 4, id: grandId, cwd: canonicalA, createdAt: 120,
    isSeeded: false, delegationDepth: 2, origin: 'subagent', parentSession: childId, agentPreset: 'standard',
  }, subagentEvents('二级核对', '孙级正文'))
  await writeSession(root, {
    type: 'session', version: 4, id: orphanId, cwd: canonicalA, createdAt: 130,
    isSeeded: false, delegationDepth: 1, origin: 'subagent', parentSession: 'session-ffffffff-ffff-4fff-8fff-ffffffffffff', agentPreset: 'standard',
  }, subagentEvents('孤儿上下文', '父会话已不在'))

  const entityA = host.registry.get(canonicalA)
  entityA.sessionIds.push(parentId)

  const listed = await host.call('list', {})
  assert.equal(listed.status, 200)
  assert.equal(listed.json.sessions.length, 4)
  const rows = new Map(listed.json.sessions.map(row => [row.id, row]))
  const parentRow = rows.get(parentId)
  assert.equal(parentRow.subagent, false)
  assert.equal(parentRow.title, '父会话标题')
  assert.equal(parentRow.parentSessionId, null)
  assert.equal(parentRow.workspaceId, entityA.id)
  assert.equal(parentRow.workspaceTitle, entityA.title)

  const childRow = rows.get(childId)
  assert.equal(childRow.subagent, true)
  assert.equal(childRow.origin, 'subagent')
  assert.equal(childRow.title, null)
  assert.equal(childRow.subagentLabel, '核对格式')
  assert.equal(childRow.subagentMode, 'continuable')
  assert.equal(childRow.subagentProvider, 'stub-subagent')
  assert.equal(childRow.delegationDepth, 1)
  assert.equal(childRow.parentSessionId, parentId)
  assert.equal(childRow.parentExists, true)
  assert.equal(childRow.parentTitle, '父会话标题')
  assert.equal(childRow.rootSessionId, parentId)
  assert.equal(childRow.rootTitle, '父会话标题')
  // The child is not in any workspace account; its owning workspace comes
  // from the parent chain.
  assert.equal(childRow.workspaceId, entityA.id)
  assert.equal(childRow.workspaceTitle, entityA.title)

  const grand = rows.get(grandId)
  assert.equal(grand.subagent, true)
  assert.equal(grand.parentSessionId, childId)
  assert.equal(grand.parentExists, true)
  assert.equal(grand.parentTitle, '核对格式')
  assert.equal(grand.rootSessionId, parentId)
  assert.equal(grand.rootTitle, '父会话标题')
  assert.equal(grand.workspaceId, entityA.id)
  assert.equal(grand.subagentLabel, '二级核对')

  const orphan = rows.get(orphanId)
  assert.equal(orphan.subagent, true)
  assert.equal(orphan.parentExists, false)
  assert.equal(orphan.parentTitle, null)
  assert.equal(orphan.rootSessionId, orphanId)
  assert.equal(orphan.rootTitle, null)
  assert.equal(orphan.subagentLabel, '孤儿上下文')
  // Missing parent: the cwd fallback still attributes the context to a workspace.
  assert.equal(orphan.workspaceId, entityA.id)

  // Merge offers only the regular root conversation.
  const options = await host.call('merge/options', {})
  assert.equal(options.status, 200)
  assert.deepEqual(options.json.sessions.map(session => session.id), [parentId])
  assert.equal(options.json.presets.some(preset => preset.id === 'standard'), true)

  // A subagent context cannot participate in a merge even through a direct API call.
  const merged = await host.call('merge', {
    sourceIds: [childId], targetId: parentId, preset: 'standard', targetPath: canonicalA, keepOriginals: true,
  })
  assert.equal(merged.status, 400)
  assert.equal(merged.json.error.code, 'merge-invalid-request')
  assert.match(merged.json.error.message, /subagent context cannot be merged/i)
  assert.equal((await host.listLogs()).length, 4)

  const moved = await host.call('move', { ids: [childId], targetPath: canonicalA })
  assert.equal(moved.status, 200)
  assert.equal(moved.json.results[0].ok, false)
  assert.equal(moved.json.results[0].error.code, 'subagent-context')
  const archived = await host.call('archive', { ids: [childId], archived: true })
  assert.equal(archived.status, 200)
  assert.equal(archived.json.results[0].ok, false)
  assert.equal(archived.json.results[0].error.code, 'subagent-context')
  assert.deepEqual(host.registry.archivedSessionIds, [])
  const deleted = await host.call('delete', { ids: [childId] })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.json.results[0].ok, false)
  assert.equal(deleted.json.results[0].error.code, 'subagent-context')
  assert.ok((await host.listLogs()).some(entry => entry.header.id === childId))

  // DSH 0.4.0-alpha.2 refuses archiving a session with running work. The
  // plugin reports a clear session-active error naming the active families
  // instead of silently stopping work or surfacing an opaque failure.
  const originalArchive = host.registry.archiveSession
  host.registry.archiveSession = async function () {
    const error = new Error('cannot archive session: the session is active (subagent, schedule)')
    error.name = 'WorkspaceActiveSessionError'
    error.activity = [{ kind: 'subagent', items: [{ id: childId }] }, { kind: 'schedule', items: [{ id: 'reminder-1' }] }]
    throw error
  }
  try {
    const active = await host.call('archive', { ids: [parentId], archived: true })
    assert.equal(active.status, 200)
    assert.equal(active.json.results[0].ok, false)
    assert.equal(active.json.results[0].error.code, 'session-active')
    assert.match(active.json.results[0].error.message, /active work \(subagent, schedule\)/)
  } finally {
    host.registry.archiveSession = originalArchive
  }
  assert.deepEqual(host.registry.archivedSessionIds, [])
})

test('host restore keeps subagent lineage without workspace accounting; alpha.2 deletion delegates to the registry', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-subagent-restore-'))
  const workspaceA = join(root, 'workspace-a')
  const workspaceB = join(root, 'workspace-b')
  await mkdir(workspaceA, { recursive: true })
  await mkdir(workspaceB, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const canonicalB = await realpath(workspaceB)
  const host = makeModernHost(root, [canonicalA, canonicalB])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const parentId = 'session-00000000-0000-4000-8000-0000000000b1'
  const childId = '7ffda79f-0000-4000-8000-0000000000c2'
  await writeSession(root, {
    type: 'session', version: 4, id: parentId, cwd: canonicalA, createdAt: 100,
    isSeeded: false, delegationDepth: 0, agentPreset: 'standard',
  }, eventLines([
    { type: 'session/title', seq: 0, time: 1797000000200, data: { title: '父会话标题', messageSeqs: [], source: { kind: 'user' } } },
    { type: 'user/message', seq: 1, time: 1797000000201, data: { text: '父会话正文' } },
  ]))
  await writeSession(root, {
    type: 'session', version: 4, id: childId, cwd: canonicalA, createdAt: 110,
    isSeeded: false, delegationDepth: 1, origin: 'subagent', parentSession: parentId, agentPreset: 'standard',
  }, subagentEvents('待保留上下文', '子智能体正文'))
  const entityA = host.registry.get(canonicalA)
  const entityB = host.registry.get(canonicalB)
  entityA.sessionIds.push(parentId)

  const exported = await host.call('export', { ids: [childId], format: 'zip' })
  assert.equal(exported.status, 200)
  assert.ok(exported.bytes.length > 0)

  // The original id is still present locally: a restore must not silently
  // reassign it because the parent's catalog refers to the original id.
  await assert.rejects(
    () => __hostTestInternals.importArchive(host.ctx, exported.bytes, canonicalB, { preserveSubagent: true }),
    error => error.code === 'import-id-conflict',
  )

  // Manual single-session import keeps its documented behaviour: the exported
  // context is rootified (markers removed, id reallocated, attached as a root).
  const manual = await host.call('import', exported.bytes, '?targetPath=' + encodeURIComponent(canonicalB))
  assert.equal(manual.status, 200)
  assert.equal(manual.json.ok, true)
  assert.equal(manual.json.sessions.length, 1)
  const manualId = manual.json.sessions[0].sessionId
  assert.notEqual(manualId, childId)
  // A bare subagent UUID becomes a root-session id only on the manual import path.
  assert.equal(manualId, 'session-' + childId)
  assert.equal(manual.json.sessions[0].subagent, false)
  assert.equal(manual.json.sessions[0].parentSessionId, null)
  assert.equal(manual.json.sessions[0].delegationDepth, 0)
  const manualLog = (await host.listLogs()).find(entry => entry.header.id === manualId)
  assert.ok(manualLog)
  assert.equal('origin' in manualLog.header, false)
  assert.equal('parentSession' in manualLog.header, false)
  assert.equal(manualLog.header.delegationDepth, 0)
  assert.ok(entityB.sessionIds.includes(manualId))

  // Remove the source context and the manual copy, then restore the backup
  // context by its original id into workspace B.
  await rm(join(root, 'sessions', projectKey(canonicalA), encodeSegment(childId)), { recursive: true, force: true })
  await rm(join(root, 'sessions', projectKey(canonicalB), encodeSegment(manualId)), { recursive: true, force: true })
  entityB.sessionIds = entityB.sessionIds.filter(id => id !== manualId)

  const imported = await __hostTestInternals.importArchive(host.ctx, exported.bytes, canonicalB, { preserveSubagent: true })
  assert.equal(imported.ok, true)
  assert.deepEqual(imported.warnings, [])
  assert.equal(imported.sessions.length, 1)
  const restored = imported.sessions[0]
  assert.equal(restored.sessionId, childId)
  assert.equal(restored.cwd, canonicalB)
  assert.equal(restored.subagent, true)
  assert.equal(restored.parentSessionId, parentId)
  assert.equal(restored.delegationDepth, 1)
  assert.equal(restored.archived, false)
  // A subagent context is never attached to the target workspace account.
  assert.equal(entityB.sessionIds.includes(childId), false)

  const childLog = (await host.listLogs()).find(entry => entry.header.id === childId)
  assert.ok(childLog)
  assert.ok(childLog.logPath.startsWith(join(root, 'sessions', projectKey(canonicalB), encodeSegment(childId))))
  assert.equal(childLog.header.cwd, canonicalB)
  assert.equal(childLog.header.origin, 'subagent')
  assert.equal(childLog.header.parentSession, parentId)
  assert.equal(childLog.header.delegationDepth, 1)
  assert.equal(childLog.header.isSeeded, false)
  assert.equal(childLog.header.agentPreset, 'standard')
  const childText = decodeLog(await readFile(childLog.logPath), true)
  assert.match(childText, /subagent\/descriptor/)
  assert.match(childText, /待保留上下文/)

  const listed = await host.call('list', {})
  const childRow = listed.json.sessions.find(row => row.id === childId)
  assert.ok(childRow)
  assert.equal(childRow.subagent, true)
  assert.equal(childRow.subagentLabel, '待保留上下文')
  assert.equal(childRow.parentTitle, '父会话标题')
  // Its parent is accounted in workspace A, so that workspace owns the context
  // even though the restored log now lives under B's directory bucket.
  assert.equal(childRow.workspaceId, entityA.id)
  assert.equal(childRow.workspaceTitle, entityA.title)
  assert.equal(childRow.cwd, canonicalB)

  // Restore replacement of a subagent context uses the single-artifact path:
  // no cascade and no workspace accounting change.
  const reserved = []
  host.services.sessionPersistence.reserveDeletion = async function (id) {
    return {
      async delete() {
        reserved.push(id)
        await rm(join(root, 'sessions', projectKey(canonicalB), encodeSegment(id)), { recursive: true, force: true })
      },
      async release() {},
    }
  }
  try {
    await __hostTestInternals.deleteLocalForRestore(host.ctx, childId)
    assert.deepEqual(reserved, [childId])
    assert.equal(entityB.sessionIds.includes(childId), false)
    assert.equal(entityA.sessionIds.includes(parentId), true)
    assert.equal((await host.listLogs()).some(entry => entry.header.id === childId), false)
  } finally {
    delete host.services.sessionPersistence.reserveDeletion
  }
  // Restore the context for the deletion test below.
  const again = await __hostTestInternals.importArchive(host.ctx, exported.bytes, canonicalB, { preserveSubagent: true })
  assert.equal(again.ok, true)

  // DSH 0.4.0-alpha.2+ exposes registry.deleteSession. User-facing deletion
  // delegates to it first so descendants, pins, archive membership and host
  // notifications are handled by DSH itself. The plugin then verifies the
  // stored outcome instead of trusting the returned id list.
  const calls = []
  host.registry.deleteSession = async function (id) {
    calls.push(id)
    const deletedIds = [id, childId]
    for (const goneId of deletedIds) {
      const entry = (await host.listLogs()).find(candidate => candidate.header.id === goneId)
      if (entry) await rm(dirname(entry.logPath), { recursive: true, force: true })
      this.headers.delete(goneId)
      this.sessionPaths.delete(goneId)
    }
    for (const entity of this.entities.values()) entity.sessionIds = entity.sessionIds.filter(value => !deletedIds.includes(value))
    return deletedIds
  }
  const deleted = await host.call('delete', { ids: [parentId] })
  assert.equal(deleted.status, 200)
  assert.equal(deleted.json.results[0].ok, true)
  assert.equal(deleted.json.results[0].value.deleted, true)
  assert.equal(deleted.json.results[0].value.sessionId, parentId)
  assert.deepEqual(deleted.json.results[0].value.deletedIds, [parentId, childId])
  assert.deepEqual(deleted.json.results[0].value.cascadedIds, [childId])
  assert.deepEqual(calls, [parentId])
  assert.equal(entityA.sessionIds.includes(parentId), false)
  assert.equal((await host.listLogs()).some(entry => entry.header.id === parentId || entry.header.id === childId), false)
})

// ---------------------------------------------------------------------------
// v0.4.4: deleting a parent always cleans its complete context tree, and an
// orphaned subagent context can be deleted on its own.
// ---------------------------------------------------------------------------

function ordinaryHeader(id, cwd, createdAt, extra = {}) {
  return {
    type: 'session', version: 4, id, cwd, createdAt,
    isSeeded: false, delegationDepth: 0, agentPreset: 'standard', ...extra,
  }
}

function contextHeader(id, parentId, cwd, createdAt, { depth = 1, origin = 'subagent' } = {}) {
  return {
    type: 'session', version: 4, id, cwd, createdAt,
    isSeeded: false, delegationDepth: depth, origin, parentSession: parentId, agentPreset: 'standard',
  }
}

const plainMessage = (time, text) => ({ type: 'user/message', seq: 1, time, data: { text } })

test('host delete on an older DSH cascades nested subagent and side contexts and keeps ordinary forks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-cascade-legacy-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const host = makeModernHost(root, [canonicalA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const parent = 'session-00000000-0000-4000-8000-00000000c001'
  const child = '11111111-1111-4111-8111-111111111111'
  const grand = '22222222-2222-4222-8222-222222222222'
  const side = '33333333-3333-4333-8333-333333333333'
  const fork = 'session-44444444-4444-4444-8444-444444444444'
  const other = 'session-55555555-5555-4555-8555-555555555555'
  const otherChild = '66666666-6666-4666-8666-666666666666'

  await writeSession(root, ordinaryHeader(parent, canonicalA, 100), eventLines([
    { type: 'session/title', seq: 0, time: 1797000000100, data: { title: '父会话', messageSeqs: [], source: { kind: 'user' } } },
    plainMessage(1797000000101, '父会话正文'),
  ]))
  await writeSession(root, contextHeader(child, parent, canonicalA, 110), subagentEvents('一级子任务', 'child body'))
  await writeSession(root, contextHeader(grand, child, canonicalA, 120, { depth: 2 }), subagentEvents('二级子任务', 'grand body'))
  await writeSession(root, contextHeader(side, parent, canonicalA, 130, { origin: 'side' }), subagentEvents('侧聊', 'side body'))
  await writeSession(root, ordinaryHeader(fork, canonicalA, 140, { parentSession: parent }), eventLines([plainMessage(1797000000141, '独立分叉会话')]))
  await writeSession(root, ordinaryHeader(other, canonicalA, 150), eventLines([plainMessage(1797000000151, '其他会话')]))
  await writeSession(root, contextHeader(otherChild, other, canonicalA, 160), subagentEvents('其他父会话的子任务', 'other child body'))
  const entityA = host.registry.get(canonicalA)
  entityA.sessionIds.push(parent, fork, other)

  const before = await host.call('list', {})
  assert.equal(before.status, 200)
  const beforeById = new Map(before.json.sessions.map(row => [row.id, row]))
  assert.equal(beforeById.get(parent).subagent, false)
  assert.equal(beforeById.get(child).rootSessionId, parent)
  assert.equal(beforeById.get(grand).rootSessionId, parent)
  assert.equal(beforeById.get(side).subagent, false, 'side conversations are not shown as subagent rows')
  assert.equal(beforeById.get(fork).rootSessionId, undefined)

  const removed = await host.call('delete', { ids: [parent] })
  assert.equal(removed.status, 200)
  const item = removed.json.results[0]
  assert.equal(item.ok, true, JSON.stringify(item))
  assert.equal(item.value.deleted, true)
  assert.deepEqual([...item.value.deletedIds].sort(), [parent, child, grand, side].sort())
  assert.deepEqual([...item.value.cascadedIds].sort(), [child, grand, side].sort())
  assert.equal(item.value.residualIds, undefined)
  assert.equal(item.value.warnings, undefined)

  const remaining = (await host.listLogs()).map(entry => entry.header.id).sort()
  assert.deepEqual(remaining, [fork, other, otherChild].sort(), 'only ordinary forks and unrelated trees remain on disk')
  assert.deepEqual([...entityA.sessionIds].sort(), [fork, other].sort(), 'the deleted ordinary root is detached; independent sessions keep their account')
  const forkLog = (await host.listLogs()).find(entry => entry.header.id === fork)
  assert.equal(forkLog.header.parentSession, parent, 'an ordinary fork keeps its recorded source id and is never cascaded')
})

test('host delete verifies the registry cascade and removes every context the registry left behind', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-cascade-residual-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const host = makeModernHost(root, [canonicalA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const parent = 'session-00000000-0000-4000-8000-00000000c101'
  const child = '11111111-1111-4111-8111-111111111101'
  const grand = '22222222-2222-4222-8222-222222222201'
  const side = '33333333-3333-4333-8333-333333333301'
  const fork = 'session-44444444-4444-4444-8444-444444444401'
  await writeSession(root, ordinaryHeader(parent, canonicalA, 100), eventLines([plainMessage(1797000000101, 'parent')]))
  await writeSession(root, contextHeader(child, parent, canonicalA, 110), subagentEvents('一级子任务', 'child body'))
  await writeSession(root, contextHeader(grand, child, canonicalA, 120, { depth: 2 }), subagentEvents('二级子任务', 'grand body'))
  await writeSession(root, contextHeader(side, parent, canonicalA, 130, { origin: 'side' }), subagentEvents('侧聊', 'side body'))
  await writeSession(root, ordinaryHeader(fork, canonicalA, 140, { parentSession: parent }), eventLines([plainMessage(1797000000141, 'fork')]))
  const entityA = host.registry.get(canonicalA)
  entityA.sessionIds.push(parent, fork)

  const reserved = []
  host.services.sessionPersistence.capabilities = () => ({ delete: true })
  host.services.sessionPersistence.reserveDeletion = async function (id) {
    const entry = (await host.listLogs()).find(candidate => candidate.header.id === id)
    if (!entry) throw new Error(`session "${id}" is already owned or missing`)
    reserved.push(id)
    return {
      async delete() { await rm(dirname(entry.logPath), { recursive: true, force: true }) },
      async release() {},
    }
  }
  const registryCalls = []
  host.registry.deleteSession = async function (id) {
    registryCalls.push(id)
    // Reproduces the reported defect: the registry removes only the requested
    // root, reports success and leaves every child context stored.
    const entry = (await host.listLogs()).find(candidate => candidate.header.id === id)
    if (!entry) throw new Error(`session "${id}" not found`)
    await rm(dirname(entry.logPath), { recursive: true, force: true })
    for (const entity of this.entities.values()) entity.sessionIds = entity.sessionIds.filter(value => value !== id)
    this.headers.delete(id)
    return [id]
  }

  const removed = await host.call('delete', { ids: [parent] })
  assert.equal(removed.status, 200)
  const item = removed.json.results[0]
  assert.equal(item.ok, true, JSON.stringify(item))
  assert.deepEqual([...item.value.deletedIds].sort(), [parent, child, grand, side].sort())
  assert.deepEqual([...item.value.cascadedIds].sort(), [child, grand, side].sort())
  assert.equal(item.value.residualIds, undefined)
  assert.equal(item.value.warnings, undefined)
  assert.deepEqual(registryCalls, [parent], 'the cooperative registry API is still used first')
  assert.deepEqual([...reserved].sort(), [child, grand, side].sort(), 'leftover contexts go through the persistence deletion reservation')
  assert.deepEqual((await host.listLogs()).map(entry => entry.header.id), [fork])
  assert.deepEqual([...entityA.sessionIds], [fork])
})

test('host delete recovers a partial registry failure and never bypasses a still-present root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-cascade-partial-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const host = makeModernHost(root, [canonicalA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const parent = 'session-00000000-0000-4000-8000-00000000c201'
  const child = '11111111-1111-4111-8111-111111111201'
  const grand = '22222222-2222-4222-8222-222222222201'
  await writeSession(root, ordinaryHeader(parent, canonicalA, 100), eventLines([plainMessage(1797000000101, 'parent')]))
  await writeSession(root, contextHeader(child, parent, canonicalA, 110), subagentEvents('一级子任务', 'child body'))
  await writeSession(root, contextHeader(grand, child, canonicalA, 120, { depth: 2 }), subagentEvents('二级子任务', 'grand body'))
  const entityA = host.registry.get(canonicalA)
  entityA.sessionIds.push(parent)

  let mode = 'fail-intact'
  const calls = []
  host.registry.deleteSession = async function (id) {
    calls.push(id)
    if (mode === 'fail-intact') {
      const error = new Error(`deleting session '${id}' failed; session(s) ${id}, ${child}, ${grand} still exist`)
      error.name = 'WorkspaceSessionDeleteFailedError'
      error.remainingSessionIds = [id, child, grand]
      throw error
    }
    if (mode === 'resolve-incomplete') return [id]
    // Partial: the registry already removed the root's history before failing.
    const entry = (await host.listLogs()).find(candidate => candidate.header.id === id)
    if (entry) await rm(dirname(entry.logPath), { recursive: true, force: true })
    const error = new Error(`deleting session '${id}' failed; session(s) ${child}, ${grand} still exist`)
    error.name = 'WorkspaceSessionDeleteFailedError'
    error.remainingSessionIds = [child, grand]
    throw error
  }

  let response = await host.call('delete', { ids: [parent] })
  assert.equal(response.status, 200)
  assert.equal(response.json.results[0].ok, false)
  assert.equal(response.json.results[0].error.code, 'delete-failed')
  assert.match(response.json.results[0].error.message, /still exist/)
  assert.equal((await host.listLogs()).length, 3, 'a failed delete with the root intact changes nothing in this case')
  assert.deepEqual([...entityA.sessionIds], [parent], 'failed intact deletion keeps the workspace account')

  mode = 'resolve-incomplete'
  response = await host.call('delete', { ids: [parent] })
  assert.equal(response.status, 200)
  assert.equal(response.json.results[0].ok, false, 'a registry success that did not remove the root is not reported as deleted')
  assert.equal(response.json.results[0].error.code, 'delete-failed')
  assert.match(response.json.results[0].error.message, /still stored/)
  assert.equal((await host.listLogs()).length, 3, 'an unresolved root is never replaced by plugin-side removal')
  assert.deepEqual([...entityA.sessionIds], [parent])
  assert.equal(calls.length, 2)

  mode = 'partial'
  response = await host.call('delete', { ids: [parent] })
  assert.equal(response.status, 200)
  const item = response.json.results[0]
  assert.equal(item.ok, true, JSON.stringify(item))
  assert.deepEqual([...item.value.deletedIds].sort(), [parent, child, grand].sort())
  assert.deepEqual([...item.value.cascadedIds].sort(), [child, grand].sort())
  assert.equal(item.value.residualIds, undefined)
  assert.equal((await host.listLogs()).length, 0)
  assert.deepEqual([...entityA.sessionIds], [], 'stale workspace accounting for the already-removed root is repaired best-effort')
})

test('host deletes orphaned subagent contexts with their subtree, refuses live-parent children, and survives a stale registry index', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-orphan-delete-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const host = makeModernHost(root, [canonicalA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const parent = 'session-00000000-0000-4000-8000-00000000c301'
  const liveChild = '11111111-1111-4111-8111-111111111301'
  const liveGrand = '22222222-2222-4222-8222-222222222301'
  const missingParent = 'session-ffffffff-ffff-4fff-8fff-ffffffffffff'
  const orphan = '33333333-3333-4333-8333-333333333301'
  const orphanChild = '44444444-4444-4444-8444-444444444401'
  const orphanTwo = '55555555-5555-4555-8555-555555555501'
  const orphanTwoChild = '66666666-6666-4666-8666-666666666601'
  const orphanThree = '77777777-7777-4777-8777-777777777701'
  const orphanThreeChild = '88888888-8888-4888-8888-888888888801'

  await writeSession(root, ordinaryHeader(parent, canonicalA, 100), eventLines([plainMessage(1797000000101, '仍存在的父会话')]))
  await writeSession(root, contextHeader(liveChild, parent, canonicalA, 110), subagentEvents('活父会话的子任务', 'live child'))
  await writeSession(root, contextHeader(liveGrand, liveChild, canonicalA, 120, { depth: 2 }), subagentEvents('活父会话的孙任务', 'live grand'))
  await writeSession(root, contextHeader(orphan, missingParent, canonicalA, 130), subagentEvents('父会话已删的子任务', 'orphan'))
  await writeSession(root, contextHeader(orphanChild, orphan, canonicalA, 140, { depth: 2 }), subagentEvents('孤儿子会话的孙任务', 'orphan child'))
  await writeSession(root, contextHeader(orphanTwo, missingParent, canonicalA, 150), subagentEvents('旧版 DSH 孤儿', 'orphan two'))
  await writeSession(root, contextHeader(orphanTwoChild, orphanTwo, canonicalA, 160, { depth: 2 }), subagentEvents('旧版 DSH 孤儿的子任务', 'orphan two child'))
  await writeSession(root, contextHeader(orphanThree, missingParent, canonicalA, 170), subagentEvents('有活动子任务的孤儿', 'orphan three'))
  await writeSession(root, contextHeader(orphanThreeChild, orphanThree, canonicalA, 180, { depth: 2 }), subagentEvents('正在运行的孙任务', 'orphan three child'))
  const entityA = host.registry.get(canonicalA)
  entityA.sessionIds.push(parent)

  const calls = []
  host.registry.deleteSession = async function (id) {
    calls.push(id)
    // Stale index: it still believes the creator of an orphan exists.
    const error = new Error(`cannot delete session '${id}': a subagent session is deleted only with the session that created it`)
    error.name = 'WorkspaceSessionDeleteOriginError'
    throw error
  }

  const live = await host.call('delete', { ids: [liveChild] })
  assert.equal(live.status, 200)
  assert.equal(live.json.results[0].ok, false)
  assert.equal(live.json.results[0].error.code, 'subagent-context')
  assert.deepEqual(calls, [], 'a child whose parent is still stored is refused before calling the registry')
  assert.equal((await host.listLogs()).length, 9)

  const firstOrphan = await host.call('delete', { ids: [orphan] })
  assert.equal(firstOrphan.status, 200)
  const firstItem = firstOrphan.json.results[0]
  assert.equal(firstItem.ok, true, JSON.stringify(firstOrphan.json))
  assert.deepEqual([...firstItem.value.deletedIds].sort(), [orphan, orphanChild].sort())
  assert.deepEqual([...firstItem.value.cascadedIds].sort(), [orphanChild].sort())
  assert.deepEqual(calls, [orphan], 'the registry was tried before the stale-index fallback')
  let remainingIds = (await host.listLogs()).map(entry => entry.header.id)
  assert.equal(remainingIds.includes(orphan), false)
  assert.equal(remainingIds.includes(orphanChild), false)
  assert.equal(remainingIds.includes(parent), true)
  assert.equal(remainingIds.includes(liveChild), true)
  assert.equal(host.registry.headers.has(orphan), false, 'the orphan lookup index entry is cleared too')

  // Without registry.deleteSession (older DSH), orphan cleanup also works.
  delete host.registry.deleteSession
  const secondOrphan = await host.call('delete', { ids: [orphanTwo] })
  assert.equal(secondOrphan.status, 200)
  const secondItem = secondOrphan.json.results[0]
  assert.equal(secondItem.ok, true, JSON.stringify(secondOrphan.json))
  assert.deepEqual([...secondItem.value.deletedIds].sort(), [orphanTwo, orphanTwoChild].sort())
  remainingIds = (await host.listLogs()).map(entry => entry.header.id)
  assert.equal(remainingIds.includes(orphanTwo), false)
  assert.equal(remainingIds.includes(orphanTwoChild), false)

  // A still-running descendant stops the direct cascade before the root is
  // touched, so the tree is not turned into fresh orphans.
  host.running.add(orphanThreeChild)
  const blocked = await host.call('delete', { ids: [orphanThree] })
  assert.equal(blocked.status, 200)
  assert.equal(blocked.json.results[0].ok, false)
  assert.equal(blocked.json.results[0].error.code, 'session-active')
  assert.match(blocked.json.results[0].error.message, new RegExp(orphanThreeChild))
  remainingIds = (await host.listLogs()).map(entry => entry.header.id)
  assert.equal(remainingIds.includes(orphanThree), true)
  assert.equal(remainingIds.includes(orphanThreeChild), true)
  host.running.delete(orphanThreeChild)
  const released = await host.call('delete', { ids: [orphanThree] })
  assert.equal(released.status, 200)
  assert.equal(released.json.results[0].ok, true, JSON.stringify(released.json))
  remainingIds = (await host.listLogs()).map(entry => entry.header.id)
  assert.deepEqual(remainingIds.sort(), [parent, liveChild, liveGrand].sort())
})

test('host batch delete handles children before parents, cascades unselected siblings, and isolates failures', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-batch-delete-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const host = makeModernHost(root, [canonicalA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const parent = 'session-00000000-0000-4000-8000-00000000c401'
  const child = '11111111-1111-4111-8111-111111111401'
  const sibling = '22222222-2222-4222-8222-222222222401'
  const grand = '33333333-3333-4333-8333-333333333401'
  const missingParent = 'session-ffffffff-ffff-4fff-8fff-fffffffffffa'
  const orphan = '44444444-4444-4444-8444-444444444401'
  const orphanChild = '55555555-5555-4555-8555-555555555501'
  const aliveParent = 'session-66666666-6666-4666-8666-666666666601'
  const aliveChild = '77777777-7777-4777-8777-777777777701'
  const extra = 'session-88888888-8888-4888-8888-888888888801'
  await writeSession(root, ordinaryHeader(parent, canonicalA, 100), eventLines([plainMessage(1797000000101, 'parent')]))
  await writeSession(root, contextHeader(child, parent, canonicalA, 110), subagentEvents('子任务一', 'child'))
  await writeSession(root, contextHeader(sibling, parent, canonicalA, 120), subagentEvents('子任务二（未选中）', 'sibling'))
  await writeSession(root, contextHeader(grand, child, canonicalA, 130, { depth: 2 }), subagentEvents('孙任务（未选中）', 'grand'))
  await writeSession(root, contextHeader(orphan, missingParent, canonicalA, 140), subagentEvents('孤儿父', 'orphan'))
  await writeSession(root, contextHeader(orphanChild, orphan, canonicalA, 150, { depth: 2 }), subagentEvents('孤儿的子任务', 'orphan child'))
  await writeSession(root, ordinaryHeader(aliveParent, canonicalA, 160), eventLines([plainMessage(1797000000161, 'alive parent')]))
  await writeSession(root, contextHeader(aliveChild, aliveParent, canonicalA, 170), subagentEvents('活父会话子任务', 'alive child'))
  await writeSession(root, ordinaryHeader(extra, canonicalA, 180), eventLines([plainMessage(1797000000181, 'extra')]))
  const entityA = host.registry.get(canonicalA)
  entityA.sessionIds.push(parent, aliveParent, extra)

  // Descendants appear before their parents, as they do in the UI (newer
  // children sort first); not every sibling or grandchild is itself selected.
  const ids = [grand, child, sibling, parent, orphanChild, orphan, aliveChild]
  const response = await host.call('delete', { ids })
  assert.equal(response.status, 200)
  const results = response.json.results
  assert.deepEqual(results.map(item => item.id), ids, 'results stay aligned with the request order')
  assert.equal(results[3].ok, true, JSON.stringify(results[3]))
  assert.deepEqual([...results[3].value.deletedIds].sort(), [parent, child, sibling, grand].sort(), 'every descendant of the parent is removed, including unselected siblings and grandchildren')
  assert.equal(results[5].ok, true, JSON.stringify(results[5]))
  assert.deepEqual([...results[5].value.deletedIds].sort(), [orphan, orphanChild].sort())
  for (const index of [0, 1, 2]) {
    assert.equal(results[index].ok, true, JSON.stringify(results[index]))
    assert.equal(results[index].value.cascadedBy, parent)
    assert.equal(results[index].value.deletedIds.length, 1)
  }
  assert.equal(results[4].ok, true, JSON.stringify(results[4]))
  assert.equal(results[4].value.cascadedBy, orphan)
  assert.equal(results[6].ok, false, 'the live-parent child is not authorized by this batch and exists under another parent')
  assert.equal(results[6].error.code, 'subagent-context')
  let remainingIds = (await host.listLogs()).map(entry => entry.header.id).sort()
  assert.deepEqual(remainingIds, [aliveParent, aliveChild, extra].sort())
  assert.deepEqual([...entityA.sessionIds].sort(), [aliveParent, extra].sort())

  // A failure for one requested item does not block the valid ordinary item.
  const mixed = await host.call('delete', { ids: [aliveChild, extra] })
  assert.equal(mixed.status, 200)
  assert.equal(mixed.json.results[0].ok, false)
  assert.equal(mixed.json.results[0].error.code, 'subagent-context')
  assert.equal(mixed.json.results[1].ok, true, JSON.stringify(mixed.json.results[1]))
  remainingIds = (await host.listLogs()).map(entry => entry.header.id).sort()
  assert.deepEqual(remainingIds, [aliveParent, aliveChild].sort())
  assert.deepEqual([...entityA.sessionIds], [aliveParent])
})

test('host reports a locked leftover context, and that orphan can be deleted manually afterwards', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-residual-orphan-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const host = makeModernHost(root, [canonicalA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const parent = 'session-00000000-0000-4000-8000-00000000c501'
  const child = '11111111-1111-4111-8111-111111111501'
  await writeSession(root, ordinaryHeader(parent, canonicalA, 100), eventLines([plainMessage(1797000000101, 'parent')]))
  await writeSession(root, contextHeader(child, parent, canonicalA, 110), subagentEvents('被占用的子任务', 'child'))
  const entityA = host.registry.get(canonicalA)
  entityA.sessionIds.push(parent)

  let childLocked = true
  const reserved = []
  host.services.sessionPersistence.capabilities = () => ({ delete: true })
  host.services.sessionPersistence.reserveDeletion = async function (id) {
    reserved.push(id)
    if (childLocked) throw new Error(`session "${id}" is already owned`)
    const entry = (await host.listLogs()).find(candidate => candidate.header.id === id)
    return {
      async delete() {
        if (entry) await rm(dirname(entry.logPath), { recursive: true, force: true })
      },
      async release() {},
    }
  }
  host.registry.deleteSession = async function (id) {
    const entry = (await host.listLogs()).find(candidate => candidate.header.id === id)
    if (!entry) throw new Error(`session "${id}" was not found`)
    await rm(dirname(entry.logPath), { recursive: true, force: true })
    for (const entity of this.entities.values()) entity.sessionIds = entity.sessionIds.filter(value => value !== id)
    this.headers.delete(id)
    return [id]
  }

  const removed = await host.call('delete', { ids: [parent] })
  assert.equal(removed.status, 200)
  const item = removed.json.results[0]
  assert.equal(item.ok, true, JSON.stringify(item))
  assert.equal(item.value.deleted, true)
  assert.deepEqual(item.value.deletedIds, [parent], 'only the root is reported as removed')
  assert.equal(item.value.cascadedIds, undefined)
  assert.deepEqual(item.value.residualIds, [child], 'the locked child is reported explicitly as leftover')
  assert.equal(item.value.warnings.length, 1)
  assert.match(item.value.warnings[0], /already owned/)
  assert.deepEqual(reserved, [child], 'the plugin tried the persistence deletion reservation for the leftover')
  let remainingIds = (await host.listLogs()).map(entry => entry.header.id)
  assert.deepEqual(remainingIds, [child], 'the root is gone and the locked child is now an orphan')

  // The leftover now has no creator, so a later manual delete is authorized
  // and removes it. It is no longer a permanent row.
  const listed = await host.call('list', {})
  const orphanRow = listed.json.sessions.find(row => row.id === child)
  assert.equal(orphanRow.parentExists, false, 'the refreshed list marks the leftover as an orphan')
  childLocked = false
  const retried = await host.call('delete', { ids: [orphanRow.id] })
  assert.equal(retried.status, 200)
  assert.equal(retried.json.results[0].ok, true, JSON.stringify(retried.json))
  assert.deepEqual(retried.json.results[0].value.deletedIds, [child])
  remainingIds = (await host.listLogs()).map(entry => entry.header.id)
  assert.deepEqual(remainingIds, [])
})

test('host stop requires explicit confirmation, releases a live running session and unblocks its deletion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-stop-route-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const host = makeModernHost(root, [canonicalA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const id = 'session-00000000-0000-4000-8000-000000000901'
  const header = ordinaryHeader(id, canonicalA, 100)
  await writeSession(root, header, eventLines([plainMessage(1797000000101, 'hello')]))

  let idleResolve
  const idle = new Promise(resolve => { idleResolve = resolve })
  const activeWriters = new Set([id])
  const calls = { cancel: [], parallel: [], scopeDispose: 0, agentDetach: 0, sessionDetach: 0, probes: 0, releases: 0 }
  const session = { id, header }
  const agent = {
    id,
    session,
    status: 'running',
    scope: { async dispose() { calls.scopeDispose += 1 } },
    cancel(options) {
      calls.cancel.push(options)
      agent.status = 'idle'
      idleResolve()
    },
    whenIdle() { return agent.status === 'running' ? idle : Promise.resolve() },
  }
  const agentEntry = { id, agent }
  const sessionEntry = {
    id,
    session,
    detach() {
      if (sessions.store.get(id) !== sessionEntry) return
      calls.sessionDetach += 1
      sessions.store.delete(id)
      // The real persistence listener closes the writer asynchronously from
      // session/disposed; deleting it here releases the write ownership.
      activeWriters.delete(id)
    },
  }
  const agents = {
    store: new Map([[id, agentEntry]]),
    get(value) { return this.store.get(value)?.agent },
    detachEntered(entry) {
      if (this.store.get(id) !== entry) return
      calls.agentDetach += 1
      this.store.delete(id)
    },
  }
  const sessions = { store: new Map([[id, sessionEntry]]), get(value) { return this.store.get(value)?.session } }
  host.services.agents = agents
  host.services.sessions = sessions
  host.ctx.parallel = async (name, payload) => { calls.parallel.push({ name, payload }) }
  host.services.sessionPersistence.reserveDeletion = async value => {
    calls.probes += 1
    if (activeWriters.has(value)) {
      const error = new Error(`session "${value}" is already owned by an active write handle`)
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    return { async delete() { throw new Error('stop must never delete session history') }, async release() { calls.releases += 1 } }
  }
  host.registry.deleteSession = async value => {
    if (activeWriters.has(value)) {
      const error = new Error(`session "${value}" is already owned by an active write handle`)
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    const entry = (await host.listLogs()).find(candidate => candidate.header.id === value)
    if (entry) await rm(dirname(entry.logPath), { recursive: true, force: true })
    for (const entity of host.registry.entities.values()) entity.sessionIds = entity.sessionIds.filter(item => item !== value)
    host.registry.headers.delete(value)
    return [value]
  }

  // First and second confirmation are enforced by the host too, not only by
  // buttons in the client: absent or non-boolean confirmation changes nothing.
  for (const body of [{ ids: [id] }, { ids: [id], confirm: false }, { ids: [id], confirm: 'true' }, { ids: [id], confirm: 1 }]) {
    const refused = await host.call('stop', body)
    assert.equal(refused.status, 400, JSON.stringify(body))
    assert.equal(refused.json.ok, false)
    assert.equal(refused.json.error.code, 'stop-confirm-required')
  }
  assert.equal(calls.cancel.length, 0)
  assert.equal(calls.parallel.length, 0)
  assert.equal(calls.scopeDispose + calls.agentDetach + calls.sessionDetach, 0)
  assert.equal(calls.probes, 0)
  assert.equal(agents.get(id), agent)
  assert.equal(activeWriters.has(id), true)
  const before = await host.call('list', {})
  assert.equal(before.json.sessions.find(row => row.id === id).running, true)
  assert.equal(before.json.sessions.find(row => row.id === id).live, true)

  const stopped = await host.call('stop', { ids: [id], confirm: true })
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json))
  assert.equal(stopped.json.results.length, 1)
  const item = stopped.json.results[0]
  assert.equal(item.ok, true, JSON.stringify(item))
  assert.equal(item.value.sessionId, id)
  assert.equal(item.value.stopped, true)
  assert.equal(item.value.wasRunning, true)
  assert.equal(item.value.cancelRequested, true)
  assert.equal(item.value.released, true)
  assert.equal(item.value.releaseMode, 'scope-dispose')
  assert.deepEqual(item.value.warnings, [])
  assert.deepEqual(calls.cancel, [{ kind: 'user' }])
  assert.deepEqual(calls.parallel, [{ name: 'workspace/session-stop', payload: { sessionIds: [id] } }])
  assert.equal(calls.scopeDispose, 1)
  assert.equal(calls.agentDetach, 1)
  assert.equal(calls.sessionDetach, 1)
  assert.equal(activeWriters.has(id), false)
  assert.ok(calls.probes >= 1)
  assert.equal(calls.releases, 1)
  assert.equal(agents.get(id), undefined)
  assert.equal(sessions.get(id), undefined)
  const after = await host.call('list', {})
  assert.equal(after.json.sessions.find(row => row.id === id).running, false)
  assert.equal(after.json.sessions.find(row => row.id === id).live, false)

  // With the live holder and write ownership released, the normal deletion
  // path succeeds. Stop itself never deletes or truncates the log.
  assert.equal((await host.listLogs()).length, 1)
  const deleted = await host.call('delete', { ids: [id] })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json))
  assert.equal(deleted.json.results[0].ok, true, JSON.stringify(deleted.json.results[0]))
  assert.deepEqual(deleted.json.results[0].value.deletedIds, [id])
  assert.deepEqual(await host.listLogs(), [])
})

test('host stop refuses dependent subagent and side contexts before touching their live agent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-stop-dependent-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const host = makeHost(root, [workspaceA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const ids = ['sub-child-stop-test', 'side-context-stop-test']
  await writeSession(root, { id: ids[0], version: 4, cwd: workspaceA, createdAt: 1, origin: 'subagent', parentSession: 'missing-parent' })
  await writeSession(root, { id: ids[1], version: 4, cwd: workspaceA, createdAt: 2, origin: 'side', parentSession: 'missing-parent' })
  let cancelled = 0
  let parallel = 0
  host.services.agents = {
    get(id) {
      return ids.includes(id) ? { status: 'running', cancel() { cancelled += 1 }, whenIdle() { return Promise.resolve() } } : undefined
    },
  }
  host.ctx.parallel = async () => { parallel += 1; return [] }
  const response = await host.call('stop', { ids, confirm: true })
  assert.equal(response.status, 200)
  for (const item of response.json.results) {
    assert.equal(item.ok, false)
    assert.equal(item.error.code, 'subagent-context')
    assert.match(item.error.message, /stop the parent session/)
  }
  assert.equal(cancelled, 0)
  assert.equal(parallel, 0)
  assert.equal((await host.listLogs()).length, 2)
})

test('host marks non-running held sessions live, releases idle live and published Session holders, then deletes them', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-stop-held-'))
  const workspaceA = join(root, 'workspace-a')
  await mkdir(workspaceA, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const host = makeModernHost(root, [canonicalA])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const idleLiveId = 'session-00000000-0000-4000-8000-000000000902'
  const sessionOnlyId = 'session-00000000-0000-4000-8000-000000000903'
  const plainId = 'session-00000000-0000-4000-8000-000000000904'
  const idleHeader = ordinaryHeader(idleLiveId, canonicalA, 100)
  const sessionOnlyHeader = ordinaryHeader(sessionOnlyId, canonicalA, 101)
  const plainHeader = ordinaryHeader(plainId, canonicalA, 102)
  await writeSession(root, idleHeader, eventLines([plainMessage(1797000000101, 'idle live')]))
  await writeSession(root, sessionOnlyHeader, eventLines([plainMessage(1797000000102, 'published session')]))
  await writeSession(root, plainHeader, eventLines([plainMessage(1797000000103, 'idle plain')]))

  const activeWriters = new Set([idleLiveId, sessionOnlyId])
  const calls = { cancel: [], parallel: [], scopeDispose: 0, agentDetach: 0, sessionDetach: 0, probes: 0, releases: 0 }
  const sessionsById = new Map()
  for (const header of [idleHeader, sessionOnlyHeader]) {
    const session = { id: header.id, header }
    const entry = {
      id: header.id,
      session,
      detach() {
        if (sessions.store.get(header.id) !== entry) return
        calls.sessionDetach += 1
        sessions.store.delete(header.id)
        activeWriters.delete(header.id)
      },
    }
    sessionsById.set(header.id, entry)
  }
  const sessions = { store: new Map(sessionsById), get(value) { return this.store.get(value)?.session } }
  const idleSession = sessionsById.get(idleLiveId).session
  const idleAgent = {
    id: idleLiveId,
    session: idleSession,
    status: 'idle',
    scope: { async dispose() { calls.scopeDispose += 1 } },
    cancel(options) { calls.cancel.push(options) },
    whenIdle() { return Promise.resolve() },
  }
  const agentEntry = { id: idleLiveId, agent: idleAgent }
  const agents = {
    store: new Map([[idleLiveId, agentEntry]]),
    get(value) { return this.store.get(value)?.agent },
    detachEntered(entry) {
      if (this.store.get(entry.id) !== entry) return
      calls.agentDetach += 1
      this.store.delete(entry.id)
    },
  }
  host.services.agents = agents
  host.services.sessions = sessions
  host.ctx.parallel = async (name, payload) => { calls.parallel.push({ name, payload }) }
  host.services.sessionPersistence.reserveDeletion = async value => {
    calls.probes += 1
    if (activeWriters.has(value)) {
      const error = new Error(`session "${value}" is already owned by an active write handle`)
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    return { async delete() { throw new Error('stop must never delete session history') }, async release() { calls.releases += 1 } }
  }
  host.registry.deleteSession = async value => {
    if (activeWriters.has(value)) {
      const error = new Error(`session "${value}" is already owned by an active write handle`)
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    const entry = (await host.listLogs()).find(candidate => candidate.header.id === value)
    if (entry) await rm(dirname(entry.logPath), { recursive: true, force: true })
    for (const entity of host.registry.entities.values()) entity.sessionIds = entity.sessionIds.filter(item => item !== value)
    host.registry.headers.delete(value)
    return [value]
  }

  const before = await host.call('list', {})
  assert.equal(before.status, 200, JSON.stringify(before.json))
  const rows = new Map(before.json.sessions.map(row => [row.id, row]))
  assert.equal(rows.get(idleLiveId).running, false, 'idle live session is not reported as running')
  assert.equal(rows.get(idleLiveId).live, true, 'idle live session is reported as held live')
  assert.equal(rows.get(sessionOnlyId).running, false)
  assert.equal(rows.get(sessionOnlyId).live, true, 'published Session without an Agent is still live')
  assert.equal(rows.get(plainId).running, false)
  assert.equal(rows.get(plainId).live, false, 'ordinary stored session without a live holder is not marked live')

  // A generic recovery entry on a non-live session changes nothing.
  const noop = await host.call('stop', { ids: [plainId], confirm: true })
  assert.equal(noop.status, 200, JSON.stringify(noop.json))
  assert.equal(noop.json.results[0].ok, true, JSON.stringify(noop.json.results[0]))
  assert.equal(noop.json.results[0].value.alreadyInactive, true)
  assert.equal(noop.json.results[0].value.released, true)
  assert.equal(calls.cancel.length, 0)
  assert.equal(calls.parallel.length, 0)

  const confirmed = await host.call('stop', { ids: [idleLiveId, sessionOnlyId], confirm: true })
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json))
  const idleResult = confirmed.json.results.find(item => item.id === idleLiveId)
  const publishedResult = confirmed.json.results.find(item => item.id === sessionOnlyId)
  assert.equal(idleResult.ok, true, JSON.stringify(idleResult))
  assert.equal(idleResult.value.stopped, true)
  assert.equal(idleResult.value.wasRunning, false)
  assert.equal(idleResult.value.alreadyInactive, false)
  assert.equal(idleResult.value.cancelRequested, false)
  assert.equal(idleResult.value.released, true)
  assert.equal(idleResult.value.releaseMode, 'scope-dispose')
  assert.deepEqual(idleResult.value.warnings, [])
  assert.equal(publishedResult.ok, true, JSON.stringify(publishedResult))
  assert.equal(publishedResult.value.stopped, true)
  assert.equal(publishedResult.value.wasRunning, false)
  assert.equal(publishedResult.value.alreadyInactive, false)
  assert.equal(publishedResult.value.cancelRequested, false)
  assert.equal(publishedResult.value.released, true)
  assert.equal(publishedResult.value.releaseMode, 'session-detach')
  assert.deepEqual(publishedResult.value.warnings, [])
  assert.equal(calls.cancel.length, 0, 'idle sessions are released without cancelling a turn')
  assert.equal(calls.parallel.length, 0, 'idle releases do not broadcast a stop event')
  assert.equal(calls.scopeDispose, 1)
  assert.equal(calls.agentDetach, 1)
  assert.equal(calls.sessionDetach, 2)
  assert.equal(activeWriters.size, 0)
  assert.equal(agents.get(idleLiveId), undefined)
  assert.equal(sessions.get(idleLiveId), undefined)
  assert.equal(sessions.get(sessionOnlyId), undefined)

  const after = await host.call('list', {})
  const afterRows = new Map(after.json.sessions.map(row => [row.id, row]))
  assert.equal(afterRows.get(idleLiveId).running, false)
  assert.equal(afterRows.get(idleLiveId).live, false)
  assert.equal(afterRows.get(sessionOnlyId).running, false)
  assert.equal(afterRows.get(sessionOnlyId).live, false)

  // Both released sessions now delete normally; the untouched plain session stays.
  assert.equal((await host.listLogs()).length, 3, 'stop itself never deletes logs')
  const deleted = await host.call('delete', { ids: [idleLiveId, sessionOnlyId] })
  assert.equal(deleted.status, 200, JSON.stringify(deleted.json))
  for (const item of deleted.json.results) assert.equal(item.ok, true, JSON.stringify(item))
  assert.deepEqual((await host.listLogs()).map(entry => entry.header.id), [plainId])
})

test('host move supports DSH 0.4 multi-directory workspaces, shared directories and same-workspace directory changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-multi-dir-'))
  const shared = join(root, 'shared')
  const added = join(root, 'added')
  const other = join(root, 'other')
  for (const path of [shared, added, other]) await mkdir(path, { recursive: true })
  const canonicalShared = await realpath(shared)
  const canonicalAdded = await realpath(added)
  const canonicalOther = await realpath(other)
  const host = makeModernHost(root, [canonicalShared, canonicalOther])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  const entities = [...host.registry.entities.values()]
  const entityA = entities[0]
  const entityB = entities[1]
  // wsA starts in `shared` and later gains `added`; wsB started in `other`
  // but now lives in `shared`, so its legacy `path` is stale.
  await host.registry.environments.setResources(entityA.defaultEnvironmentId, [
    { kind: 'dir', path: canonicalShared },
    { kind: 'dir', path: canonicalAdded },
  ])
  await host.registry.environments.setResources(entityB.defaultEnvironmentId, [
    { kind: 'dir', path: canonicalShared },
  ])
  assert.equal(entityB.path, canonicalOther, 'the modern test keeps a stale legacy path on wsB')

  await writeSession(root, { type: 'session', version: 4, id: 's-one', cwd: canonicalAdded, createdAt: 1, isSeeded: false, delegationDepth: 0 })
  await writeSession(root, { type: 'session', version: 4, id: 's-two', cwd: canonicalShared, createdAt: 2, isSeeded: false, delegationDepth: 0 })
  entityA.sessionIds.push('s-one', 's-two')

  // list reports every environment directory and never lets a stale path hide it.
  const listed = await host.call('list', {})
  assert.equal(listed.status, 200)
  const workspaceRows = new Map(listed.json.workspaces.map(row => [row.id, row]))
  const rowA = workspaceRows.get(entityA.id)
  const rowB = workspaceRows.get(entityB.id)
  assert.equal(rowA.path, canonicalShared)
  assert.deepEqual([...rowA.directories].sort(), [canonicalShared, canonicalAdded].sort(), 'all directories come from the live environment resources')
  assert.equal(rowB.path, canonicalShared, 'a stale legacy path does not hide the current environment directory')
  assert.equal(rowB.directories, undefined, 'a single-directory workspace keeps the legacy shape')

  // Same workspace, another directory: allowed, and the workspace accounts it once.
  const moved = await host.call('move', { ids: ['s-one'], targetWorkspaceId: entityA.id, targetPath: canonicalShared })
  assert.equal(moved.status, 200, JSON.stringify(moved.json))
  assert.equal(moved.json.targetWorkspaceId, entityA.id)
  const first = moved.json.results[0]
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.value.from, canonicalAdded)
  assert.equal(first.value.to, canonicalShared)
  assert.equal(first.value.workspaceId, entityA.id)
  assert.deepEqual(first.value.warnings, undefined)
  assert.deepEqual(entityA.sessionIds, ['s-one', 's-two'], 'changing directory inside the same workspace does not double-account the session')
  let log = (await host.listLogs()).find(entry => entry.header.id === 's-one')
  assert.equal(log.header.cwd, canonicalShared)
  assert.ok(log.logPath.includes(projectKey(canonicalShared)))
  const firstListing = await host.call('list', {})
  assert.equal(firstListing.json.sessions.find(row => row.id === 's-one').workspaceId, entityA.id)
  assert.equal(firstListing.json.sessions.find(row => row.id === 's-one').cwd, canonicalShared)

  // The exact same workspace + directory is a no-op.
  const again = await host.call('move', { ids: ['s-one'], targetWorkspaceId: entityA.id, targetPath: canonicalShared })
  assert.equal(again.status, 200)
  assert.equal(again.json.results[0].ok, false)
  assert.equal(again.json.results[0].error.code, 'already-in-workspace')

  // A non-main directory of the selected workspace is a valid destination too.
  const toAdded = await host.call('move', { ids: ['s-one'], targetWorkspaceId: entityA.id, targetPath: canonicalAdded })
  assert.equal(toAdded.status, 200, JSON.stringify(toAdded.json))
  assert.equal(toAdded.json.results[0].ok, true, JSON.stringify(toAdded.json))
  assert.equal(toAdded.json.results[0].value.to, canonicalAdded)
  log = (await host.listLogs()).find(entry => entry.header.id === 's-one')
  assert.equal(log.header.cwd, canonicalAdded)
  assert.ok(log.logPath.includes(projectKey(canonicalAdded)))
  assert.deepEqual(entityA.sessionIds, ['s-one', 's-two'])

  // Switching to another workspace that shares the same directory changes the
  // durable account without moving the log or rewriting its header.
  const switched = await host.call('move', { ids: ['s-two'], targetWorkspaceId: entityB.id, targetPath: canonicalShared })
  assert.equal(switched.status, 200, JSON.stringify(switched.json))
  assert.equal(switched.json.targetWorkspaceId, entityB.id)
  const switchResult = switched.json.results[0]
  assert.equal(switchResult.ok, true, JSON.stringify(switchResult))
  assert.equal(switchResult.value.to, canonicalShared)
  assert.equal(switchResult.value.workspaceId, entityB.id)
  assert.equal(switchResult.value.moved, false, 'the log already lives in the shared bucket')
  assert.deepEqual(entityA.sessionIds, ['s-one'])
  assert.deepEqual(entityB.sessionIds, ['s-two'])
  const switchedListing = await host.call('list', {})
  assert.equal(switchedListing.json.sessions.find(row => row.id === 's-two').workspaceId, entityB.id)
  assert.equal(switchedListing.json.sessions.find(row => row.id === 's-two').cwd, canonicalShared)
  assert.equal(switchedListing.json.sessions.find(row => row.id === 's-one').workspaceId, entityA.id)

  // A path-only move is refused instead of guessing between the two owners.
  const beforeAmbiguous = (await host.call('list', {})).json.sessions.map(row => [row.id, row.workspaceId, row.cwd])
  const ambiguous = await host.call('move', { ids: ['s-two'], targetPath: canonicalShared })
  assert.equal(ambiguous.status, 409, JSON.stringify(ambiguous.json))
  assert.equal(ambiguous.json.error.code, 'target-ambiguous')
  assert.deepEqual(entityA.sessionIds, ['s-one'])
  assert.deepEqual(entityB.sessionIds, ['s-two'])
  assert.deepEqual((await host.call('list', {})).json.sessions.map(row => [row.id, row.workspaceId, row.cwd]), beforeAmbiguous)

  // A directory that is not part of the explicitly selected workspace is refused.
  const invalid = await host.call('move', { ids: ['s-two'], targetWorkspaceId: entityB.id, targetPath: canonicalAdded })
  assert.equal(invalid.status, 400, JSON.stringify(invalid.json))
  assert.equal(invalid.json.error.code, 'target-invalid')
  assert.deepEqual(entityB.sessionIds, ['s-two'])
  log = (await host.listLogs()).find(entry => entry.header.id === 's-two')
  assert.equal(log.header.cwd, canonicalShared)

  const unknown = await host.call('move', { ids: ['s-two'], targetWorkspaceId: 'ws-does-not-exist', targetPath: canonicalShared })
  assert.equal(unknown.status, 400, JSON.stringify(unknown.json))
  assert.equal(unknown.json.error.code, 'target-invalid')
  assert.deepEqual(entityB.sessionIds, ['s-two'])
})

test('host move accepts a workspace id on DSH 0.3 single-directory workspaces', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-legacy-move-'))
  const workspaceA = join(root, 'workspace-a')
  const workspaceB = join(root, 'workspace-b')
  await mkdir(workspaceA, { recursive: true })
  await mkdir(workspaceB, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const canonicalB = await realpath(workspaceB)
  const host = makeHost(root, [canonicalA, canonicalB])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeSession(root, { id: 's-legacy', version: 4, cwd: canonicalA, createdAt: 1, title: 'Legacy' })
  const entityA = host.registry.get(canonicalA)
  const entityB = host.registry.get(canonicalB)
  assert.equal(host.registry.environments, undefined, 'the DSH 0.3 stand-in has no environment table')
  assert.equal(entityA.defaultEnvironmentId, undefined)
  entityA.sessionIds.push('s-legacy')

  const moved = await host.call('move', { ids: ['s-legacy'], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(moved.status, 200, JSON.stringify(moved.json))
  assert.equal(moved.json.targetWorkspaceId, entityB.id)
  const result = moved.json.results[0]
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.value.from, canonicalA)
  assert.equal(result.value.to, canonicalB)
  assert.equal(result.value.workspaceId, entityB.id)
  assert.deepEqual(result.value.warnings, undefined)
  assert.deepEqual(entityA.sessionIds, [])
  assert.deepEqual(entityB.sessionIds, ['s-legacy'])
  assert.equal(host.registry.sessionPaths.get('s-legacy'), canonicalB)
  assert.equal(host.registry.headers.get('s-legacy').cwd, canonicalB)
  const log = (await host.listLogs()).find(entry => entry.header.id === 's-legacy')
  assert.equal(log.header.cwd, canonicalB)
  assert.ok(log.logPath.includes(projectKey(canonicalB)))

  // The legacy path-only request still works and the exact destination is refused.
  const again = await host.call('move', { ids: ['s-legacy'], targetPath: canonicalB })
  assert.equal(again.status, 200)
  assert.equal(again.json.results[0].ok, false)
  assert.equal(again.json.results[0].error.code, 'already-in-workspace')
})

test('host restore import resolves a recorded workspace identity when several workspaces share its directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-restore-shared-'))
  const shared = join(root, 'shared')
  const other = join(root, 'other')
  await mkdir(shared, { recursive: true })
  await mkdir(other, { recursive: true })
  const canonicalShared = await realpath(shared)
  const canonicalOther = await realpath(other)
  const host = makeModernHost(root, [canonicalShared, canonicalOther])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const entities = [...host.registry.entities.values()]
  const dsh = entities[0]
  const vibe = entities[1]
  dsh.title = 'DeepSeek Harness'
  vibe.title = 'Vibe Coding'
  for (const entity of entities) {
    await host.registry.environments.setResources(entity.defaultEnvironmentId, [{ kind: 'dir', path: canonicalShared }])
    entity.setTitle = async function (title) { this.title = title }
  }
  const baseCreate = host.registry.create.bind(host.registry)
  host.registry.create = async function (path) {
    const entity = await baseCreate(path)
    entity.setTitle = async function (title) { this.title = title }
    return entity
  }
  assert.equal(dsh.sessionIds.length, 0)
  assert.equal(vibe.sessionIds.length, 0)

  const packageFor = id => {
    const header = { type: 'session', version: 4, id, cwd: canonicalShared, createdAt: 1, isSeeded: false, delegationDepth: 0 }
    const text = JSON.stringify(header) + '\n' + JSON.stringify({ type: 'event', seq: 1, time: 2, data: {} }) + '\n'
    const manifest = {
      schema: 1, kind: 'dsh-session-export', formatVersion: 2, sessionId: id, title: 'Restored ' + id,
      version: 4, createdAt: 1, cwd: canonicalShared, parentSession: null, origin: null, isSeeded: false,
      delegationDepth: 0, archived: false, logName: LOG_NAME, attachments: [], missingAttachments: [], draftName: null,
      workspace: {
        workspaceId: 'ws-source-machine-vibe', title: 'Vibe Coding', path: canonicalShared,
        directories: [canonicalShared],
      },
    }
    return writeArchive('zip', [
      { name: 'session/' + LOG_NAME, data: encodeLog(text, true) },
      { name: 'session/manifest.json', data: Buffer.from(JSON.stringify(manifest), 'utf8') },
    ])
  }

  // The first workspace in registry order is DeepSeek Harness, and the source
  // machine's workspace id does not exist here. Title selects Vibe Coding.
  const byTitle = await __hostTestInternals.importArchive(host.ctx, packageFor('session-restore-vibe'), canonicalShared, {
    preserveSubagent: true, recordedWorkspaceId: 'ws-source-machine-vibe', recordedWorkspaceTitle: 'Vibe Coding',
  })
  assert.equal(byTitle.sessions[0].subagent, false)
  assert.deepEqual(dsh.sessionIds, [], 'the first workspace owning the directory is not used')
  assert.deepEqual(vibe.sessionIds, ['session-restore-vibe'])
  assert.equal(host.registry.headers.get('session-restore-vibe').cwd, canonicalShared)
  const listed = await host.call('list', {})
  assert.equal(listed.json.sessions.find(row => row.id === 'session-restore-vibe').workspaceId, vibe.id)

  // A matching local workspace id is authoritative even when the recorded
  // title points at a different workspace sharing the directory.
  await __hostTestInternals.importArchive(host.ctx, packageFor('session-restore-dsh'), canonicalShared, {
    preserveSubagent: true, recordedWorkspaceId: dsh.id, recordedWorkspaceTitle: 'Vibe Coding',
  })
  assert.deepEqual(dsh.sessionIds, ['session-restore-dsh'])
  assert.deepEqual(vibe.sessionIds, ['session-restore-vibe'])

  // If the recorded workspace is absent locally, create a separately titled
  // workspace at that directory instead of attaching to an unrelated owner.
  const before = host.registry.entities.size
  const createdResult = await __hostTestInternals.importArchive(host.ctx, packageFor('session-restore-new'), canonicalShared, {
    preserveSubagent: true, recordedWorkspaceId: 'ws-not-here', recordedWorkspaceTitle: '另一台机器的工作区',
  })
  assert.equal(createdResult.sessions[0].sessionId, 'session-restore-new')
  assert.equal(host.registry.entities.size, before + 1)
  const created = [...host.registry.entities.values()].find(entity => entity.id !== dsh.id && entity.id !== vibe.id)
  assert.equal(created.title, '另一台机器的工作区')
  assert.deepEqual(created.sessionIds, ['session-restore-new'])
  assert.deepEqual(dsh.sessionIds, ['session-restore-dsh'])
  assert.deepEqual(vibe.sessionIds, ['session-restore-vibe'])
})

test('restore preparation and import create a missing shared-directory workspace separately', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-restore-missing-shared-'))
  const shared = join(root, 'shared')
  const unrelated = join(root, 'unrelated-existing-directory')
  await mkdir(shared, { recursive: true })
  await mkdir(unrelated, { recursive: true })
  const canonicalShared = await realpath(shared)
  const canonicalUnrelated = await realpath(unrelated)
  const host = makeModernHost(root, [canonicalShared])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const existing = [...host.registry.entities.values()][0]
  existing.title = 'DeepSeek Harness'
  assert.equal(existing.path, canonicalShared)

  const createCalls = []
  const baseCreate = host.registry.create.bind(host.registry)
  host.registry.create = async function (path, title) {
    createCalls.push({ path, title })
    return baseCreate(path, title)
  }

  // Machine B only has DeepSeek Harness at the shared directory. Its Vibe
  // Coding workspace was removed, while machine A's backup still records it.
  const manifest = {
    workspaceKey: workspaceKey(canonicalShared),
    workspaceId: 'ws-source-vibe',
    title: 'Vibe Coding',
    path: canonicalShared,
    directories: [canonicalShared],
    // Older backups embedded every environment and could name a polluted
    // defaultEnvironmentId. Only directories belonging to this workspace may
    // be restored; another existing directory must not leak into the new one.
    defaultEnvironmentId: 'env-polluted-other-workspace',
    environments: [{ id: 'env-polluted-other-workspace', resources: [{ kind: 'dir', path: canonicalShared }, { kind: 'dir', path: canonicalUnrelated }] }],
    sessionIds: ['session-restore-prepared-vibe'],
  }
  const preparation = await __hostTestInternals.prepareRestoreWorkspaces(host.ctx, [manifest])
  assert.equal(preparation.created.length, 1, JSON.stringify(preparation.warnings))
  assert.equal(preparation.skipped.length, 0)
  const vibeId = preparation.created[0]
  assert.notEqual(vibeId, existing.id)
  const vibe = host.registry.entities.get(vibeId)
  assert.equal(vibe.title, 'Vibe Coding')
  assert.deepEqual(vibe.sessionIds, [])
  assert.deepEqual(host.registry.environments.get(vibe.defaultEnvironmentId).resources, [{ kind: 'dir', path: canonicalShared }])
  assert.equal(preparation.resourcesRestored.length, 0, 'a polluted environment table never adds another workspace directory')
  assert.equal(createCalls.length, 1)
  assert.notEqual(createCalls[0].path, canonicalShared, 'creation uses a private staging directory for the shared main directory')
  assert.equal(existsSync(createCalls[0].path), false, 'the empty staging directory is removed')

  // Existing DeepSeek Harness keeps its identity, title, resources and empty
  // accounting. The restored session goes to the newly created Vibe Coding.
  assert.equal(existing.title, 'DeepSeek Harness')
  assert.deepEqual(workspaceDirectoriesForTest(host, existing), [canonicalShared])
  assert.deepEqual(existing.sessionIds, [])
  const header = { type: 'session', version: 4, id: 'session-restore-prepared-vibe', cwd: canonicalShared, createdAt: 1, isSeeded: false, delegationDepth: 0 }
  const text = JSON.stringify(header) + '\n' + JSON.stringify({ type: 'event', seq: 1, time: 2, data: {} }) + '\n'
  const archive = writeArchive('zip', [
    { name: 'session/' + LOG_NAME, data: encodeLog(text, true) },
    { name: 'session/manifest.json', data: Buffer.from(JSON.stringify({
      schema: 1, kind: 'dsh-session-export', formatVersion: 2, sessionId: header.id, title: 'Restored Vibe session', version: 4,
      createdAt: 1, cwd: canonicalShared, parentSession: null, origin: null, isSeeded: false, delegationDepth: 0, archived: false,
      logName: LOG_NAME, attachments: [], missingAttachments: [], draftName: null,
      workspace: { workspaceId: 'ws-source-vibe', title: 'Vibe Coding', path: canonicalShared, directories: [canonicalShared] },
    }), 'utf8') },
  ])
  const restored = await __hostTestInternals.importArchive(host.ctx, archive, canonicalShared, {
    preserveSubagent: true, recordedWorkspaceId: 'ws-source-vibe', recordedWorkspaceTitle: 'Vibe Coding',
  })
  assert.equal(restored.sessions[0].sessionId, header.id)
  assert.deepEqual(vibe.sessionIds, [header.id])
  assert.deepEqual(existing.sessionIds, [])
  assert.equal(existing.title, 'DeepSeek Harness')
  assert.equal(host.registry.environments.get(vibe.defaultEnvironmentId).resources[0].path, canonicalShared)
  assert.equal(createCalls.length, 1, 'import reuses the workspace prepared for this backup identity')
})

function workspaceDirectoriesForTest(host, entity) {
  const environment = host.registry.environments.get(entity.defaultEnvironmentId)
  return environment.resources.filter(resource => resource.kind === 'dir').map(resource => resource.path)
}

test('restore rolls back a separate staged workspace when its main directory cannot be assigned', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-restore-rollback-'))
  const shared = join(root, 'shared')
  await mkdir(shared, { recursive: true })
  const canonicalShared = await realpath(shared)
  const host = makeModernHost(root, [canonicalShared])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const existing = [...host.registry.entities.values()][0]
  existing.title = 'DeepSeek Harness'
  const createCalls = []
  const baseCreate = host.registry.create.bind(host.registry)
  host.registry.create = async function (path, title) {
    createCalls.push({ path, title })
    return baseCreate(path, title)
  }
  const originalSetResources = host.registry.environments.setResources
  host.registry.environments.setResources = async function () { throw new Error('simulated environment update failure') }

  const header = { type: 'session', version: 4, id: 'session-restore-rollback', cwd: canonicalShared, createdAt: 1, isSeeded: false, delegationDepth: 0 }
  const text = JSON.stringify(header) + '\n' + JSON.stringify({ type: 'event', seq: 1, time: 2, data: {} }) + '\n'
  const archive = writeArchive('zip', [
    { name: 'session/' + LOG_NAME, data: encodeLog(text, true) },
    { name: 'session/manifest.json', data: Buffer.from(JSON.stringify({
      schema: 1, kind: 'dsh-session-export', formatVersion: 2, sessionId: header.id, title: 'Will fail', version: 4,
      createdAt: 1, cwd: canonicalShared, parentSession: null, origin: null, isSeeded: false, delegationDepth: 0, archived: false,
      logName: LOG_NAME, attachments: [], missingAttachments: [], draftName: null,
      workspace: { workspaceId: 'ws-source-vibe', title: 'Vibe Coding', path: canonicalShared, directories: [canonicalShared] },
    }), 'utf8') },
  ])
  await assert.rejects(
    () => __hostTestInternals.importArchive(host.ctx, archive, canonicalShared, {
      preserveSubagent: true, recordedWorkspaceId: 'ws-source-vibe', recordedWorkspaceTitle: 'Vibe Coding',
    }),
    error => error && error.code === 'target-register-failed' && /simulated environment update failure/.test(error.message),
  )
  assert.equal(createCalls.length, 1)
  assert.notEqual(createCalls[0].path, canonicalShared)
  assert.equal(existsSync(createCalls[0].path), false, 'staging directory is cleaned after failure')
  assert.deepEqual([...host.registry.entities.values()].map(entity => entity.id), [existing.id], 'the incomplete new workspace was rolled back')
  assert.equal(existing.title, 'DeepSeek Harness')
  assert.deepEqual(workspaceDirectoriesForTest(host, existing), [canonicalShared])
  assert.deepEqual(existing.sessionIds, [])
  assert.equal((await host.listLogs()).length, 0, 'no session was written')
  host.registry.environments.setResources = originalSetResources
})

test('host move carries nested subagent and side contexts with the root on DSH 0.4', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-move-contexts-modern-'))
  const workspaceA = join(root, 'workspace-a')
  const workspaceB = join(root, 'workspace-b')
  await mkdir(workspaceA, { recursive: true })
  await mkdir(workspaceB, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const canonicalB = await realpath(workspaceB)
  const host = makeModernHost(root, [canonicalA, canonicalB])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const [entityA, entityB] = [...host.registry.entities.values()]

  const parent = 'session-00000000-0000-4000-8000-00000000d001'
  const child = '11111111-1111-4111-8111-111111111d01'
  const grand = '22222222-2222-4222-8222-222222222d01'
  const side = '33333333-3333-4333-8333-333333333d01'
  const fork = 'session-44444444-4444-4444-8444-444444444d01'
  const other = 'session-55555555-5555-4555-8555-555555555d01'
  const otherChild = '66666666-6666-4666-8666-666666666d01'

  await writeSession(root, ordinaryHeader(parent, canonicalA, 100), eventLines([plainMessage(1797000000101, '父会话')]))
  await writeSession(root, contextHeader(child, parent, canonicalA, 110), subagentEvents('一级子任务', 'child body'))
  await writeSession(root, contextHeader(grand, child, canonicalA, 120, { depth: 2 }), subagentEvents('二级子任务', 'grand body'))
  await writeSession(root, contextHeader(side, parent, canonicalA, 130, { origin: 'side' }), subagentEvents('侧聊', 'side body'))
  await writeSession(root, ordinaryHeader(fork, canonicalA, 140, { parentSession: parent }), eventLines([plainMessage(1797000000141, '独立分叉')]))
  await writeSession(root, ordinaryHeader(other, canonicalA, 150), eventLines([plainMessage(1797000000151, '其他根会话')]))
  await writeSession(root, contextHeader(otherChild, other, canonicalA, 160), subagentEvents('其他父会话的子任务', 'other child body'))
  entityA.sessionIds.push(parent, fork, other)

  const moved = await host.call('move', { ids: [parent], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(moved.status, 200, JSON.stringify(moved.json))
  assert.equal(moved.json.targetWorkspaceId, entityB.id)
  const item = moved.json.results[0]
  assert.equal(item.ok, true, JSON.stringify(item))
  assert.equal(item.value.moved, true)
  assert.equal(item.value.to, canonicalB)
  assert.equal(item.value.workspaceId, entityB.id)
  assert.equal(item.value.contextsMoved, 3, 'child, grandchild and side context all relocate')
  assert.deepEqual(item.value.contexts.map(entry => entry.sessionId).sort(), [child, grand, side].sort())
  for (const entry of item.value.contexts) {
    assert.equal(entry.moved, true, JSON.stringify(entry))
    assert.equal(entry.to, canonicalB)
  }
  assert.equal(item.value.warnings, undefined)
  assert.deepEqual([...entityA.sessionIds].sort(), [fork, other].sort(), 'dependent contexts are never workspace members; only the ordinary root and fork stay')
  assert.deepEqual([...entityB.sessionIds], [parent], 'only the moved root is accounted to the destination workspace')

  const logs = await host.listLogs()
  const byId = new Map(logs.map(entry => [entry.header.id, entry]))
  for (const movedId of [parent, child, grand, side]) {
    const entry = byId.get(movedId)
    assert.equal(entry.header.cwd, canonicalB, `${movedId} header cwd follows the root`)
    assert.ok(entry.logPath.includes(projectKey(canonicalB)), `${movedId} log lives in the destination bucket`)
  }
  assert.equal(byId.get(child).header.parentSession, parent)
  assert.equal(byId.get(grand).header.parentSession, child)
  assert.equal(byId.get(side).header.parentSession, parent)
  assert.equal(byId.get(child).header.origin, 'subagent')
  assert.equal(byId.get(grand).header.origin, 'subagent')
  assert.equal(byId.get(side).header.origin, 'side')
  assert.equal(host.registry.headers.get(child).cwd, canonicalB, 'the registry header index follows the relocated context')
  assert.equal(host.registry.headers.get(grand).cwd, canonicalB)

  // Ordinary forks and other trees stay exactly where they were.
  for (const stayId of [fork, other, otherChild]) {
    const entry = byId.get(stayId)
    assert.equal(entry.header.cwd, canonicalA, `${stayId} is not part of the moved tree`)
    assert.ok(entry.logPath.includes(projectKey(canonicalA)), `${stayId} stays in the source bucket`)
  }
  assert.equal(byId.get(fork).header.parentSession, parent, 'an ordinary fork keeps its recorded source id')

  const listed = await host.call('list', {})
  assert.equal(listed.status, 200)
  const rows = new Map(listed.json.sessions.map(row => [row.id, row]))
  assert.equal(rows.get(parent).workspaceId, entityB.id)
  assert.equal(rows.get(child).workspaceId, entityB.id, 'subagent context is attributed through its moved root')
  assert.equal(rows.get(grand).workspaceId, entityB.id)
  assert.equal(rows.get(child).parentSessionId, parent)
  assert.equal(rows.get(grand).rootSessionId, parent)
  assert.equal(rows.get(otherChild).workspaceId, entityA.id)

  const again = await host.call('move', { ids: [parent], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(again.status, 200)
  assert.equal(again.json.results[0].ok, false)
  assert.equal(again.json.results[0].error.code, 'already-in-workspace', 'nothing left to relocate is a no-op')

  const sideAlone = await host.call('move', { ids: [side], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(sideAlone.status, 200)
  assert.equal(sideAlone.json.results[0].ok, false)
  assert.equal(sideAlone.json.results[0].error.code, 'subagent-context', 'a side context cannot be moved on its own')
  assert.deepEqual([...entityB.sessionIds], [parent], 'rejecting a solo side move never adds it to workspace accounting')
})

test('host move finishes relocating stranded subagent contexts when the root already sits in the destination', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-move-contexts-heal-'))
  const workspaceA = join(root, 'workspace-a')
  const workspaceB = join(root, 'workspace-b')
  await mkdir(workspaceA, { recursive: true })
  await mkdir(workspaceB, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const canonicalB = await realpath(workspaceB)
  const host = makeModernHost(root, [canonicalA, canonicalB])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const [, entityB] = [...host.registry.entities.values()]

  const parent = 'session-00000000-0000-4000-8000-00000000d101'
  const stranded = '11111111-1111-4111-8111-111111111d11'
  const settled = '22222222-2222-4222-8222-222222222d11'
  // Reproduces the state left by an older version: the root and one context
  // already live in B, while another context is still stranded in A.
  await writeSession(root, ordinaryHeader(parent, canonicalB, 100), eventLines([plainMessage(1797000000101, '已移动的父会话')]))
  await writeSession(root, contextHeader(stranded, parent, canonicalA, 110), subagentEvents('遗留在旧桶的子任务', 'stranded body'))
  await writeSession(root, contextHeader(settled, parent, canonicalB, 120), subagentEvents('已在目标桶的子任务', 'settled body'))
  entityB.sessionIds.push(parent)
  const rootLogBefore = (await host.listLogs()).find(entry => entry.header.id === parent).logPath

  const repaired = await host.call('move', { ids: [parent], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(repaired.status, 200, JSON.stringify(repaired.json))
  const item = repaired.json.results[0]
  assert.equal(item.ok, true, JSON.stringify(item))
  assert.equal(item.value.moved, false, 'the root log itself was already in place')
  assert.equal(item.value.workspaceId, entityB.id)
  assert.equal(item.value.contextsMoved, 1)
  const entries = new Map(item.value.contexts.map(entry => [entry.sessionId, entry]))
  assert.equal(entries.get(stranded).moved, true)
  assert.equal(entries.get(settled).moved, false)
  assert.equal(item.value.warnings, undefined)
  assert.deepEqual([...entityB.sessionIds], [parent], 'healing contexts does not double-account the root')
  assert.equal((await host.listLogs()).find(entry => entry.header.id === parent).logPath, rootLogBefore, 'the root log stays untouched')

  const logs = new Map((await host.listLogs()).map(entry => [entry.header.id, entry]))
  assert.equal(logs.get(stranded).header.cwd, canonicalB)
  assert.ok(logs.get(stranded).logPath.includes(projectKey(canonicalB)))
  assert.equal(logs.get(stranded).header.parentSession, parent)
  assert.equal(logs.get(settled).header.cwd, canonicalB)
  assert.equal(host.registry.headers.get(stranded).cwd, canonicalB)
  assert.equal(host.registry.headers.get(settled), undefined, 'an unchanged context is not rewritten unnecessarily')

  const again = await host.call('move', { ids: [parent], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(again.status, 200)
  assert.equal(again.json.results[0].ok, false)
  assert.equal(again.json.results[0].error.code, 'already-in-workspace')
})

test('host move refuses while a dependent subagent is running and leaves the whole tree in place', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-move-contexts-running-'))
  const workspaceA = join(root, 'workspace-a')
  const workspaceB = join(root, 'workspace-b')
  await mkdir(workspaceA, { recursive: true })
  await mkdir(workspaceB, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const canonicalB = await realpath(workspaceB)
  const host = makeModernHost(root, [canonicalA, canonicalB])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const [entityA, entityB] = [...host.registry.entities.values()]

  const parent = 'session-00000000-0000-4000-8000-00000000d201'
  const child = '11111111-1111-4111-8111-111111111d21'
  await writeSession(root, ordinaryHeader(parent, canonicalA, 100), eventLines([plainMessage(1797000000101, '父会话')]))
  await writeSession(root, contextHeader(child, parent, canonicalA, 110), subagentEvents('仍在运行的子任务', 'child body'))
  entityA.sessionIds.push(parent)

  // If the durable listing is unavailable we must not silently move only the
  // root and leave its contexts behind.
  const originalList = host.services.sessionPersistence.list
  host.services.sessionPersistence.list = async function () { throw new Error('session index unavailable') }
  const beforeListing = (await host.listLogs()).map(entry => [entry.header.id, entry.header.cwd, entry.logPath]).sort()
  const unlisted = await host.call('move', { ids: [parent], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(unlisted.status, 200, JSON.stringify(unlisted.json))
  assert.equal(unlisted.json.results[0].ok, false)
  assert.equal(unlisted.json.results[0].error.code, 'context-move-failed')
  assert.deepEqual((await host.listLogs()).map(entry => [entry.header.id, entry.header.cwd, entry.logPath]).sort(), beforeListing,
    'an unavailable context listing aborts before touching any file')
  assert.deepEqual([...entityA.sessionIds], [parent])
  assert.deepEqual([...entityB.sessionIds], [])
  host.services.sessionPersistence.list = originalList

  host.running.add(child)

  const before = (await host.listLogs()).map(entry => [entry.header.id, entry.header.cwd, projectKey(entry.header.cwd), entry.logPath]).sort()
  const blocked = await host.call('move', { ids: [parent], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(blocked.status, 200, JSON.stringify(blocked.json))
  const item = blocked.json.results[0]
  assert.equal(item.ok, false)
  assert.equal(item.error.code, 'session-running')
  assert.match(item.error.message, new RegExp(child))
  assert.deepEqual((await host.listLogs()).map(entry => [entry.header.id, entry.header.cwd, projectKey(entry.header.cwd), entry.logPath]).sort(), before,
    'preflight refusal leaves both the root and the running context untouched')
  assert.deepEqual([...entityA.sessionIds], [parent])
  assert.deepEqual([...entityB.sessionIds], [])
  assert.equal(host.registry.headers.get(parent), undefined, 'the root header index is not updated before preflight succeeds')

  host.running.delete(child)
  const moved = await host.call('move', { ids: [parent], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(moved.status, 200, JSON.stringify(moved.json))
  const done = moved.json.results[0]
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(done.value.contextsMoved, 1)
  assert.deepEqual([...entityA.sessionIds], [])
  assert.deepEqual([...entityB.sessionIds], [parent])
  const logs = new Map((await host.listLogs()).map(entry => [entry.header.id, entry]))
  for (const id of [parent, child]) {
    assert.equal(logs.get(id).header.cwd, canonicalB)
    assert.ok(logs.get(id).logPath.includes(projectKey(canonicalB)))
  }
})

test('host move cascades subagent contexts on DSH 0.3 single-directory workspaces', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsme-move-contexts-legacy-'))
  const workspaceA = join(root, 'workspace-a')
  const workspaceB = join(root, 'workspace-b')
  await mkdir(workspaceA, { recursive: true })
  await mkdir(workspaceB, { recursive: true })
  const canonicalA = await realpath(workspaceA)
  const canonicalB = await realpath(workspaceB)
  const host = makeHost(root, [canonicalA, canonicalB])
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const entityA = host.registry.get(canonicalA)
  const entityB = host.registry.get(canonicalB)

  const parent = 'session-00000000-0000-4000-8000-00000000d301'
  const child = '11111111-1111-4111-8111-111111111d31'
  const grand = '22222222-2222-4222-8222-222222222d31'
  await writeSession(root, ordinaryHeader(parent, canonicalA, 100), eventLines([plainMessage(1797000000101, '旧版父会话')]))
  await writeSession(root, contextHeader(child, parent, canonicalA, 110), subagentEvents('旧版子任务', 'child body'))
  await writeSession(root, contextHeader(grand, child, canonicalA, 120, { depth: 2 }), subagentEvents('旧版孙任务', 'grand body'))
  entityA.sessionIds.push(parent)

  const moved = await host.call('move', { ids: [parent], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(moved.status, 200, JSON.stringify(moved.json))
  assert.equal(moved.json.targetWorkspaceId, entityB.id)
  const item = moved.json.results[0]
  assert.equal(item.ok, true, JSON.stringify(item))
  assert.equal(item.value.moved, true)
  assert.equal(item.value.workspaceId, entityB.id)
  assert.equal(item.value.contextsMoved, 2)
  assert.deepEqual(item.value.contexts.map(entry => entry.sessionId).sort(), [child, grand].sort())
  assert.equal(item.value.warnings, undefined)
  assert.deepEqual([...entityA.sessionIds], [])
  assert.deepEqual([...entityB.sessionIds], [parent], 'legacy workspace accounts only the root, never its subagent contexts')

  const logs = new Map((await host.listLogs()).map(entry => [entry.header.id, entry]))
  for (const id of [parent, child, grand]) {
    assert.equal(logs.get(id).header.cwd, canonicalB)
    assert.ok(logs.get(id).logPath.includes(projectKey(canonicalB)))
  }
  assert.equal(logs.get(child).header.parentSession, parent)
  assert.equal(logs.get(grand).header.parentSession, child)
  assert.equal(host.registry.headers.get(parent).cwd, canonicalB)
  assert.equal(host.registry.headers.get(child).cwd, canonicalB)
  assert.equal(host.registry.headers.get(grand).cwd, canonicalB)
  assert.equal(host.registry.sessionPaths.get(parent), canonicalB)
  assert.equal(host.registry.sessionPaths.get(child), canonicalB, 'legacy path index follows the context too')
  assert.equal(host.registry.sessionPaths.get(grand), canonicalB)

  const listed = await host.call('list', {})
  assert.equal(listed.status, 200)
  const rows = new Map(listed.json.sessions.map(row => [row.id, row]))
  assert.equal(rows.get(parent).workspaceId, entityB.id)
  assert.equal(rows.get(child).workspaceId, entityB.id)
  assert.equal(rows.get(grand).workspaceId, entityB.id)
  assert.equal(rows.get(grand).rootSessionId, parent)

  const again = await host.call('move', { ids: [parent], targetWorkspaceId: entityB.id, targetPath: canonicalB })
  assert.equal(again.status, 200)
  assert.equal(again.json.results[0].ok, false)
  assert.equal(again.json.results[0].error.code, 'already-in-workspace')
})
