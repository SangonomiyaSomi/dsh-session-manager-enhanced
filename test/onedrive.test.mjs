import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readArchive } from '../lib/archive.js'
import { main as cliMain } from '../lib/sync-cli.js'
import { decodeLog, encodeLog, encodeSegment, projectKey } from '../lib/log-format.js'
import {
  buildSessionPackage,
  configFile,
  indexFile,
  listOneDriveFolders,
  normalizeConfig,
  oneDriveRoots,
  preferencesFile,
  readConfig,
  readIndex,
  readPreferences,
  readState,
  runBackup,
  runRestore,
  saveLocalPreferencesFromView,
  scanLocalSessions,
  syncStatus,
  testConnection,
  writeConfig,
} from '../lib/sync.js'

// ---------------------------------------------------------------------------
// Fixtures: two independent "machines" sharing one OneDrive folder.
// ---------------------------------------------------------------------------

function machineEnv(home, oneDriveRoot) {
  return { ...process.env, DSH_HOME: home, DSH_SYNC_ONEDRIVE_ROOT: oneDriveRoot }
}

async function createMachine(root, name, oneDriveRoot, workspaceName) {
  const dir = join(root, name)
  const home = join(dir, 'dsh-home')
  const sessions = join(home, 'sessions')
  const workspace = join(dir, workspaceName)
  await mkdir(sessions, { recursive: true })
  await mkdir(workspace, { recursive: true })
  return { name, home, sessions, workspace, env: machineEnv(home, oneDriveRoot) }
}

async function setupCloud(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-onedrive-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const oneDriveRoot = join(root, 'OneDrive')
  const repo = join(oneDriveRoot, 'DSH-Session-Sync')
  await mkdir(oneDriveRoot, { recursive: true })
  const A = await createMachine(root, 'A', oneDriveRoot, 'A-workspace')
  const B = await createMachine(root, 'B', oneDriveRoot, 'B-workspace')
  return { root, oneDriveRoot, repo, A, B }
}

function oneDriveConfig(localDir, extra = {}) {
  return {
    provider: 'onedrive',
    localDir,
    remoteUrl: '',
    branch: 'main',
    authMode: 'credential',
    deleteMode: 'keep',
    autoBackup: false,
    autoRestore: false,
    scope: 'all',
    workspacePaths: [],
    includeAttachments: true,
    fallbackWorkspacePath: '',
    restoreDeleted: false,
    ...extra,
  }
}

function backupOptions(machine, extra = {}) {
  return { sessionsRoot: machine.sessions, dshHome: machine.home, env: machine.env, ...extra }
}

function restoreOptions(machine, extra = {}) {
  return {
    sessionsRoot: machine.sessions,
    dshHome: machine.home,
    env: machine.env,
    importSession: (buffer, target) => importFromZip(machine, buffer, target),
    archiveLocal: (id, archived) => archiveLocal(machine, id, archived),
    deleteLocal: id => deleteLocal(machine, id),
    ...extra,
  }
}

async function readRegistry(machine) {
  return JSON.parse(await readFile(join(machine.home, 'storages', 'workspace.json'), 'utf8'))
}

async function writeRegistry(machine, ids, archived = [], pinned = []) {
  await mkdir(join(machine.home, 'storages'), { recursive: true })
  await writeFile(join(machine.home, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: archived, pinnedSessionIds: pinned },
    tables: { workspaces: { w1: { id: 'w1', path: machine.workspace, title: 'WS ' + machine.name, sessionIds: ids } } },
  }, null, 2))
}

function header(id, cwd) {
  return { version: 4, id, cwd, createdAt: '2026-01-01T00:00:00.000Z', isSeeded: false }
}

async function writeSession(machine, id, body) {
  const dir = join(machine.sessions, projectKey(machine.workspace), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  const titleEvent = { type: 'session/title', seq: 2, time: 1797000000000, data: { title: String(body || id).trim(), messageSeqs: [], source: { kind: 'user' } } }
  const text = JSON.stringify(header(id, machine.workspace)) + '\n' + JSON.stringify({ type: 'message', text: body }) + '\n' + JSON.stringify(titleEvent) + '\n'
  await writeFile(join(dir, 'session.jsonl.zstd'), encodeLog(text, true))
  return dir
}

async function findSessionDir(machine, id) {
  let projects = []
  try { projects = await readdir(machine.sessions, { withFileTypes: true }) } catch { return null }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const dir = join(machine.sessions, project.name, encodeSegment(id))
    if (existsSync(dir)) return dir
  }
  return null
}

async function localBody(machine, id) {
  const dir = await findSessionDir(machine, id)
  assert.ok(dir, 'local session exists: ' + id)
  const raw = await readFile(join(dir, 'session.jsonl.zstd'))
  return decodeLog(raw, true).split('\n')[1]
}

async function writeTitledSession(machine, id, texts, titles) {
  const dir = join(machine.sessions, projectKey(machine.workspace), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  const lines = [JSON.stringify(header(id, machine.workspace))]
  let seq = 1
  for (const entry of titles) {
    const title = typeof entry === 'string' ? entry : entry.title
    const provider = typeof entry === 'object' && entry !== null && entry.kind === 'provider'
    lines.push(JSON.stringify({
      type: 'session/title', seq: seq++, time: 1797000000000 + seq,
      data: {
        title,
        messageSeqs: [],
        source: provider ? { kind: 'provider', provider: 'stub-title-provider' } : { kind: 'user' },
      },
    }))
  }
  for (const text of texts) lines.push(JSON.stringify({ type: 'message', text }))
  await writeFile(join(dir, 'session.jsonl.zstd'), encodeLog(lines.join('\n') + '\n', true))
  return dir
}

// A realistic subagent context: no session/title event, origin subagent, a
// parent link and the durable descriptor DSH uses to identify the child.
async function writeSubagentSession(machine, id, parentId, label, texts = ['subagent task']) {
  const dir = join(machine.sessions, projectKey(machine.workspace), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  const lines = [JSON.stringify({
    type: 'session',
    version: 4,
    id,
    cwd: machine.workspace,
    createdAt: '2026-01-02T00:00:00.000Z',
    isSeeded: false,
    delegationDepth: 1,
    origin: 'subagent',
    parentSession: parentId,
    agentPreset: 'standard',
  })]
  lines.push(JSON.stringify({ type: 'subagent/descriptor', seq: 0, time: 1797000000000, data: { version: 3, mode: 'continuable', provider: 'stub-subagent', label } }))
  let seq = 1
  for (const text of texts) lines.push(JSON.stringify({ type: 'user/message', seq: seq++, time: 1797000000000 + seq, data: { text } }))
  await writeFile(join(dir, 'session.jsonl.zstd'), encodeLog(lines.join('\n') + '\n', true))
  return dir
}

// Test stand-in for the host's preserve-subagent restore path: a subagent
// archive keeps its header lineage, is written into the target workspace
// bucket and is never added to that workspace's durable account list.
async function importPreservingSubagent(machine, buffer, target) {
  const entries = readArchive(buffer)
  const manifestEntry = entries.find(entry => entry.name === 'session/manifest.json')
  assert.ok(manifestEntry, 'package has a manifest')
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'))
  if (manifest.subagent !== true) return importFromZip(machine, buffer, target)
  const logEntry = entries.find(entry => entry.name === 'session/' + manifest.logName)
  assert.ok(logEntry, 'package has the session log')
  const compressed = manifest.logName.endsWith('.zstd')
  const plain = decodeLog(logEntry.data, compressed)
  const newline = plain.indexOf('\n')
  const parsedHeader = JSON.parse(plain.slice(0, newline))
  assert.equal(parsedHeader.origin, 'subagent')
  assert.equal(parsedHeader.parentSession, manifest.parentSession)
  const nextHeader = { ...parsedHeader, cwd: target }
  const dir = join(machine.sessions, projectKey(target), encodeSegment(parsedHeader.id))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, manifest.logName), encodeLog(JSON.stringify(nextHeader) + plain.slice(newline), compressed))
  return {
    ok: true,
    sessions: [{ sessionId: parsedHeader.id, cwd: target, logName: manifest.logName, archived: false, subagent: true, parentSessionId: parsedHeader.parentSession, delegationDepth: parsedHeader.delegationDepth }],
    drafts: [],
  }
}

