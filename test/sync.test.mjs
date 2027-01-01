import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readArchive } from '../lib/archive.js'
import { decodeLog, encodeLog, encodeSegment, projectKey } from '../lib/log-format.js'
import { hashPreferences, workspaceKey } from '../lib/preferences.js'
import {
  buildSessionPackage,
  configFile,
  indexFile,
  locatePendingDeletionArchive,
  preferencesFile,
  readIndex,
  readPreferences,
  readState,
  runBackup,
  runRestore,
  saveLocalPreferencesFromView,
  scanLocalSessions,
  stateFile,
  syncStatus,
  testConnection,
  writeConfig,
} from '../lib/sync.js'

async function setup(objectFormat) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-'))
  const home = join(root, 'dsh-home')
  const sessions = join(home, 'sessions')
  const workspace = join(root, 'workspace')
  const repo = join(root, 'repo')
  const remote = join(root, 'remote.git')
  await mkdir(sessions, { recursive: true })
  await mkdir(workspace, { recursive: true })
  await mkdir(repo, { recursive: true })
  const initArgs = ['init']
  if (objectFormat) initArgs.push('--object-format=' + objectFormat)
  initArgs.push('--bare', remote)
  execFileSync('git', initArgs, { stdio: 'ignore' })
  execFileSync('git', ['-C', remote, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
  process.env.DSH_HOME = home
  const config = {
    localDir: repo,
    remoteUrl: pathToFileURL(remote).href,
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
  }
  return { root, home, sessions, workspace, repo, remote, config }
}

async function writeRegistry(ctx, ids, archived = [], pinned = []) {
  await mkdir(join(ctx.home, 'storages'), { recursive: true })
  await writeFile(join(ctx.home, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: archived, pinnedSessionIds: pinned },
    tables: { workspaces: { w1: { id: 'w1', path: ctx.workspace, title: 'WS', sessionIds: ids } } },
  }, null, 2))
}

