import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import {
  apply,
  decodeLog,
  encodeLog,
  encodeSegment,
  projectKey,
  sessionLogName,
} from '../lib/host.js'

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
    async create(path) { return makeEntity(this, path) },
    async archiveSession(id) {
      if (!this.archivedSessionIds.includes(id)) this.archivedSessionIds.push(id)
    },
    async unarchiveSession(id) {
      this.archivedSessionIds = this.archivedSessionIds.filter(value => value !== id)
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
  return { root, registry, routes, services, running, call, listLogs: () => listLogs(root) }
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