async function appendUserTitle(machine, id, title) {
  const dir = await findSessionDir(machine, id)
  const raw = await readFile(join(dir, 'session.jsonl.zstd'))
  const text = decodeLog(raw, true)
  const lines = text.split('\n').filter(Boolean)
  let maxSeq = 0
  for (const line of lines) {
    try { maxSeq = Math.max(maxSeq, Number(JSON.parse(line).seq) || 0) } catch { /* header has no seq */ }
  }
  lines.push(JSON.stringify({ type: 'session/title', seq: maxSeq + 1, time: Date.now(), data: { title, messageSeqs: [], source: { kind: 'user' } } }))
  await writeFile(join(dir, 'session.jsonl.zstd'), encodeLog(lines.join('\n') + '\n', true))
}

async function titlesOf(machine, id) {
  const dir = await findSessionDir(machine, id)
  assert.ok(dir, 'local session exists: ' + id)
  const raw = await readFile(join(dir, 'session.jsonl.zstd'))
  const out = []
  for (const line of decodeLog(raw, true).split('\n').slice(1)) {
    if (!line) continue
    const event = JSON.parse(line)
    if (event.type === 'session/title') out.push({ title: event.data.title, kind: event.data.source.kind })
  }
  return out
}

async function localLogText(machine, id) {
  const dir = await findSessionDir(machine, id)
  assert.ok(dir, 'local session exists: ' + id)
  return decodeLog(await readFile(join(dir, 'session.jsonl.zstd')), true)
}

async function listFiles(dir, prefix = '') {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? prefix + '/' + entry.name : entry.name
    if (entry.isDirectory()) out.push(...await listFiles(join(dir, entry.name), rel))
    else out.push(rel)
  }
  return out
}

// A small stand-in for the real host importer: rewrites the header cwd to the
// target workspace, writes the log there, registers the session and applies
// the archive flag, just like lib/host.js does during a real restore.
async function importFromZip(machine, buffer, target) {
  const entries = readArchive(buffer)
  const manifestEntry = entries.find(entry => entry.name === 'session/manifest.json')
  assert.ok(manifestEntry, 'package has a manifest')
  const manifest = JSON.parse(manifestEntry.data.toString('utf8'))
  const logEntry = entries.find(entry => entry.name === 'session/' + manifest.logName)
  assert.ok(logEntry, 'package has the session log')
  const compressed = manifest.logName.endsWith('.zstd')
  const plain = decodeLog(logEntry.data, compressed)
  const newline = plain.indexOf('\n')
  const parsedHeader = JSON.parse(plain.slice(0, newline))
  const id = parsedHeader.id
  const nextHeader = { ...parsedHeader, cwd: target }
  const dir = join(machine.sessions, projectKey(target), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, manifest.logName), encodeLog(JSON.stringify(nextHeader) + plain.slice(newline), compressed))
  for (const entry of entries) {
    if (!entry.name.startsWith('attachments/v1/')) continue
    const rel = entry.name.slice('attachments/v1/'.length)
    if (!rel) continue
    const destination = join(machine.home, 'attachments', 'v1', ...rel.split('/'))
    await mkdir(join(destination, '..'), { recursive: true })
    await writeFile(destination, entry.data)
  }
  const registry = await readRegistry(machine)
  let entity = Object.values(registry.tables.workspaces).find(item => item.path === target)
  if (!entity) {
    entity = { id: 'auto-ws', path: target, title: 'Auto', sessionIds: [] }
    registry.tables.workspaces[entity.id] = entity
  }
  if (!entity.sessionIds.includes(id)) entity.sessionIds.push(id)
  const archived = new Set(registry.global.archivedSessionIds || [])
  if (manifest.archived === true) archived.add(id)
  else archived.delete(id)
  registry.global.archivedSessionIds = [...archived]
  await writeFile(join(machine.home, 'storages', 'workspace.json'), JSON.stringify(registry, null, 2))
  return { ok: true, sessions: [{ sessionId: id, cwd: target, logName: manifest.logName, archived: manifest.archived === true }], drafts: [] }
}

async function deleteLocal(machine, id) {
  const dir = await findSessionDir(machine, id)
  if (dir) await rm(dir, { recursive: true, force: true })
  const registry = await readRegistry(machine)
  for (const entity of Object.values(registry.tables.workspaces)) {
    entity.sessionIds = (entity.sessionIds || []).filter(item => item !== id)
  }
  registry.global.archivedSessionIds = (registry.global.archivedSessionIds || []).filter(item => item !== id)
  await writeFile(join(machine.home, 'storages', 'workspace.json'), JSON.stringify(registry, null, 2))
}

async function archiveLocal(machine, id, archived) {
  const registry = await readRegistry(machine)
  const ids = new Set(registry.global.archivedSessionIds || [])
  if (archived) ids.add(id)
  else ids.delete(id)
  registry.global.archivedSessionIds = [...ids]
  await writeFile(join(machine.home, 'storages', 'workspace.json'), JSON.stringify(registry, null, 2))
}

// ---------------------------------------------------------------------------
// Tests.
// ---------------------------------------------------------------------------

