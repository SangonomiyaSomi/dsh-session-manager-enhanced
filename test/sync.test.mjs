import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readArchive } from '../lib/archive.js'
import { decodeLog, encodeLog, encodeSegment, projectKey } from '../lib/log-format.js'
import { hashPreferences, workspaceKey } from '../lib/preferences.js'
import {
  buildSessionPackage,
  configFile,
  indexFile,
  preferencesFile,
  readIndex,
  readPreferences,
  readState,
  runBackup,
  runRestore,
  saveLocalPreferencesFromView,
  scanLocalSessions,
  stateFile,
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
  assert.equal((await readState(ctx.repo)).sessions[id].deleted, true)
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