async function writeModernRegistry(ctx, workspaces, archived = [], pinned = []) {
  const workspaceTable = {}
  const environmentTable = {}
  for (const workspace of workspaces) {
    const environmentId = 'env-' + workspace.id
    workspaceTable[workspace.id] = {
      title: workspace.title,
      defaultEnvironmentId: environmentId,
      sessionIds: [...(workspace.sessionIds || [])],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    environmentTable[environmentId] = {
      resources: (workspace.directories || [ctx.workspace]).map(path => ({ kind: 'dir', path })),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
  }
  await mkdir(join(ctx.home, 'storages'), { recursive: true })
  await writeFile(join(ctx.home, 'storages', 'workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 3 },
    global: { archivedSessionIds: archived, pinnedSessionIds: pinned },
    tables: { workspaces: workspaceTable, environments: environmentTable },
  }, null, 2))
}

async function writeModernRoot(ctx, id, body) {
  const dir = join(ctx.sessions, projectKey(ctx.workspace), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  const header = { type: 'session', version: 4, id, cwd: ctx.workspace, createdAt: '2026-01-01T00:00:00.000Z', isSeeded: false, delegationDepth: 0 }
  const titleEvent = { type: 'session/title', seq: 2, time: 1797000000000, data: { title: String(body || id).trim(), messageSeqs: [], source: { kind: 'user' } } }
  const text = JSON.stringify(header) + '\n' + JSON.stringify({ type: 'message', text: body }) + '\n' + JSON.stringify(titleEvent) + '\n'
  await writeFile(join(dir, 'session.jsonl.zstd'), encodeLog(text, true))
  return dir
}

async function writeModernSubagent(ctx, id, parentId) {
  const dir = join(ctx.sessions, projectKey(ctx.workspace), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  const lines = [
    JSON.stringify({
      type: 'session', version: 4, id, cwd: ctx.workspace, createdAt: '2026-01-02T00:00:00.000Z',
      isSeeded: false, delegationDepth: 1, origin: 'subagent', parentSession: parentId, agentPreset: 'standard',
    }),
    JSON.stringify({ type: 'subagent/descriptor', seq: 0, time: 1797000000000, data: { version: 3, mode: 'continuable', provider: 'stub-subagent', label: '同步子智能体' } }),
    JSON.stringify({ type: 'user/message', seq: 1, time: 1797000000001, data: { text: 'child work' } }),
  ]
  await writeFile(join(dir, 'session.jsonl.zstd'), encodeLog(lines.join('\n') + '\n', true))
  return dir
}

function header(id, cwd) {
  return { version: 1, id, cwd, createdAt: '2026-01-01T00:00:00.000Z', isSeeded: false }
}

async function writeSession(ctx, id, body) {
  const dir = join(ctx.sessions, projectKey(ctx.workspace), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  const titleEvent = { type: 'session/title', seq: 2, time: 1797000000000, data: { title: String(body || id).trim(), messageSeqs: [], source: { kind: 'user' } } }
  const text = JSON.stringify(header(id, ctx.workspace)) + '\n' + JSON.stringify({ type: 'message', text: body }) + '\n' + JSON.stringify(titleEvent) + '\n'
  await writeFile(join(dir, 'session.jsonl.zstd'), encodeLog(text, true))
  return dir
}

async function sessionBody(path) {
  const raw = await readFile(join(path, 'session.jsonl.zstd'))
  return decodeLog(raw, true).split('\n')[1]
}

async function importFromZip(ctx, buffer, target) {
  const entries = readArchive(buffer)
  const manifest = JSON.parse(entries.find(entry => entry.name.endsWith('/manifest.json')).data.toString('utf8'))
  const log = entries.find(entry => /\.jsonl(\.zstd)?$/.test(entry.name))
  const plain = decodeLog(log.data, log.name.endsWith('.zstd'))
  const id = JSON.parse(plain.slice(0, plain.indexOf('\n'))).id
  const dir = join(ctx.sessions, projectKey(target), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, manifest.logName), log.data)
  const registryFile = join(ctx.home, 'storages', 'workspace.json')
  const registry = JSON.parse(await readFile(registryFile, 'utf8'))
  const entity = Object.values(registry.tables.workspaces).find(item => item.path === target)
  if (entity && !entity.sessionIds.includes(id)) entity.sessionIds.push(id)
  await writeFile(registryFile, JSON.stringify(registry, null, 2))
  return { sessions: [{ sessionId: id, cwd: target, logName: manifest.logName, archived: manifest.archived }] }
}

async function deleteLocal(ctx, id) {
  const dir = join(ctx.sessions, projectKey(ctx.workspace), encodeSegment(id))
  await rm(dir, { recursive: true, force: true })
  const registryFile = join(ctx.home, 'storages', 'workspace.json')
  const registry = JSON.parse(await readFile(registryFile, 'utf8'))
  for (const entity of Object.values(registry.tables.workspaces)) entity.sessionIds = entity.sessionIds.filter(item => item !== id)
  await writeFile(registryFile, JSON.stringify(registry, null, 2))
}

async function archiveLocal(ctx, id, archived) {
  const registryFile = join(ctx.home, 'storages', 'workspace.json')
  const registry = JSON.parse(await readFile(registryFile, 'utf8'))
  const ids = new Set(registry.global.archivedSessionIds || [])
  if (archived) ids.add(id)
  else ids.delete(id)
  registry.global.archivedSessionIds = [...ids]
  await writeFile(registryFile, JSON.stringify(registry, null, 2))
}

function options(ctx, extra = {}) {
  return { sessionsRoot: ctx.sessions, dshHome: ctx.home, ...extra }
}

test('backup writes one zip, skips unchanged content, and tracks archive changes', async () => {
  const ctx = await setup()
  const id = 'session-a'
  await writeSession(ctx, id, 'one')
  await writeRegistry(ctx, [id])
  const first = await runBackup(ctx.config, options(ctx))
  assert.equal(first.counts.added, 1)
  assert.equal(first.committed, true)
  assert.equal(first.pushed, true)
  const index = await readIndex(ctx.repo)
  assert.equal(index.sessions[id].archived, false)
  assert.ok(index.sessions[id].archivePath.endsWith('.zip'))
  const second = await runBackup(ctx.config, options(ctx))
  assert.equal(second.counts.unchanged, 1)
  assert.equal(second.committed, false)
  const logPath = join(ctx.sessions, projectKey(ctx.workspace), encodeSegment(id))
  await writeSession(ctx, id, 'two')
  const third = await runBackup(ctx.config, options(ctx))
  assert.equal(third.counts.modified, 1)
  assert.equal(third.committed, true)
  await writeRegistry(ctx, [id], [id])
  const fourth = await runBackup(ctx.config, options(ctx))
  assert.equal(fourth.counts.archived, 1)
  assert.equal((await readIndex(ctx.repo)).sessions[id].archived, true)
  const zip = readArchive(await readFile(join(ctx.repo, ...(await readIndex(ctx.repo)).sessions[id].archivePath.split('/'))))
  const manifest = JSON.parse(zip.find(entry => entry.name.endsWith('/manifest.json')).data.toString('utf8'))
  assert.equal(manifest.archived, true)
  assert.match(await sessionBody(logPath), /two/)
  assert.equal(execFileSync('git', ['-C', ctx.repo, 'log', '--oneline'], { encoding: 'utf8' }).trim().split('\n').length, 3)
})

test('backup initialises the local repo with the remote object format', async () => {
  const ctx = await setup('sha256')
  const id = 'session-sha256'
  await writeSession(ctx, id, 'sha256')
  await writeRegistry(ctx, [id])
  const result = await runBackup(ctx.config, options(ctx))
  assert.equal(result.pushed, true)
  assert.equal(execFileSync('git', ['-C', ctx.repo, 'rev-parse', '--show-object-format'], { encoding: 'utf8' }).trim(), 'sha256')
  const remoteFormat = execFileSync('git', ['-C', ctx.remote, 'rev-parse', '--show-object-format'], { encoding: 'utf8' }).trim()
  assert.equal(remoteFormat, 'sha256')
})

test('a failed push is retried even when the session set is unchanged', async () => {
  const ctx = await setup()
  const id = 'session-retry'
  await writeSession(ctx, id, 'retry')
  await writeRegistry(ctx, [id])
  execFileSync('git', ['init', '-b', 'main'], { cwd: ctx.repo, stdio: 'ignore' })
  execFileSync('git', ['-C', ctx.repo, 'remote', 'add', 'origin', ctx.config.remoteUrl])
  const hook = join(ctx.repo, '.git', 'hooks', 'pre-push')
  await mkdir(join(ctx.repo, '.git', 'hooks'), { recursive: true })
  await writeFile(hook, '#!/bin/sh\nexit 1\n')
  await chmod(hook, 0o755)
  await assert.rejects(runBackup(ctx.config, options(ctx)), /git push failed/)
  assert.equal((await readState(ctx.repo)).pendingPush, true)
  await rm(hook, { force: true })
  const retry = await runBackup(ctx.config, options(ctx))
  assert.equal(retry.pushed, true)
  const remoteHead = execFileSync('git', ['-C', ctx.remote, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const localHead = execFileSync('git', ['-C', ctx.repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  assert.equal(remoteHead, localHead)
  assert.equal((await readState(ctx.repo)).pendingPush, false)
})

test('deletion keep and delete modes update the index and tombstones', async () => {
  const ctx = await setup()
  const id = 'session-b'
  await writeSession(ctx, id, 'keep me')
  await writeRegistry(ctx, [id])
  await runBackup(ctx.config, options(ctx))
  await deleteLocal(ctx, id)
  const kept = await runBackup(ctx.config, options(ctx))
  assert.equal(kept.counts.kept, 1)
  assert.equal(Boolean((await readIndex(ctx.repo)).sessions[id]), true)
  assert.equal((await readState(ctx.repo)).sessions[id].deleted, true)
  const skipped = await runRestore(ctx.config, options(ctx, { importSession: (buffer, target) => importFromZip(ctx, buffer, target), archiveLocal: (sessionId, archived) => archiveLocal(ctx, sessionId, archived), deleteLocal: sessionId => deleteLocal(ctx, sessionId) }))
  assert.equal(skipped.counts.skipped, 1)
  const restored = await runRestore({ ...ctx.config, restoreDeleted: true }, options(ctx, { importSession: (buffer, target) => importFromZip(ctx, buffer, target), archiveLocal: (sessionId, archived) => archiveLocal(ctx, sessionId, archived), deleteLocal: sessionId => deleteLocal(ctx, sessionId) }))
  assert.equal(restored.counts.imported, 1)
  assert.equal((await readState(ctx.repo)).sessions[id].deleted, false)
  await deleteLocal(ctx, id)
  const removed = await runBackup({ ...ctx.config, deleteMode: 'delete' }, options(ctx))
  assert.equal(removed.counts.removed, 1)
  assert.equal(Boolean((await readIndex(ctx.repo)).sessions[id]), false)
  assert.equal((await readState(ctx.repo)).sessions[id], undefined, 'delete mode clears the tombstone once the remote entry is gone')
})

test('pending local deletions self-heal stale tombstones and clear when a session returns', async () => {
  const ctx = await setup()
  const present = 'session-present'
  await writeSession(ctx, present, 'present')
  await writeRegistry(ctx, [present])
  await runBackup(ctx.config, options(ctx))
  const statePath = stateFile(ctx.repo)
  const legacy = JSON.parse(await readFile(statePath, 'utf8'))
  legacy.sessions['session-legacy-ghost'] = {
    hash: 'legacy-hash', remoteHash: 'legacy-hash', archived: false, deleted: true,
    archivePath: 'workspaces/legacy/sessions/session-legacy-ghost.zip',
  }
  await writeFile(statePath, JSON.stringify(legacy, null, 2))

  const before = await syncStatus(ctx.config, options(ctx))
  assert.equal(before.state.deleted, 0, 'status ignores tombstones whose remote archive/index entry is already gone')
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).sessions['session-legacy-ghost'].deleted, true, 'status remains read-only')
  const healed = await runBackup(ctx.config, options(ctx))
  assert.equal(healed.ok, true)
  assert.equal((await readState(ctx.repo)).sessions['session-legacy-ghost'], undefined, 'next successful backup persists the legacy tombstone cleanup')

  const returned = 'session-returns'
  await writeSession(ctx, returned, 'identical content')
  await writeRegistry(ctx, [present, returned])
  await runBackup(ctx.config, options(ctx))
  await deleteLocal(ctx, returned)
  await runBackup(ctx.config, options(ctx))
  assert.equal((await readState(ctx.repo)).sessions[returned].deleted, true, 'a keep-mode tombstone is real while the remote still holds the session')
  assert.equal((await syncStatus(ctx.config, options(ctx))).state.deleted, 1, 'only the real pending deletion is counted')

  // The same session appears locally again with the unchanged archive fingerprint.
  await writeSession(ctx, returned, 'identical content')
  const back = await runBackup(ctx.config, options(ctx))
  assert.equal(back.ok, true)
  assert.equal((await readState(ctx.repo)).sessions[returned].deleted, false, 'an unchanged local session clears its stale deleted flag')
  assert.equal((await syncStatus(ctx.config, options(ctx))).state.deleted, 0, 'pending count drops back to zero')
})

test('pending local deletion details describe main sessions only with workspace and modification time', async () => {
  const ctx = await setup()
  const vibeRoot = 'session-vibe-root'
  const dshRoot = 'session-dsh-root'
  const child = 'child-vibe-0001'
  await writeModernRoot(ctx, vibeRoot, '编写 Vibe 项目计划')
  await writeModernRoot(ctx, dshRoot, '整理默认工作区')
  await writeModernSubagent(ctx, child, vibeRoot)
  await writeModernRegistry(ctx, [
    { id: 'ws-vibe', title: 'Vibe Coding', directories: [ctx.workspace], sessionIds: [vibeRoot] },
    { id: 'ws-dsh', title: 'DeepSeek Harness', directories: [ctx.workspace], sessionIds: [dshRoot] },
  ])
  const backup = await runBackup(ctx.config, options(ctx))
  assert.equal(backup.ok, true, JSON.stringify(backup.errors))
  const indexPath = indexFile(ctx.repo)
  const index = JSON.parse(await readFile(indexPath, 'utf8'))
  index.sessions[vibeRoot].updatedAt = '2027-01-01T03:00:00.000Z'
  index.sessions[dshRoot].updatedAt = '2027-01-01T04:00:00.000Z'
  await writeFile(indexPath, JSON.stringify(index, null, 2))
  await deleteLocal(ctx, vibeRoot)
  await deleteLocal(ctx, dshRoot)
  await rm(join(ctx.sessions, projectKey(ctx.workspace), encodeSegment(child)), { recursive: true, force: true })
  await runBackup(ctx.config, options(ctx))

  const status = await syncStatus(ctx.config, options(ctx))
  assert.equal(status.state.deleted, 3, 'the total also counts the subagent tombstone')
  assert.deepEqual(status.state.pendingDeletions, [
    {
      id: dshRoot,
      title: '整理默认工作区',
      workspaceTitle: 'DeepSeek Harness',
      workspacePath: ctx.workspace,
      archived: false,
      updatedAt: '2027-01-01T04:00:00.000Z',
    },
    {
      id: vibeRoot,
      title: '编写 Vibe 项目计划',
      workspaceTitle: 'Vibe Coding',
      workspacePath: ctx.workspace,
      archived: false,
      updatedAt: '2027-01-01T03:00:00.000Z',
    },
  ], 'main session rows carry title, owning workspace, folder and last-modified time, newest first')
  assert.equal(status.state.pendingDeletions.some(row => row.id === child), false, 'subagent contexts are never listed as main sessions')
  const locateOptions = { config: { ...ctx.config, provider: 'git' }, env: { ...process.env, DSH_HOME: ctx.home } }
  const expectedVibeArchive = join(ctx.repo, ...index.sessions[vibeRoot].archivePath.split('/'))
  const located = await locatePendingDeletionArchive(vibeRoot, locateOptions)
  assert.equal(located.id, vibeRoot)
  assert.equal(located.provider, 'git')
  assert.equal(located.filePath, expectedVibeArchive, 'the pending main session resolves to its exact archive zip inside the configured backup repository')
  assert.equal(located.directory, dirname(expectedVibeArchive))
  assert.equal(existsSync(located.filePath), true)
  await assert.rejects(locatePendingDeletionArchive(child, locateOptions), error => error.code === 'pending-deletion-not-found', 'subagent contexts are never revealable as main-session archives')
  await assert.rejects(locatePendingDeletionArchive('session-never-backed-up', locateOptions), error => error.code === 'pending-deletion-not-found')
  await rm(expectedVibeArchive, { force: true })
  await assert.rejects(locatePendingDeletionArchive(vibeRoot, locateOptions), error => error.code === 'archive-missing', 'a missing or not-yet-downloaded archive is reported explicitly')
})

test('restore replaces an unchanged local session and reports a conflicted one', async () => {
  const ctx = await setup()
  const id = 'session-c'
  const dir = await writeSession(ctx, id, 'one')
  await writeRegistry(ctx, [id])
  await runBackup(ctx.config, options(ctx))
  const oldState = await readState(ctx.repo)
  const oldHash = oldState.sessions[id].hash
  await writeSession(ctx, id, 'two')
  await runBackup(ctx.config, options(ctx))
  await writeSession(ctx, id, 'one')
  const state = await readState(ctx.repo)
  // Pretend this device last synced the earlier 'one' archive: both the local
  // baseline and the last-applied remote fingerprint point at it.
  state.sessions[id].hash = oldHash
  state.sessions[id].remoteHash = oldHash
  await writeFile(stateFile(ctx.repo), JSON.stringify(state, null, 2))
  const result = await runRestore(ctx.config, options(ctx, { importSession: (buffer, target) => importFromZip(ctx, buffer, target), archiveLocal: (sessionId, archived) => archiveLocal(ctx, sessionId, archived), deleteLocal: sessionId => deleteLocal(ctx, sessionId) }))
  assert.equal(result.counts.updated, 1)
  assert.match(await sessionBody(dir), /two/)
  await writeSession(ctx, id, 'three')
  const conflictState = await readState(ctx.repo)
  conflictState.sessions[id].hash = 'a-different-hash'
  await writeFile(stateFile(ctx.repo), JSON.stringify(conflictState, null, 2))
  const conflict = await runRestore(ctx.config, options(ctx, { importSession: (buffer, target) => importFromZip(ctx, buffer, target), archiveLocal: (sessionId, archived) => archiveLocal(ctx, sessionId, archived), deleteLocal: sessionId => deleteLocal(ctx, sessionId) }))
  assert.equal(conflict.counts.conflicts, 1)
  assert.match(await sessionBody(dir), /three/)
})

test('scan and package keep the header frame and workspace grouping', async () => {
  const ctx = await setup()
  const id = 'session-d'
  const dir = await writeSession(ctx, id, 'scan')
  await writeRegistry(ctx, [id])
  const scan = await scanLocalSessions(options(ctx))
  assert.equal(scan.sessions.length, 1)
  assert.equal(scan.sessions[0].id, id)
  const pkg = await buildSessionPackage(scan.sessions[0], options(ctx))
  const entries = readArchive(pkg.data)
  assert.ok(entries.some(entry => entry.name === 'session/session.jsonl.zstd'))
  assert.ok(entries.some(entry => entry.name === 'session/manifest.json'))
  const raw = await readFile(join(dir, 'session.jsonl.zstd'))
  assert.equal(decodeLog(raw, true).split('\n').length, 4)
})

test('backup keeps DSH 0.4 workspace identity when several workspaces share one directory', async () => {
  const ctx = await setup()
  const extra = join(ctx.root, 'extra-directory')
  await mkdir(extra, { recursive: true })
  const vibeRoot = 'session-vibe-root'
  const dshRoot = 'session-dsh-root'
  const vibeChild = 'child-vibe-0001'
  await writeModernRoot(ctx, vibeRoot, 'vibe root')
  await writeModernRoot(ctx, dshRoot, 'dsh root')
  await writeModernSubagent(ctx, vibeChild, vibeRoot)
  await writeModernRegistry(ctx, [
    { id: 'ws-vibe', title: 'Vibe Coding', directories: [ctx.workspace], sessionIds: [vibeRoot] },
    { id: 'ws-dsh', title: 'DeepSeek Harness', directories: [ctx.workspace, extra], sessionIds: [dshRoot] },
  ])

  const scan = await scanLocalSessions(options(ctx))
  const scanned = new Map(scan.sessions.map(session => [session.id, session]))
  assert.equal(scanned.get(vibeRoot).workspaceId, 'ws-vibe')
  assert.equal(scanned.get(vibeRoot).workspaceTitle, 'Vibe Coding')
  assert.equal(scanned.get(vibeRoot).workspaceModel.workspaceId, 'ws-vibe')
  assert.equal(scanned.get(dshRoot).workspaceId, 'ws-dsh')
  assert.equal(scanned.get(dshRoot).workspaceTitle, 'DeepSeek Harness')
  assert.equal(scanned.get(dshRoot).workspaceModel.workspaceId, 'ws-dsh')
  assert.equal(scanned.get(vibeChild).workspaceId, 'ws-vibe')
  assert.equal(scanned.get(vibeChild).workspaceTitle, 'Vibe Coding')
  assert.equal(scanned.get(vibeRoot).workspaceKey, scanned.get(dshRoot).workspaceKey, 'the path-based key is intentionally shared')

  const backup = await runBackup(ctx.config, options(ctx))
  assert.equal(backup.ok, true, JSON.stringify(backup.errors))
  const index = await readIndex(ctx.repo)
  assert.equal(index.sessions[vibeRoot].workspaceId, 'ws-vibe')
  assert.equal(index.sessions[vibeChild].workspaceId, 'ws-vibe')
  assert.equal(index.sessions[dshRoot].workspaceId, 'ws-dsh')
  assert.equal(index.sessions[vibeRoot].workspaceTitle, 'Vibe Coding')
  assert.equal(index.sessions[dshRoot].workspaceTitle, 'DeepSeek Harness')
  assert.equal(index.sessions[vibeRoot].workspaceKey, index.sessions[dshRoot].workspaceKey)

  const archiveWorkspace = async id => {
    const entry = index.sessions[id]
    const entries = readArchive(await readFile(join(ctx.repo, ...entry.archivePath.split('/'))))
    const manifest = JSON.parse(entries.find(item => item.name === 'session/manifest.json').data.toString('utf8'))
    return manifest.workspace
  }
  const vibeModel = await archiveWorkspace(vibeRoot)
  const dshModel = await archiveWorkspace(dshRoot)
  const childModel = await archiveWorkspace(vibeChild)
  assert.equal(vibeModel.workspaceId, 'ws-vibe')
  assert.equal(dshModel.workspaceId, 'ws-dsh')
  assert.equal(childModel.workspaceId, 'ws-vibe')
  assert.equal(childModel.title, 'Vibe Coding')
  assert.deepEqual(vibeModel.directories, [ctx.workspace])
  assert.deepEqual(dshModel.directories, [ctx.workspace, extra])
  assert.deepEqual(vibeModel.environments, [{ id: 'env-ws-vibe', resources: [{ kind: 'dir', path: ctx.workspace }] }])
  assert.deepEqual(dshModel.environments, [{ id: 'env-ws-dsh', resources: [{ kind: 'dir', path: ctx.workspace }, { kind: 'dir', path: extra }] }])
  assert.equal(childModel.environments.length, 1, 'subagent archives inherit only their own workspace model')

  // Both workspace manifests survive. One keeps the historical path-hash
  // directory; the other gets a stable suffix instead of overwriting it.
  const directories = (await readdir(join(ctx.repo, 'workspaces'), { withFileTypes: true })).filter(entry => entry.isDirectory())
  assert.equal(directories.length, 2)
  const manifestRows = []
  for (const directory of directories) {
    const manifest = JSON.parse(await readFile(join(ctx.repo, 'workspaces', directory.name, 'workspace.json'), 'utf8'))
    manifestRows.push({ directory: directory.name, manifest })
  }
  const sharedKey = workspaceKey(ctx.workspace)
  const vibeRow = manifestRows.find(row => row.manifest.workspaceId === 'ws-vibe')
  const dshRow = manifestRows.find(row => row.manifest.workspaceId === 'ws-dsh')
  assert.ok(vibeRow && dshRow, 'both shared-directory workspaces have their own manifest')
  assert.ok(manifestRows.some(row => row.directory === sharedKey), 'one manifest keeps the legacy directory name')
  assert.ok(manifestRows.some(row => row.directory.startsWith(sharedKey + '-')), 'the colliding manifest gets a stable suffix')
  assert.equal(vibeRow.manifest.title, 'Vibe Coding')
  assert.deepEqual(vibeRow.manifest.sessions, [vibeRoot])
  assert.deepEqual(vibeRow.manifest.subagentSessions, [vibeChild])
  assert.equal(dshRow.manifest.title, 'DeepSeek Harness')
  assert.deepEqual(dshRow.manifest.sessions, [dshRoot])
  assert.equal(dshRow.manifest.workspaceKey, sharedKey)
  assert.deepEqual(vibeRow.manifest.directories, [ctx.workspace])
  assert.deepEqual(vibeRow.manifest.environments, [{ id: 'env-ws-vibe', resources: [{ kind: 'dir', path: ctx.workspace }] }])
  assert.deepEqual(dshRow.manifest.directories, [ctx.workspace, extra])
  assert.deepEqual(dshRow.manifest.environments, [{ id: 'env-ws-dsh', resources: [{ kind: 'dir', path: ctx.workspace }, { kind: 'dir', path: extra }] }])

  const unchanged = await runBackup(ctx.config, options(ctx))
  assert.equal(unchanged.ok, true, JSON.stringify(unchanged.errors))
  assert.equal(unchanged.counts.unchanged, 3)
  assert.equal(unchanged.committed, false)

  // Repositories written by older versions can contain polluted/stale
  // manifests even when every session archive is unchanged. A backup repairs
  // them without repacking logs and removes stale plugin-owned manifest dirs.
  const sharedManifestFile = join(ctx.repo, 'workspaces', vibeRow.directory, 'workspace.json')
  const polluted = JSON.parse(await readFile(sharedManifestFile, 'utf8'))
  polluted.workspaceId = 'ws-dsh'
  polluted.directories = [ctx.workspace, extra]
  polluted.defaultEnvironmentId = 'env-other-workspace'
  polluted.environments = [{ id: 'env-other-workspace', resources: [{ kind: 'dir', path: ctx.workspace }, { kind: 'dir', path: extra }] }]
  await writeFile(sharedManifestFile, JSON.stringify(polluted, null, 2) + '\n')
  const staleDir = join(ctx.repo, 'workspaces', 'stale-old-manifest')
  await mkdir(staleDir, { recursive: true })
  await writeFile(join(staleDir, 'workspace.json'), JSON.stringify({ schema: 1, workspaceKey: 'stale-old-manifest', path: ctx.workspace, sessions: [] }, null, 2) + '\n')
  const repaired = await runBackup(ctx.config, options(ctx))
  assert.equal(repaired.ok, true, JSON.stringify(repaired.errors))
  assert.equal(repaired.counts.unchanged, 3)
  assert.equal(existsSync(staleDir), false, 'obsolete plugin-owned manifests are pruned')
  const cleaned = JSON.parse(await readFile(sharedManifestFile, 'utf8'))
  assert.equal(cleaned.workspaceId, 'ws-vibe')
  assert.deepEqual(cleaned.directories, [ctx.workspace])
  assert.deepEqual(cleaned.environments, [{ id: 'env-ws-vibe', resources: [{ kind: 'dir', path: ctx.workspace }] }])
})

test('restore resolves the recorded workspace title and id for shared directories, including old indexes', async () => {
  const ctx = await setup()
  const extra = join(ctx.root, 'extra-directory')
  await mkdir(extra, { recursive: true })
  const vibeRoot = 'session-vibe-root'
  const dshRoot = 'session-dsh-root'
  const vibeChild = 'child-vibe-0002'
  await writeModernRoot(ctx, vibeRoot, 'vibe source')
  await writeModernRoot(ctx, dshRoot, 'dsh source')
  await writeModernSubagent(ctx, vibeChild, vibeRoot)
  await writeModernRegistry(ctx, [
    { id: 'ws-vibe-a', title: 'Vibe Coding', directories: [ctx.workspace], sessionIds: [vibeRoot] },
    { id: 'ws-dsh-a', title: 'DeepSeek Harness', directories: [ctx.workspace, extra], sessionIds: [dshRoot] },
  ])
  const backup = await runBackup(ctx.config, options(ctx))
  assert.equal(backup.ok, true, JSON.stringify(backup.errors))

  // Simulate the legacy workspace manifest written before models were scoped
  // to one workspace: Vibe's manifest carries DeepSeek Harness's id and a
  // polluted environment listing an existing extra directory. The per-session
  // archive still records Vibe's own id and directories, which must win.
  const sharedKey = workspaceKey(ctx.workspace)
  let pollutedManifestFile = null
  for (const directory of await readdir(join(ctx.repo, 'workspaces'), { withFileTypes: true })) {
    if (!directory.isDirectory()) continue
    const file = join(ctx.repo, 'workspaces', directory.name, 'workspace.json')
    const candidate = JSON.parse(await readFile(file, 'utf8'))
    if (candidate.workspaceId === 'ws-vibe-a') { pollutedManifestFile = file; break }
  }
  assert.ok(pollutedManifestFile)
  const pollutedManifest = JSON.parse(await readFile(pollutedManifestFile, 'utf8'))
  pollutedManifest.workspaceId = 'ws-dsh-a'
  pollutedManifest.directories = [ctx.workspace, extra]
  pollutedManifest.defaultEnvironmentId = 'env-ws-dsh-a'
  pollutedManifest.environments = [{ id: 'env-ws-dsh-a', resources: [{ kind: 'dir', path: ctx.workspace }, { kind: 'dir', path: extra }] }]
  await writeFile(pollutedManifestFile, JSON.stringify(pollutedManifest, null, 2) + '\n')

  // Simulate an older repository: the index predates workspaceId. The
  // per-session archive still carries workspace identity in its manifest.
  const indexPath = indexFile(ctx.repo, 'git')
  const oldIndex = JSON.parse(await readFile(indexPath, 'utf8'))
  for (const entry of Object.values(oldIndex.sessions)) delete entry.workspaceId
  await writeFile(indexPath, JSON.stringify(oldIndex, null, 2) + '\n')
  // Older repositories may also retain a manifest for an earlier directory of
  // the same workspace id. That historical manifest must not be dropped or
  // shadow the current one just because both carry the same workspaceId.
  await mkdir(join(ctx.repo, 'workspaces', 'legacy-vibe-key'), { recursive: true })
  await writeFile(join(ctx.repo, 'workspaces', 'legacy-vibe-key', 'workspace.json'), JSON.stringify({
    schema: 1, formatVersion: 2, workspaceKey: 'legacy-vibe-key', workspaceId: 'ws-vibe-a',
    title: 'Vibe Coding', path: ctx.workspace, sessions: [], subagentSessions: [],
  }, null, 2) + '\n')

  // Machine B has the same directories and titles but independently created
  // workspace ids. Its workspace order would make a path-only lookup attach
  // everything to the first workspace.
  const bHome = join(ctx.root, 'B-home')
  const bSessions = join(bHome, 'sessions')
  await mkdir(bSessions, { recursive: true })
  const bEnv = { ...process.env, DSH_HOME: bHome }
  const bCtx = { home: bHome, sessions: bSessions, workspace: ctx.workspace, env: bEnv }
  await writeModernRegistry(bCtx, [
    { id: 'ws-vibe-b', title: 'Vibe Coding', directories: [ctx.workspace], sessionIds: [] },
    { id: 'ws-dsh-b', title: 'DeepSeek Harness', directories: [ctx.workspace, extra], sessionIds: [] },
  ])
  const calls = []
  async function importOnB(buffer, target, hint) {
    const entries = readArchive(buffer)
    const manifest = JSON.parse(entries.find(entry => entry.name === 'session/manifest.json').data.toString('utf8'))
    const logEntry = entries.find(entry => entry.name === 'session/' + manifest.logName)
    const compressed = manifest.logName.endsWith('.zstd')
    const plain = decodeLog(logEntry.data, compressed)
    const newline = plain.indexOf('\n')
    const header = JSON.parse(plain.slice(0, newline))
    calls.push({ id: header.id, target, hint })
    const registryPath = join(bHome, 'storages', 'workspace.json')
    const registry = JSON.parse(await readFile(registryPath, 'utf8'))
    let entity
    if (hint && hint.workspaceId) entity = Object.values(registry.tables.workspaces).find(item => item.id === hint.workspaceId)
    if (!entity && hint && hint.workspaceTitle) entity = Object.values(registry.tables.workspaces).find(item => item.title === hint.workspaceTitle)
    assert.ok(entity, 'the importer can identify a workspace for ' + header.id + ' from ' + JSON.stringify(hint))
    if (manifest.subagent !== true && !entity.sessionIds.includes(header.id)) entity.sessionIds.push(header.id)
    await writeFile(registryPath, JSON.stringify(registry, null, 2))
    const dir = join(bSessions, projectKey(target), encodeSegment(header.id))
    await mkdir(dir, { recursive: true })
    const nextHeader = { ...header, cwd: target }
    await writeFile(join(dir, manifest.logName), encodeLog(JSON.stringify(nextHeader) + plain.slice(newline), compressed))
    return {
      ok: true,
      sessions: [{
        sessionId: header.id, cwd: target, logName: manifest.logName, archived: manifest.archived === true,
        subagent: manifest.subagent === true, parentSessionId: header.parentSession || null, delegationDepth: header.delegationDepth || 0,
      }],
      drafts: [],
    }
  }
  let suppliedManifests = null
  const restored = await runRestore(ctx.config, {
    sessionsRoot: bSessions, dshHome: bHome, env: bEnv, importSession: importOnB,
    prepareRestoreWorkspaces: async workspaces => { suppliedManifests = workspaces; return { applied: true, created: [] } },
  })
  assert.equal(restored.ok, true, JSON.stringify(restored.failed))
  const vibeManifests = (suppliedManifests || []).filter(item => item.workspaceId === 'ws-vibe-a')
  assert.deepEqual(vibeManifests.map(item => item.workspaceKey).sort(), ['legacy-vibe-key', workspaceKey(ctx.workspace)].sort())
  assert.ok((suppliedManifests || []).some(item => item.workspaceId === 'ws-dsh-a'), 'the other workspace sharing the directory is still present')
  const currentVibe = vibeManifests.find(item => item.workspaceKey === sharedKey)
  assert.deepEqual(currentVibe.directories, [ctx.workspace], 'only Vibe directories survive legacy model pollution')
  assert.deepEqual(currentVibe.environments, [{ id: 'env-ws-vibe-a', resources: [{ kind: 'dir', path: ctx.workspace }] }])
  assert.equal(currentVibe.defaultEnvironmentId, 'env-ws-vibe-a')
  assert.notEqual(currentVibe.workspaceId, 'ws-dsh-a')
  assert.equal(restored.counts.imported, 3)
  const byId = new Map(calls.map(call => [call.id, call]))
  assert.deepEqual(byId.get(vibeRoot).hint, { workspaceId: 'ws-vibe-a', workspaceTitle: 'Vibe Coding' })
  assert.deepEqual(byId.get(vibeChild).hint, { workspaceId: 'ws-vibe-a', workspaceTitle: 'Vibe Coding' })
  assert.deepEqual(byId.get(dshRoot).hint, { workspaceId: 'ws-dsh-a', workspaceTitle: 'DeepSeek Harness' })

  const registryB = JSON.parse(await readFile(join(bHome, 'storages', 'workspace.json'), 'utf8'))
  assert.deepEqual(registryB.tables.workspaces['ws-vibe-b'].sessionIds, [vibeRoot])
  assert.deepEqual(registryB.tables.workspaces['ws-dsh-b'].sessionIds, [dshRoot])
  assert.equal(Object.values(registryB.tables.workspaces).some(item => item.sessionIds.includes(vibeChild)), false, 'subagent contexts never enter workspace accounting')
  const vibeLog = decodeLog(await readFile(join(bSessions, projectKey(ctx.workspace), encodeSegment(vibeRoot), 'session.jsonl.zstd')), true)
  assert.equal(JSON.parse(vibeLog.slice(0, vibeLog.indexOf('\n'))).cwd, ctx.workspace)
})

test('connection test reaches a local bare remote', async () => {
  const ctx = await setup()
  const result = await testConnection(ctx.config)
  assert.equal(result.ok, true)
  assert.equal(result.found, false)
})

test('Git sync commits and pushes view preferences, including preference-only changes', async () => {
  const ctx = await setup()
  const id = 'session-pref'
  await writeSession(ctx, id, 'with layout')
  await writeRegistry(ctx, [id], [], ['session-pref'])
  await writeConfig(ctx.config)
  const manualView = {
    groupBy: 'workspace', orderBy: 'manual', groupExpansion: { w1: true }, archivedFilter: 'default',
    sessionOrderByAccount: { w1: ['session-pref'], '': [], __flat_session_order__: ['session-pref'] },
  }
  await saveLocalPreferencesFromView(manualView, process.env)

  const first = await runBackup(ctx.config, options(ctx))
  assert.equal(first.ok, true)
  assert.equal(first.committed, true)
  assert.equal(first.pushed, true)
  assert.equal(first.preferences.synced, true)
  assert.equal(first.preferences.changed, true)
  assert.equal(existsSync(preferencesFile(ctx.repo, 'git')), true)
  const localPrefs = await readPreferences(ctx.repo, 'git')
  assert.equal(localPrefs.orderBy, 'manual')
  assert.deepEqual(localPrefs.pinnedSessionIds, ['session-pref'])
  assert.deepEqual(localPrefs.accounts.workspaces[workspaceKey(ctx.workspace)].sessionIds, ['session-pref'])
  const pushedRaw = execFileSync('git', ['-C', ctx.remote, 'show', 'main:.dsh-sync/preferences.json'], { encoding: 'utf8' })
  const pushed = JSON.parse(pushedRaw)
  assert.equal(pushed.schema, 1)
  assert.equal(pushed.kind, 'dsh-session-sync-preferences')
  assert.equal(pushed.orderBy, 'manual')
  assert.deepEqual(pushed.pinnedSessionIds, ['session-pref'])
  const commitsAfterFirst = execFileSync('git', ['-C', ctx.repo, 'log', '--oneline'], { encoding: 'utf8' }).trim().split('\n').length
  assert.equal((await readState(ctx.repo)).preferences.remoteHash, hashPreferences(localPrefs))

  // Same view: nothing to commit or push.
  const second = await runBackup(ctx.config, options(ctx))
  assert.equal(second.counts.unchanged, 1)
  assert.equal(second.preferences.changed, false)
  assert.equal(second.committed, false)
  assert.equal(second.pushed, false)
  assert.equal(execFileSync('git', ['-C', ctx.repo, 'log', '--oneline'], { encoding: 'utf8' }).trim().split('\n').length, commitsAfterFirst)

  // Switching back to Recently updated changes no session file, yet must be committed and pushed.
  const updatedView = { ...manualView, orderBy: 'updated', sessionOrderByAccount: {} }
  await saveLocalPreferencesFromView(updatedView, process.env)
  const third = await runBackup(ctx.config, options(ctx))
  assert.equal(third.ok, true)
  assert.equal(third.counts.unchanged, 1)
  assert.equal(third.preferences.changed, true)
  assert.equal(third.preferences.orderBy, 'updated')
  assert.equal(third.committed, true)
  assert.equal(third.pushed, true)
  assert.equal(execFileSync('git', ['-C', ctx.repo, 'log', '--oneline'], { encoding: 'utf8' }).trim().split('\n').length, commitsAfterFirst + 1)
  const pushedUpdated = JSON.parse(execFileSync('git', ['-C', ctx.remote, 'show', 'main:.dsh-sync/preferences.json'], { encoding: 'utf8' }))
  assert.equal(pushedUpdated.orderBy, 'updated')
  assert.deepEqual(pushedUpdated.pinnedSessionIds, ['session-pref'])
  assert.deepEqual(pushedUpdated.accounts.workspaces, {})
  assert.deepEqual(pushedUpdated.accounts.flat, [])
  const finalRemote = await readPreferences(ctx.repo, 'git')
  const finalState = await readState(ctx.repo)
  assert.equal(finalState.preferences.localHash, hashPreferences(finalRemote))
  assert.equal(finalState.preferences.remoteHash, hashPreferences(finalRemote))
  assert.equal(finalState.preferences.awaitingLocalHash, false)
})