test('OneDrive: backup on A restores on B, and backup on B restores back on A', async (t) => {
  const { repo, oneDriveRoot, A, B } = await setupCloud(t)
  const cfgA = oneDriveConfig(repo, { fallbackWorkspacePath: A.workspace })
  // A and B keep their workspaces at different absolute paths; B restores
  // sessions from A into a local fallback workspace.
  const cfgB = oneDriveConfig(repo, { fallbackWorkspacePath: B.workspace })

  await writeSession(A, 'session-a', 'only A')
  await writeSession(A, 'session-shared', 'from A')
  await writeRegistry(A, ['session-a', 'session-shared'])

  // First backup creates the folder inside OneDrive. No Git is involved.
  const first = await runBackup(cfgA, backupOptions(A))
  assert.equal(first.ok, true)
  assert.equal(first.provider, 'onedrive')
  assert.equal(first.repo.provider, 'onedrive')
  assert.equal(first.repo.root, oneDriveRoot)
  assert.equal(first.counts.added, 2)
  assert.equal(first.counts.modified, 0)
  assert.equal(first.committed, false)
  assert.equal(first.pushed, false)
  assert.equal(existsSync(join(repo, '.git')), false)
  assert.equal(existsSync(join(repo, '.dsh-sync', 'index.json')), false, 'Git layout is not used for OneDrive')
  assert.equal(existsSync(indexFile(repo, 'onedrive')), true)
  assert.equal(existsSync(join(repo, 'dsh-sync', 'index.json')), true)
  const index = await readIndex(repo, 'onedrive')
  assert.equal(Object.keys(index.sessions).length, 2)
  assert.match(index.sessions['session-a'].archivePath, /^workspaces\/[0-9a-f]{16}\/sessions\/session-a\.zip$/)
  const zipPath = join(repo, ...index.sessions['session-a'].archivePath.split('/'))
  const manifest = JSON.parse(readArchive(await readFile(zipPath)).find(entry => entry.name === 'session/manifest.json').data.toString('utf8'))
  assert.equal(manifest.sessionId, 'session-a')
  assert.equal(manifest.archived, false)
  const files = await listFiles(repo)
  assert.equal(files.some(name => name.endsWith('.tmp')), false, 'atomic temporary files are cleaned up')
  assert.ok(files.includes('workspaces/' + index.sessions['session-a'].workspaceKey + '/workspace.json'))

  // Unchanged content does not rewrite archives or the index.
  const statBefore = await stat(indexFile(repo, 'onedrive'))
  const again = await runBackup(cfgA, backupOptions(A))
  assert.equal(again.ok, true)
  assert.equal(again.counts.unchanged, 2)
  assert.equal(again.counts.added, 0)
  assert.equal(again.counts.modified, 0)
  assert.equal((await stat(indexFile(repo, 'onedrive'))).mtimeMs, statBefore.mtimeMs)
  assert.equal((await readIndex(repo, 'onedrive')).updatedAt, index.updatedAt)

  // B sees the shared folder (as after OneDrive has downloaded it) and restores.
  // B's machine has no A-workspace directory: hide A's folder and give B its own registry.
  await rm(A.workspace, { recursive: true, force: true })
  await writeRegistry(B, [])
  const restored = await runRestore(cfgB, restoreOptions(B))
  assert.equal(restored.ok, true, JSON.stringify(restored.failed))
  assert.equal(restored.provider, 'onedrive')
  assert.equal(restored.repo.provider, 'onedrive')
  assert.equal(restored.counts.imported, 2)
  assert.equal(restored.counts.conflicts, 0)
  assert.equal(restored.counts.failed, 0)
  assert.equal(restored.remoteSessions, 2)
  assert.match(await localBody(B, 'session-a'), /only A/)
  assert.match(await localBody(B, 'session-shared'), /from A/)
  const registryB = await readRegistry(B)
  assert.deepEqual(Object.values(registryB.tables.workspaces)[0].sessionIds.slice().sort(), ['session-a', 'session-shared'])
  const headerB = decodeLog(await readFile(join(await findSessionDir(B, 'session-a'), 'session.jsonl.zstd')), true).split('\n')[0]
  assert.equal(JSON.parse(headerB).cwd, B.workspace)

  // Restoring again on B with nothing changed is a no-op, not a conflict and
  // not a stream of rewrites caused by the different workspace path.
  const restoredAgain = await runRestore(cfgB, restoreOptions(B))
  assert.equal(restoredAgain.ok, true)
  assert.equal(restoredAgain.counts.imported, 0)
  assert.equal(restoredAgain.counts.updated, 0)
  assert.equal(restoredAgain.counts.skipped, 2)
  assert.equal(restoredAgain.counts.conflicts, 0)

  // B edits a restored session, archives another and creates its own.
  await writeSession(B, 'session-a', 'edited on B')
  await writeSession(B, 'session-b', 'from B')
  await writeRegistry(B, ['session-a', 'session-shared', 'session-b'], ['session-shared'])
  const backupB = await runBackup(cfgB, backupOptions(B))
  assert.equal(backupB.ok, true)
  assert.equal(backupB.counts.added, 1)
  assert.equal(backupB.counts.modified, 1)
  assert.equal(backupB.counts.archived, 1)
  const indexB = await readIndex(repo, 'onedrive')
  assert.equal(Object.keys(indexB.sessions).length, 3)
  assert.equal(indexB.sessions['session-shared'].archived, true)
  assert.equal(indexB.sessions['session-b'].archived, false)

  // A now restores B's backup: session-b is new, the two existing sessions are updated.
  await mkdir(A.workspace, { recursive: true })
  await rm(B.workspace, { recursive: true, force: true })
  const restoreA = await runRestore(cfgA, restoreOptions(A))
  assert.equal(restoreA.ok, true, JSON.stringify(restoreA.failed))
  assert.equal(restoreA.counts.imported, 1)
  assert.equal(restoreA.counts.updated, 2)
  assert.equal(restoreA.counts.conflicts, 0)
  assert.equal(restoreA.counts.failed, 0)
  assert.match(await localBody(A, 'session-a'), /edited on B/)
  assert.match(await localBody(A, 'session-b'), /from B/)
  assert.match(await localBody(A, 'session-shared'), /from A/)
  const registryA = await readRegistry(A)
  assert.deepEqual(registryA.tables.workspaces.w1.sessionIds.slice().sort(), ['session-a', 'session-b', 'session-shared'])
  assert.deepEqual(registryA.global.archivedSessionIds.slice().sort(), ['session-shared'])
  assert.ok((await findSessionDir(A, 'session-b')).startsWith(join(A.sessions, projectKey(A.workspace))))

  // Stable again on A: the path difference must not cause repeated updates.
  const restoreAAgain = await runRestore(cfgA, restoreOptions(A))
  assert.equal(restoreAAgain.ok, true)
  assert.equal(restoreAAgain.counts.skipped, 3)
  assert.equal(restoreAAgain.counts.updated, 0)
  assert.equal(restoreAAgain.counts.imported, 0)
  assert.equal(restoreAAgain.counts.conflicts, 0)

  // After the first backup following a cross-path restore the archives are
  // re-based on A's paths once; the backup after that is fully incremental.
  const rebaseA = await runBackup(cfgA, backupOptions(A))
  assert.equal(rebaseA.ok, true)
  assert.equal(rebaseA.counts.modified, 3)
  const steadyA = await runBackup(cfgA, backupOptions(A))
  assert.equal(steadyA.counts.unchanged, 3)
  assert.equal(steadyA.counts.modified, 0)
})

test('OneDrive: session titles travel inside the log across devices and renames trigger an incremental backup', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  const cfgA = oneDriveConfig(repo, { fallbackWorkspacePath: A.workspace })
  const cfgB = oneDriveConfig(repo, { fallbackWorkspacePath: B.workspace })
  await writeTitledSession(A, 'session-title', ['hello'], [{ title: '自动生成的标题', kind: 'provider' }, '手动命名的标题'])
  await writeRegistry(A, ['session-title'])

  const first = await runBackup(cfgA, backupOptions(A))
  assert.equal(first.ok, true)
  assert.equal(first.counts.added, 1)
  const index = await readIndex(repo, 'onedrive')
  const zip = readArchive(await readFile(join(repo, ...index.sessions['session-title'].archivePath.split('/'))))
  const packaged = zip.find(entry => entry.name === 'session/session.jsonl.zstd')
  assert.ok(packaged, 'the complete session log is archived')
  const packagedEvents = decodeLog(packaged.data, true).split('\n').slice(1).filter(Boolean).map(line => JSON.parse(line)).filter(event => event.type === 'session/title')
  assert.deepEqual(packagedEvents.map(event => event.data.title), ['自动生成的标题', '手动命名的标题'])
  assert.equal(packagedEvents[1].data.source.kind, 'user')

  // The peer gets the same latest title (a user rename pins it over provider titles).
  await rm(A.workspace, { recursive: true, force: true })
  await writeRegistry(B, [])
  const restoredB = await runRestore(cfgB, restoreOptions(B))
  assert.equal(restoredB.ok, true, JSON.stringify(restoredB.failed))
  assert.deepEqual(await titlesOf(B, 'session-title'), [
    { title: '自动生成的标题', kind: 'provider' },
    { title: '手动命名的标题', kind: 'user' },
  ])
  assert.match(await localLogText(B, 'session-title'), /hello/)

  // Rename on B: only the log gains a title event, and the next backup notices.
  await appendUserTitle(B, 'session-title', '在 B 机重命名')
  const backupB = await runBackup(cfgB, backupOptions(B))
  assert.equal(backupB.ok, true)
  assert.equal(backupB.counts.modified, 1)
  const titleManifest = readArchive(await readFile(join(repo, ...(await readIndex(repo, 'onedrive')).sessions['session-title'].archivePath.split('/'))))
  const secondEvents = decodeLog(titleManifest.find(entry => entry.name === 'session/session.jsonl.zstd').data, true).split('\n').slice(1).filter(Boolean).map(line => JSON.parse(line)).filter(event => event.type === 'session/title')
  assert.deepEqual(secondEvents.map(event => event.data.title), ['自动生成的标题', '手动命名的标题', '在 B 机重命名'])

  // A gets the rename back through OneDrive; nothing else in the log changed.
  await mkdir(A.workspace, { recursive: true })
  await rm(B.workspace, { recursive: true, force: true })
  const restoredA = await runRestore(cfgA, restoreOptions(A))
  assert.equal(restoredA.ok, true, JSON.stringify(restoredA.failed))
  assert.equal(restoredA.counts.updated, 1)
  assert.deepEqual(await titlesOf(A, 'session-title'), [
    { title: '自动生成的标题', kind: 'provider' },
    { title: '手动命名的标题', kind: 'user' },
    { title: '在 B 机重命名', kind: 'user' },
  ])
  assert.match(await localLogText(A, 'session-title'), /hello/)
})

test('OneDrive: untitled sessions are never backed up, legacy untitled backups are ignored on restore and purged on backup', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  const cfgA = oneDriveConfig(repo, { fallbackWorkspacePath: A.workspace })
  const cfgB = oneDriveConfig(repo, { fallbackWorkspacePath: B.workspace })

  // One real titled session plus two invalid ones: no title event at all, and a blank title event.
  await writeSession(A, 'session-valid', 'Valid title')
  await writeTitledSession(A, 'session-blank', ['provisional blank session'], [])
  await writeTitledSession(A, 'session-empty-title', ['draft'], ['   '])
  await writeRegistry(A, ['session-valid', 'session-blank', 'session-empty-title'], [], ['session-blank', 'session-valid'])
  const mirror = await saveLocalPreferencesFromView({
    groupBy: 'workspace', orderBy: 'manual', groupExpansion: {}, archivedFilter: 'default',
    sessionOrderByAccount: {
      w1: ['session-blank', 'session-valid', 'session-empty-title'],
      '': ['session-blank'],
      __flat_session_order__: ['session-blank', 'session-valid', 'session-empty-title'],
    },
  }, A.env)
  assert.deepEqual(mirror.snapshot.pinnedSessionIds, ['session-blank', 'session-valid'], 'the raw mirror still contains the provisional placeholder')

  const first = await runBackup(cfgA, backupOptions(A))
  assert.equal(first.ok, true)
  assert.equal(first.counts.added, 1)
  assert.equal(first.counts.unchanged, 0)
  assert.equal(first.counts.untitledExcluded, 2)
  assert.equal(first.counts.removedUntitled, 0)
  assert.equal(first.preferences.synced, true)
  assert.equal(first.preferences.changed, true)
  assert.equal(first.preferences.pinned, 1)
  let index = await readIndex(repo, 'onedrive')
  assert.deepEqual(Object.keys(index.sessions), ['session-valid'])
  assert.equal(index.sessions['session-valid'].titled, true)
  assert.equal(index.sessions['session-valid'].title, 'Valid title')
  const validDir = join(repo, 'workspaces', index.sessions['session-valid'].workspaceKey, 'sessions')
  assert.deepEqual((await readdir(validDir)).sort(), ['session-valid.zip'])
  const packaged = readArchive(await readFile(join(validDir, 'session-valid.zip')))
  const manifest = JSON.parse(packaged.find(entry => entry.name === 'session/manifest.json').data.toString('utf8'))
  assert.equal(manifest.title, 'Valid title')
  assert.equal(packaged.find(entry => entry.name === 'session/session.jsonl.zstd') !== undefined, true)

  // The shared preference snapshot drops untitled ids from pins, ungrouped, flat and workspace orders.
  let shared = await readPreferences(repo, 'onedrive')
  assert.deepEqual(shared.pinnedSessionIds, ['session-valid'])
  assert.deepEqual(shared.accounts.workspaces[Object.keys(shared.accounts.workspaces)[0]].sessionIds, ['session-valid'])
  assert.deepEqual(shared.accounts.ungrouped, [])
  assert.deepEqual(shared.accounts.flat, ['session-valid'])

  // Unchanged titled content is still incremental; the raw baseline including
  // the current placeholder does not look like a local layout change.
  const rawPreferencesBefore = await readFile(preferencesFile(repo, 'onedrive'), 'utf8')
  const second = await runBackup(cfgA, backupOptions(A))
  assert.equal(second.counts.unchanged, 1)
  assert.equal(second.counts.untitledExcluded, 2)
  assert.equal(second.counts.removedUntitled, 0)
  assert.equal(second.preferences.changed, false)
  assert.equal(await readFile(preferencesFile(repo, 'onedrive'), 'utf8'), rawPreferencesBefore)
  const restoreA = await runRestore(cfgA, restoreOptions(A))
  assert.equal(restoreA.preferences.action, 'unchanged')

  // Simulate a repository written by v0.2.5: the two untitled sessions were
  // archived there and referenced by the index/preferences.
  const scan = await scanLocalSessions({ sessionsRoot: A.sessions, dshHome: A.home, env: A.env })
  const invalidIds = ['session-blank', 'session-empty-title']
  const legacySessions = { ...index.sessions }
  for (const id of invalidIds) {
    const session = scan.sessions.find(item => item.id === id)
    assert.equal(session.titled, false)
    const pkg = await buildSessionPackage(session, { dshHome: A.home, env: A.env })
    await writeFile(join(validDir, id + '.zip'), pkg.data)
    legacySessions[id] = {
      workspacePath: index.sessions['session-valid'].workspacePath,
      workspaceTitle: index.sessions['session-valid'].workspaceTitle,
      workspaceKey: index.sessions['session-valid'].workspaceKey,
      archivePath: 'workspaces/' + index.sessions['session-valid'].workspaceKey + '/sessions/' + id + '.zip',
      hash: session.hash,
      archived: false,
      sizeBytes: pkg.data.length,
      attachments: false,
      updatedAt: index.updatedAt,
    }
  }
  await writeFile(indexFile(repo, 'onedrive'), JSON.stringify({ schema: 1, updatedAt: index.updatedAt, sessions: legacySessions }, null, 2) + '\n')
  await writeFile(preferencesFile(repo, 'onedrive'), JSON.stringify(mirror.snapshot, null, 2) + '\n')
  assert.equal(existsSync(join(validDir, 'session-blank.zip')), true)

  // A fresh device restoring that legacy repository ignores both untitled
  // entries (inspecting legacy archives) and imports only the titled session.
  await writeRegistry(B, [])
  const restoredB = await runRestore(cfgB, restoreOptions(B))
  assert.equal(restoredB.ok, true, JSON.stringify(restoredB.failed))
  assert.equal(restoredB.counts.imported, 1)
  assert.equal(restoredB.counts.failed, 0)
  assert.equal(restoredB.counts.untitledExcluded, 2)
  assert.equal(await findSessionDir(B, 'session-blank'), null)
  assert.equal(await findSessionDir(B, 'session-empty-title'), null)
  assert.match(await localLogText(B, 'session-valid'), /Valid title/)
  assert.equal(restoredB.preferences.action, 'apply')
  assert.deepEqual(restoredB.preferences.snapshot.pinnedSessionIds, ['session-valid'])
  assert.deepEqual(restoredB.preferences.snapshot.accounts.flat, ['session-valid'])
  assert.deepEqual(restoredB.preferences.snapshot.accounts.ungrouped, [])
  assert.deepEqual(restoredB.preferences.snapshot.accounts.workspaces[Object.keys(restoredB.preferences.snapshot.accounts.workspaces)[0]].sessionIds, ['session-valid'])

  // The next backup from the originating device purges the old invalid
  // archives and index entries even with deleteMode=keep, and rewrites the
  // unfiltered legacy preference snapshot into its clean form.
  const cleanup = await runBackup(cfgA, backupOptions(A))
  assert.equal(cleanup.ok, true)
  assert.equal(cleanup.counts.unchanged, 1)
  assert.equal(cleanup.counts.kept, 0)
  assert.equal(cleanup.counts.removedUntitled, 2)
  assert.equal(cleanup.counts.untitledExcluded, 2)
  assert.equal(cleanup.preferences.changed, true)
  assert.equal(cleanup.preferences.pinned, 1)
  index = await readIndex(repo, 'onedrive')
  assert.deepEqual(Object.keys(index.sessions), ['session-valid'])
  for (const id of invalidIds) assert.equal(existsSync(join(validDir, id + '.zip')), false)
  shared = await readPreferences(repo, 'onedrive')
  assert.deepEqual(shared.pinnedSessionIds, ['session-valid'])
  assert.deepEqual(shared.accounts.flat, ['session-valid'])
  assert.deepEqual(shared.accounts.ungrouped, [])
  assert.deepEqual(shared.accounts.workspaces[Object.keys(shared.accounts.workspaces)[0]].sessionIds, ['session-valid'])
})

test('OneDrive: a peer backup keeps sessions this device never synced (even in delete mode)', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  const cfgA = oneDriveConfig(repo)
  await writeSession(A, 'session-from-a', 'A data')
  await writeRegistry(A, ['session-from-a'])
  await runBackup(cfgA, backupOptions(A))

  // B has its own session and has never restored or stored A's session.
  await writeSession(B, 'session-from-b', 'B data')
  await writeRegistry(B, ['session-from-b'])
  await rm(A.workspace, { recursive: true, force: true })
  const cfgBDelete = oneDriveConfig(repo, { deleteMode: 'delete', fallbackWorkspacePath: B.workspace })
  const backupB = await runBackup(cfgBDelete, backupOptions(B))
  assert.equal(backupB.ok, true)
  assert.equal(backupB.counts.added, 1)
  assert.equal(backupB.counts.otherDevices, 1)
  assert.equal(backupB.counts.removed, 0)
  assert.equal(backupB.counts.kept, 0)
  const index = await readIndex(repo, 'onedrive')
  assert.deepEqual(Object.keys(index.sessions).sort(), ['session-from-a', 'session-from-b'])
  const state = await readState(repo, B.env)
  assert.equal(state.sessions['session-from-a'], undefined, 'foreign sessions are not tombstoned')
  assert.equal(state.sessions['session-from-b'].deleted, false)

  // A's archive is still present and B can restore it.
  const restored = await runRestore(cfgBDelete, restoreOptions(B))
  assert.equal(restored.ok, true)
  assert.equal(restored.counts.imported, 1)
  assert.equal(restored.counts.skipped, 1)
  assert.match(await localBody(B, 'session-from-a'), /A data/)
})

test('OneDrive: local deletions follow keep/delete modes and can be restored', async (t) => {
  const { repo, A } = await setupCloud(t)
  const cfg = oneDriveConfig(repo)
  const dir = await writeSession(A, 'session-keep', 'keep me')
  await writeRegistry(A, ['session-keep'])
  await runBackup(cfg, backupOptions(A))
  const archivedPath = join(repo, ...(await readIndex(repo, 'onedrive')).sessions['session-keep'].archivePath.split('/'))
  assert.ok(existsSync(archivedPath))

  await deleteLocal(A, 'session-keep')
  const kept = await runBackup(cfg, backupOptions(A))
  assert.equal(kept.ok, true)
  assert.equal(kept.counts.kept, 1)
  assert.equal(kept.counts.removed, 0)
  assert.ok(existsSync(archivedPath))
  assert.ok((await readIndex(repo, 'onedrive')).sessions['session-keep'])
  assert.equal((await readState(repo, A.env)).sessions['session-keep'].deleted, true)

  const skipped = await runRestore(cfg, restoreOptions(A))
  assert.equal(skipped.counts.skipped, 1)
  assert.equal(skipped.counts.imported, 0)
  assert.equal(await findSessionDir(A, 'session-keep'), null)

  const restored = await runRestore({ ...cfg, restoreDeleted: true }, restoreOptions(A))
  assert.equal(restored.ok, true)
  assert.equal(restored.counts.imported, 1)
  assert.match(await localBody(A, 'session-keep'), /keep me/)
  assert.ok((await findSessionDir(A, 'session-keep')))
  assert.equal((await readState(repo, A.env)).sessions['session-keep'].deleted, false)

  // Deleting locally again with deleteMode=delete removes the archive and index entry.
  await deleteLocal(A, 'session-keep')
  const removed = await runBackup({ ...cfg, deleteMode: 'delete' }, backupOptions(A))
  assert.equal(removed.ok, true)
  assert.equal(removed.counts.removed, 1)
  assert.equal(existsSync(archivedPath), false)
  assert.deepEqual(Object.keys((await readIndex(repo, 'onedrive')).sessions), [])
  assert.equal((await readState(repo, A.env)).sessions['session-keep'], undefined, 'OneDrive delete mode clears the tombstone after removing archive and index entry')
  assert.ok(dir.endsWith(encodeSegment('session-keep')))
})

test('OneDrive: a missing local workspace uses the fallback, or reports a clear failure', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  await writeSession(A, 'session-a', 'only A')
  await writeRegistry(A, ['session-a'])
  await runBackup(oneDriveConfig(repo), backupOptions(A))
  await rm(A.workspace, { recursive: true, force: true })
  await mkdir(join(B.home, 'storages'), { recursive: true })
  await writeRegistry(B, [])

  const cfgWithoutFallback = oneDriveConfig(repo)
  const failed = await runRestore(cfgWithoutFallback, restoreOptions(B))
  assert.equal(failed.ok, false)
  assert.equal(failed.counts.failed, 1)
  assert.equal(failed.counts.imported, 0)
  assert.equal(failed.failed[0].id, 'session-a')
  assert.equal(failed.failed[0].code, 'workspace-missing')
  assert.match(failed.failed[0].message, /does not exist on this device/)
  assert.equal(await findSessionDir(B, 'session-a'), null)

  const cfgWithFallback = oneDriveConfig(repo, { fallbackWorkspacePath: B.workspace })
  const restored = await runRestore(cfgWithFallback, restoreOptions(B))
  assert.equal(restored.ok, true)
  assert.equal(restored.counts.imported, 1)
  assert.match(await localBody(B, 'session-a'), /only A/)
})

test('OneDrive: validation accepts only dedicated subfolders inside a detected OneDrive root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-onedrive-rules-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const oneDriveRoot = join(root, 'OneDrive')
  const outside = join(root, 'outside')
  const repo = join(oneDriveRoot, 'DSH-Session-Sync')
  await mkdir(oneDriveRoot, { recursive: true })
  await mkdir(outside, { recursive: true })
  const env = machineEnv(join(root, 'dsh-home'), oneDriveRoot)

  assert.deepEqual(oneDriveRoots(env), [oneDriveRoot])
  // The explicit override is authoritative even when other OneDrive variables exist.
  assert.deepEqual(oneDriveRoots({ ...env, OneDriveConsumer: outside, OneDrive: outside }), [oneDriveRoot])
  assert.deepEqual(oneDriveRoots({ ...env, DSH_SYNC_ONEDRIVE_ROOT: join(root, 'missing') }, {}), [])

  const config = oneDriveConfig(repo)
  const normalized = normalizeConfig(config, { env })
  assert.equal(normalized.provider, 'onedrive')
  assert.equal(normalized.localDir, repo)
  assert.equal(normalized.remoteUrl, '')

  const rejects = (candidate, pattern) => assert.throws(() => normalizeConfig(candidate, { env }), error => error.code === 'config-invalid' && pattern.test(error.message))
  rejects({ ...config, localDir: outside }, /inside OneDrive/)
  rejects({ ...config, localDir: join(oneDriveRoot, '..', 'outside') }, /inside OneDrive/)
  rejects({ ...config, localDir: oneDriveRoot }, /OneDrive root itself/)
  rejects({ ...config, localDir: oneDriveRoot + '-sibling' }, /inside OneDrive/)
  rejects({ ...config, provider: 'dropbox' }, /provider is invalid/)
  rejects({ ...config, localDir: '' }, /localDir is required/)

  // A configuration saved by v0.2.3 has no provider field and keeps working as Git.
  const legacy = normalizeConfig({
    localDir: join(root, 'git-repo'), remoteUrl: 'https://github.com/you/dsh-session-sync.git', branch: 'main',
    authMode: 'credential', deleteMode: 'keep', autoBackup: true, autoRestore: true, scope: 'all',
    workspacePaths: [], includeAttachments: true, fallbackWorkspacePath: '', restoreDeleted: false,
  }, { env })
  assert.equal(legacy.provider, 'git')

  // Git mode still requires a remote URL; OneDrive mode does not.
  assert.throws(() => normalizeConfig({ ...config, provider: 'git', localDir: join(root, 'git-repo'), remoteUrl: '' }, { env }), /remoteUrl is required/)

  // testConnection is read-only for a missing folder and proves writability for an existing one.
  const absent = await testConnection(config, { env })
  assert.deepEqual(absent, {
    ok: true, provider: 'onedrive', localDir: repo, root: oneDriveRoot,
    exists: false, writable: false, initialized: false, remoteSessions: 0, updatedAt: null,
  })
  assert.equal(existsSync(repo), false, 'testing a connection does not create the folder')

  await mkdir(repo, { recursive: true })
  const present = await testConnection(config, { env })
  assert.equal(present.ok, true)
  assert.equal(present.exists, true)
  assert.equal(present.writable, true)
  assert.equal(present.initialized, false)
  assert.equal(present.remoteSessions, 0)
  assert.deepEqual(await readdir(repo), [], 'write probe is removed')
})

test('OneDrive: restore before any backup explains that the folder or index is missing', async (t) => {
  const { repo, B } = await setupCloud(t)
  const cfg = oneDriveConfig(repo, { fallbackWorkspacePath: B.workspace })
  await assert.rejects(runRestore(cfg, restoreOptions(B)), error => error.code === 'repo-missing' && /does not exist on this device/.test(error.message))
  await mkdir(repo, { recursive: true })
  await assert.rejects(runRestore(cfg, restoreOptions(B)), error => error.code === 'index-missing' && /No backup index/.test(error.message))
})

test('OneDrive: folder picker lists only visible subfolders and never leaves OneDrive', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-onedrive-list-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const oneDriveRoot = join(root, 'OneDrive')
  const outside = join(root, 'outside')
  await mkdir(oneDriveRoot, { recursive: true })
  await mkdir(join(oneDriveRoot, 'Projects', 'Alpha'), { recursive: true })
  await mkdir(join(oneDriveRoot, 'DSH-Session-Sync'), { recursive: true })
  await mkdir(join(oneDriveRoot, '.hidden'), { recursive: true })
  await mkdir(join(oneDriveRoot, 'Projects', '.git'), { recursive: true })
  await mkdir(join(oneDriveRoot, 'dsh-sync'), { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(oneDriveRoot, 'notes.txt'), 'not a folder')
  const env = machineEnv(join(root, 'dsh-home'), oneDriveRoot)

  const top = await listOneDriveFolders('', { env })
  assert.equal(top.ok, true)
  assert.deepEqual(top.roots, [oneDriveRoot])
  assert.equal(top.root, oneDriveRoot)
  assert.equal(top.path, oneDriveRoot)
  assert.equal(top.suggestedDir, join(oneDriveRoot, 'DSH-Session-Sync'))
  assert.equal(top.parent, null)
  assert.equal(top.relative, '')
  assert.deepEqual(top.folders.map(folder => folder.name), ['DSH-Session-Sync', 'Projects'])

  const projects = await listOneDriveFolders(join(oneDriveRoot, 'Projects'), { env })
  assert.equal(projects.root, oneDriveRoot)
  assert.equal(projects.path, join(oneDriveRoot, 'Projects'))
  assert.equal(projects.relative, 'Projects')
  assert.equal(projects.parent, oneDriveRoot)
  assert.deepEqual(projects.folders, [{ name: 'Alpha', path: join(oneDriveRoot, 'Projects', 'Alpha') }])

  const explicitRoot = await listOneDriveFolders(oneDriveRoot, { env })
  assert.deepEqual(explicitRoot.folders.map(folder => folder.name), top.folders.map(folder => folder.name))

  const rejects = async (path, code) => assert.rejects(listOneDriveFolders(path, { env }), error => error.code === code)
  await rejects(join(root, 'OneDrive', '..', 'outside'), 'onedrive-outside')
  await rejects(join(oneDriveRoot, 'Projects', 'Missing'), 'onedrive-folder-missing')
  await rejects(join(oneDriveRoot, 'notes.txt'), 'repo-invalid')
  await rejects('relative/path', 'config-invalid')

  const none = await listOneDriveFolders('', { env: { ...env, DSH_SYNC_ONEDRIVE_ROOT: join(root, 'missing') } })
  assert.deepEqual(none.roots, [])
  assert.equal(none.path, null)
  assert.deepEqual(none.folders, [])
})

test('OneDrive: status, saved configuration and the offline backup CLI use the OneDrive provider', async (t) => {
  const { repo, oneDriveRoot, A } = await setupCloud(t)
  const cfg = oneDriveConfig(repo, { autoBackup: true, autoRestore: true })
  const file = configFile(A.env)

  const saved = await writeConfig(cfg, file, A.env)
  assert.equal(saved.provider, 'onedrive')
  assert.equal((await readConfig(file, A.env)).provider, 'onedrive')
  assert.equal((await readConfig(file, A.env)).localDir, repo)

  const before = await syncStatus(null, { configFile: file, env: A.env })
  assert.equal(before.configured, true)
  assert.equal(before.config.provider, 'onedrive')
  assert.equal(before.oneDrive.currentRoot, oneDriveRoot)
  assert.deepEqual(before.oneDrive.roots, [oneDriveRoot])
  assert.equal(before.oneDrive.suggestedDir, join(oneDriveRoot, 'DSH-Session-Sync'))
  assert.deepEqual(before.repo, { provider: 'onedrive', localDir: repo, root: oneDriveRoot, exists: false, initialized: false })
  assert.equal(before.index.sessions, 0)
  assert.equal(before.state.lastBackup, null)
  assert.equal(before.state.pendingPush, false)

  await writeSession(A, 'session-cli', 'written by the offline CLI')
  await writeRegistry(A, ['session-cli'])

  // DSH's shutdown hook runs exactly this CLI entry with the saved config.
  const cliResult = await cliMain(['backup', '--config', file], A.env)
  assert.equal(cliResult.ok, true)
  assert.equal(cliResult.provider, 'onedrive')
  assert.equal(cliResult.counts.added, 1)
  assert.equal(cliResult.committed, false)
  assert.equal(existsSync(join(repo, '.git')), false)
  assert.equal(existsSync(join(repo, 'dsh-sync', 'index.json')), true)

  const after = await syncStatus(null, { configFile: file, env: A.env })
  assert.equal(after.repo.exists, true)
  assert.equal(after.repo.initialized, true)
  assert.equal(after.index.sessions, 1)
  assert.equal(typeof after.state.lastBackup, 'string')
  assert.equal(after.state.pendingPush, false)
  const tested = await testConnection((await readConfig(file, A.env)), { env: A.env })
  assert.equal(tested.initialized, true)
  assert.equal(tested.remoteSessions, 1)
})

test('OneDrive: untitled subagent contexts are backed up beside their parent and restored with lineage', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  const cfgA = oneDriveConfig(repo)
  await writeSession(A, 'session-parent', 'parent working')
  await writeTitledSession(A, 'session-blank', ['provisional placeholder'], [])
  await writeTitledSession(A, 'session-empty-title', ['draft'], ['   '])
  await writeSubagentSession(A, '7ffda79f-0000-4000-8000-0000000000c1', 'session-parent', '核对上下文')
  await writeRegistry(A, ['session-parent', 'session-blank', 'session-empty-title'], [], ['session-parent'])
  const mirror = await saveLocalPreferencesFromView({
    groupBy: 'workspace', orderBy: 'manual', groupExpansion: {}, archivedFilter: 'default',
    sessionOrderByAccount: {
      w1: ['7ffda79f-0000-4000-8000-0000000000c1', 'session-parent', 'session-blank', 'session-empty-title'],
      '': ['7ffda79f-0000-4000-8000-0000000000c1', 'session-blank'],
      __flat_session_order__: ['7ffda79f-0000-4000-8000-0000000000c1', 'session-parent', 'session-blank', 'session-empty-title'],
    },
  }, A.env)
  assert.ok(mirror.snapshot.accounts.flat.includes('7ffda79f-0000-4000-8000-0000000000c1'), 'the raw mirror may mention a subagent id')

  const scan = await scanLocalSessions({ sessionsRoot: A.sessions, dshHome: A.home, env: A.env })
  const scanned = new Map(scan.sessions.map(session => [session.id, session]))
  assert.equal(scanned.get('session-parent').titled, true)
  assert.equal(scanned.get('session-parent').subagent, false)
  const scannedChild = scanned.get('7ffda79f-0000-4000-8000-0000000000c1')
  assert.equal(scannedChild.titled, false)
  assert.equal(scannedChild.subagent, true)
  assert.equal(scannedChild.origin, 'subagent')
  assert.equal(scannedChild.parentSessionId, 'session-parent')
  assert.equal(scannedChild.delegationDepth, 1)
  assert.equal(scannedChild.subagentLabel, '核对上下文')
  assert.equal(scannedChild.workspacePath, scanned.get('session-parent').workspacePath)
  assert.equal(scannedChild.workspaceKey, scanned.get('session-parent').workspaceKey)
  assert.equal(scannedChild.workspaceModel.workspaceId, 'w1')
  assert.equal(scanned.get('session-blank').subagent, false)

  const first = await runBackup(cfgA, backupOptions(A))
  assert.equal(first.ok, true, JSON.stringify(first.errors))
  assert.equal(first.counts.added, 2)
  assert.equal(first.counts.subagentContexts, 1)
  assert.equal(first.counts.untitledExcluded, 2)
  assert.equal(first.counts.removedUntitled, 0)
  assert.equal(first.preferences.synced, true)
  assert.equal(first.preferences.pinned, 1)
  let index = await readIndex(repo, 'onedrive')
  assert.deepEqual(Object.keys(index.sessions).sort(), ['7ffda79f-0000-4000-8000-0000000000c1', 'session-parent'])
  const childEntry = index.sessions['7ffda79f-0000-4000-8000-0000000000c1']
  const parentEntry = index.sessions['session-parent']
  assert.equal(childEntry.subagent, true)
  assert.equal(childEntry.titled, false)
  assert.equal(childEntry.title, null)
  assert.equal(childEntry.origin, 'subagent')
  assert.equal(childEntry.parentSessionId, 'session-parent')
  assert.equal(childEntry.delegationDepth, 1)
  assert.equal(childEntry.workspaceKey, parentEntry.workspaceKey)
  assert.equal(childEntry.archived, false)

  const childZip = readArchive(await readFile(join(repo, ...childEntry.archivePath.split('/'))))
  const childManifest = JSON.parse(childZip.find(entry => entry.name === 'session/manifest.json').data.toString('utf8'))
  assert.equal(childManifest.subagent, true)
  assert.equal(childManifest.titled, false)
  assert.equal(childManifest.title, null)
  assert.equal(childManifest.origin, 'subagent')
  assert.equal(childManifest.parentSession, 'session-parent')
  assert.equal(childManifest.delegationDepth, 1)
  assert.equal(childManifest.agentPreset, 'standard')
  assert.equal(childManifest.formatVersion, 2)
  assert.equal(childManifest.logName, 'session.jsonl.zstd')
  const childLog = decodeLog(childZip.find(entry => entry.name === 'session/session.jsonl.zstd').data, true)
  const childEvents = childLog.split('\n').slice(1).filter(Boolean).map(line => JSON.parse(line))
  assert.equal(childEvents[0].type, 'subagent/descriptor')
  assert.equal(childEvents[0].data.label, '核对上下文')
  assert.equal(childEvents.some(event => event.type === 'session/title'), false)
  assert.equal(JSON.parse(childLog.split('\n')[0]).origin, 'subagent')

  const workspaceManifest = JSON.parse(await readFile(join(repo, 'workspaces', parentEntry.workspaceKey, 'workspace.json'), 'utf8'))
  assert.deepEqual(workspaceManifest.sessions, ['session-parent'])
  assert.deepEqual(workspaceManifest.subagentSessions, ['7ffda79f-0000-4000-8000-0000000000c1'])
  assert.equal(workspaceManifest.formatVersion, 2)

  // A subagent context is not a sidebar row: it must not enter pins or manual
  // orders, even though its log is now part of the backup.
  let shared = await readPreferences(repo, 'onedrive')
  assert.deepEqual(shared.pinnedSessionIds, ['session-parent'])
  assert.deepEqual(shared.accounts.flat, ['session-parent'])
  assert.deepEqual(shared.accounts.ungrouped, [])
  const accountArrays = [...Object.values(shared.accounts.workspaces).map(account => account.sessionIds)]
  assert.equal(accountArrays.some(ids => ids.includes('7ffda79f-0000-4000-8000-0000000000c1') || ids.includes('session-blank') || ids.includes('session-empty-title')), false)
  assert.equal(JSON.stringify(shared).includes('7ffda79f-0000-4000-8000-0000000000c1'), false)

  const indexBefore = await stat(indexFile(repo, 'onedrive'))
  const second = await runBackup(cfgA, backupOptions(A))
  assert.equal(second.ok, true)
  assert.equal(second.counts.added, 0)
  assert.equal(second.counts.modified, 0)
  assert.equal(second.counts.unchanged, 2)
  assert.equal(second.counts.subagentContexts, 1)
  assert.equal(second.counts.untitledExcluded, 2)
  assert.equal(second.counts.removedUntitled, 0)
  assert.equal(second.preferences.changed, false)
  assert.equal((await stat(indexFile(repo, 'onedrive'))).mtimeMs, indexBefore.mtimeMs)

  // Restore on a fresh machine: the fallback workspace receives both logs.
  const cfgB = oneDriveConfig(repo, { fallbackWorkspacePath: B.workspace })
  await rm(A.workspace, { recursive: true, force: true })
  await writeRegistry(B, [])
  const restored = await runRestore(cfgB, restoreOptions(B, { importSession: (buffer, target) => importPreservingSubagent(B, buffer, target) }))
  assert.equal(restored.ok, true, JSON.stringify(restored.failed))
  assert.equal(restored.counts.imported, 2)
  assert.equal(restored.counts.subagentRestored, 1)
  assert.equal(restored.counts.untitledExcluded, 0)
  assert.equal(restored.counts.failed, 0)
  assert.equal(await findSessionDir(B, 'session-blank'), null)
  assert.equal(await findSessionDir(B, 'session-empty-title'), null)
  const restoredChildDir = await findSessionDir(B, '7ffda79f-0000-4000-8000-0000000000c1')
  assert.ok(restoredChildDir)
  assert.ok((await findSessionDir(B, 'session-parent')))
  const restoredChildText = decodeLog(await readFile(join(restoredChildDir, 'session.jsonl.zstd')), true)
  const restoredLines = restoredChildText.split('\n').filter(Boolean)
  const restoredHeader = JSON.parse(restoredLines[0])
  assert.equal(restoredHeader.id, '7ffda79f-0000-4000-8000-0000000000c1')
  assert.equal(restoredHeader.cwd, B.workspace)
  assert.equal(restoredHeader.origin, 'subagent')
  assert.equal(restoredHeader.parentSession, 'session-parent')
  assert.equal(restoredHeader.delegationDepth, 1)
  assert.equal(restoredHeader.isSeeded, false)
  assert.equal(restoredHeader.agentPreset, 'standard')
  assert.equal(restoredLines.some(line => line.includes('"subagent/descriptor"')), true)
  assert.equal(restoredLines.some(line => line.includes('"session/title"')), false)
  assert.match(await localLogText(B, 'session-parent'), /parent working/)
  const registryB = await readRegistry(B)
  const entityB = Object.values(registryB.tables.workspaces).find(item => item.path === B.workspace)
  assert.ok(entityB)
  assert.deepEqual(entityB.sessionIds, ['session-parent'])
  assert.deepEqual(registryB.global.archivedSessionIds || [], [])

  // Stable again on B: the child and its parent are already up to date.
  const restoredAgain = await runRestore(cfgB, restoreOptions(B, { importSession: (buffer, target) => importPreservingSubagent(B, buffer, target) }))
  assert.equal(restoredAgain.ok, true, JSON.stringify(restoredAgain.failed))
  assert.equal(restoredAgain.counts.imported, 0)
  assert.equal(restoredAgain.counts.updated, 0)
  assert.equal(restoredAgain.counts.skipped, 2)
  assert.equal(restoredAgain.counts.subagentRestored, 0)
  assert.equal(restoredAgain.counts.conflicts, 0)
})

test('OneDrive: legacy indexes that marked subagent contexts untitled still restore them, while untitled roots stay excluded', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  const cfgA = oneDriveConfig(repo)
  await writeSession(A, 'session-parent', 'parent working')
  await writeSubagentSession(A, '7ffda79f-0000-4000-8000-0000000000c1', 'session-parent', '旧索引里的子智能体')
  await writeTitledSession(A, 'session-blank', ['provisional placeholder'], [])
  await writeRegistry(A, ['session-parent', 'session-blank'])
  const first = await runBackup(cfgA, backupOptions(A))
  assert.equal(first.ok, true, JSON.stringify(first.errors))
  assert.equal(first.counts.added, 2)

  // Rewrite the repository as an older plugin would have left it: the child
  // has no `subagent` marker and is explicitly marked `titled:false`, and an
  // earlier backup also contains the untitled root placeholder.
  const index = JSON.parse(await readFile(indexFile(repo, 'onedrive'), 'utf8'))
  const parentEntry = index.sessions['session-parent']
  const childEntry = index.sessions['7ffda79f-0000-4000-8000-0000000000c1']
  delete childEntry.subagent
  delete childEntry.origin
  delete childEntry.parentSessionId
  delete childEntry.delegationDepth
  childEntry.titled = false
  childEntry.title = null
  const scan = await scanLocalSessions({ sessionsRoot: A.sessions, dshHome: A.home, env: A.env })
  const blank = scan.sessions.find(session => session.id === 'session-blank')
  assert.ok(blank)
  const blankPackage = await buildSessionPackage(blank, { dshHome: A.home, env: A.env })
  const archiveDir = join(repo, 'workspaces', parentEntry.workspaceKey, 'sessions')
  await mkdir(archiveDir, { recursive: true })
  await writeFile(join(archiveDir, 'session-blank.zip'), blankPackage.data)
  const legacySessions = {
    'session-parent': parentEntry,
    '7ffda79f-0000-4000-8000-0000000000c1': childEntry,
    'session-blank': {
      ...parentEntry,
      title: null,
      titled: false,
      hash: blank.hash,
      archived: false,
      archivePath: 'workspaces/' + parentEntry.workspaceKey + '/sessions/session-blank.zip',
      sizeBytes: blankPackage.data.length,
      attachments: false,
    },
  }
  await writeFile(indexFile(repo, 'onedrive'), JSON.stringify({ schema: 1, updatedAt: index.updatedAt, sessions: legacySessions }, null, 2) + '\n')
  const workspaceFile = join(repo, 'workspaces', parentEntry.workspaceKey, 'workspace.json')
  const workspaceManifest = JSON.parse(await readFile(workspaceFile, 'utf8'))
  await writeFile(workspaceFile, JSON.stringify({
    schema: 1,
    workspaceKey: workspaceManifest.workspaceKey,
    title: workspaceManifest.title,
    path: workspaceManifest.path,
    sessions: ['session-blank', '7ffda79f-0000-4000-8000-0000000000c1', 'session-parent'],
  }, null, 2) + '\n')
  await rm(join(repo, 'dsh-sync', 'preferences.json'), { force: true })

  const cfgB = oneDriveConfig(repo, { fallbackWorkspacePath: B.workspace })
  await rm(A.workspace, { recursive: true, force: true })
  await writeRegistry(B, [])
  const restored = await runRestore(cfgB, restoreOptions(B, { importSession: (buffer, target) => importPreservingSubagent(B, buffer, target) }))
  assert.equal(restored.ok, true, JSON.stringify(restored.failed))
  assert.equal(restored.counts.imported, 2)
  assert.equal(restored.counts.subagentRestored, 1)
  assert.equal(restored.counts.untitledExcluded, 1)
  assert.equal(restored.counts.failed, 0)
  assert.equal(await findSessionDir(B, 'session-blank'), null)
  const childDir = await findSessionDir(B, '7ffda79f-0000-4000-8000-0000000000c1')
  assert.ok(childDir, 'the old untitled entry that is really a subagent was restored')
  const childHeader = JSON.parse(decodeLog(await readFile(join(childDir, 'session.jsonl.zstd')), true).split('\n')[0])
  assert.equal(childHeader.origin, 'subagent')
  assert.equal(childHeader.parentSession, 'session-parent')
  assert.equal(childHeader.delegationDepth, 1)
  assert.ok(await findSessionDir(B, 'session-parent'))
  const registryB = await readRegistry(B)
  const entityB = Object.values(registryB.tables.workspaces).find(item => item.path === B.workspace)
  assert.ok(entityB)
  assert.deepEqual(entityB.sessionIds, ['session-parent'])
})
