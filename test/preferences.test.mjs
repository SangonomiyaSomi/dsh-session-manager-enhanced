import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main as cliMain } from '../lib/sync-cli.js'
import {
  FLAT_ORDER_ACCOUNT_KEY,
  UNGROUPED_ACCOUNT_KEY,
  hashPreferences,
  normalizePreferences,
  preferencesFromView,
  withoutPreferenceSessions,
  workspaceKey,
} from '../lib/preferences.js'
import {
  configFile,
  preferencesFile,
  readPreferences,
  readPreferencesMirror,
  readState,
  runBackup,
  runRestore,
  saveLocalPreferencesFromView,
  writeConfig,
} from '../lib/sync.js'

// ---------------------------------------------------------------------------
// Fixtures: two machines sharing one OneDrive repository. These tests exercise
// the layout/pin snapshot in isolation; no session logs are needed because the
// engine applies preferences independently from session import.
// ---------------------------------------------------------------------------

async function setupCloud(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prefs-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const oneDriveRoot = join(root, 'OneDrive')
  const repo = join(oneDriveRoot, 'DSH-Session-Sync')
  await mkdir(oneDriveRoot, { recursive: true })
  async function machine(name) {
    const home = join(root, name, 'dsh-home')
    const sessions = join(home, 'sessions')
    const workspace = join(root, name, 'workspace')
    await mkdir(sessions, { recursive: true })
    await mkdir(workspace, { recursive: true })
    return { name, home, sessions, workspace, env: { ...process.env, DSH_HOME: home, DSH_SYNC_ONEDRIVE_ROOT: oneDriveRoot } }
  }
  const A = await machine('A')
  const B = await machine('B')
  return { root, oneDriveRoot, repo, A, B }
}

function configFor(repo, extra = {}) {
  return {
    provider: 'onedrive', localDir: repo, remoteUrl: '', branch: 'main', authMode: 'credential',
    deleteMode: 'keep', autoBackup: false, autoRestore: false, scope: 'all', workspacePaths: [],
    includeAttachments: true, fallbackWorkspacePath: '', restoreDeleted: false, syncPreferences: true, ...extra,
  }
}

async function writeRegistry(machine, { sessionIds = [], archived = [], pinned = [] } = {}) {
  await mkdir(join(machine.home, 'storages'), { recursive: true })
  await writeFile(join(machine.home, 'storages', 'workspace.json'), JSON.stringify({
    global: { archivedSessionIds: archived, pinnedSessionIds: pinned },
    tables: {
      workspaces: {
        ['ws-' + machine.name]: { id: 'ws-' + machine.name, path: machine.workspace, title: 'WS ' + machine.name, sessionIds },
      },
    },
  }, null, 2))
}

function viewFor(machine, { orderBy = 'manual', workspaceOrder = [], ungrouped = [], flat = [] } = {}) {
  return {
    groupBy: 'workspace',
    orderBy,
    groupExpansion: {},
    sessionOrderByAccount: orderBy === 'manual'
      ? { ['ws-' + machine.name]: workspaceOrder, [UNGROUPED_ACCOUNT_KEY]: ungrouped, [FLAT_ORDER_ACCOUNT_KEY]: flat }
      : {},
    archivedFilter: 'default',
  }
}

function backupOptions(machine, extra = {}) {
  return { sessionsRoot: machine.sessions, dshHome: machine.home, env: machine.env, ...extra }
}

function restoreOptions(machine) {
  return {
    sessionsRoot: machine.sessions,
    dshHome: machine.home,
    env: machine.env,
    importSession: async () => { throw new Error('no session archives are expected in the preference fixture') },
    archiveLocal: async () => {},
    deleteLocal: async () => {},
  }
}

test('portable preference snapshots map local workspace UUIDs to stable keys and hash only synced fields', () => {
  const workspaces = [
    { id: 'uuid-alpha', path: 'D:\\Work\\Alpha', title: 'Alpha' },
    { id: 'uuid-beta', path: 'D:/Work/Beta', title: 'Beta' },
  ]
  const view = {
    groupBy: 'workspace',
    orderBy: 'manual',
    sessionOrderByAccount: {
      'uuid-alpha': ['s2', 's1', 's2', ''],
      'uuid-beta': ['s4', 's3'],
      '': ['s5', 's5'],
      __flat_session_order__: ['s2', 's1', 's4', 's3', 's5'],
      'stale-workspace-uuid': ['ignored'],
    },
    groupExpansion: { 'uuid-alpha': true },
    archivedFilter: 'default',
  }
  const snapshot = preferencesFromView(view, { workspaces, pinnedSessionIds: ['s2', 's4', 's2'], updatedAt: '2026-12-19T00:00:00.000Z' })
  assert.equal(snapshot.schema, 1)
  assert.equal(snapshot.kind, 'dsh-session-sync-preferences')
  assert.equal(snapshot.orderBy, 'manual')
  assert.deepEqual(snapshot.pinnedSessionIds, ['s2', 's4'])
  assert.deepEqual(snapshot.accounts.workspaces[workspaceKey('d:/work/alpha')], {
    path: 'D:\\Work\\Alpha', title: 'Alpha', sessionIds: ['s2', 's1'],
  })
  assert.deepEqual(snapshot.accounts.workspaces[workspaceKey('D:/Work/Beta')].sessionIds, ['s4', 's3'])
  assert.equal(Object.keys(snapshot.accounts.workspaces).length, 2, 'unknown local UUIDs are dropped')
  assert.deepEqual(snapshot.accounts.ungrouped, ['s5'])
  assert.deepEqual(snapshot.accounts.flat, ['s2', 's1', 's4', 's3', 's5'])

  assert.equal(workspaceKey('D:/Work/Beta'), workspaceKey('d:\\work\\beta\\'))
  assert.equal(preferencesFromView(null), null)

  // Hashing ignores timestamps, workspace display titles and absolute paths,
  // but changes with sort mode, pinned order or any manual order.
  const baseHash = hashPreferences(snapshot)
  assert.equal(hashPreferences({ ...snapshot, updatedAt: '2030-01-01T00:00:00.000Z' }), baseHash)
  const renamed = normalizePreferences(snapshot)
  renamed.accounts.workspaces[workspaceKey('D:/Work/Beta')].title = 'Beta renamed'
  renamed.accounts.workspaces[workspaceKey('D:/Work/Beta')].path = 'E:\\Elsewhere\\Beta'
  assert.equal(hashPreferences(renamed), baseHash)
  assert.notEqual(hashPreferences({ ...snapshot, orderBy: 'updated' }), baseHash)
  assert.notEqual(hashPreferences({ ...snapshot, pinnedSessionIds: ['s4', 's2'] }), baseHash)
  const reordered = normalizePreferences(snapshot)
  reordered.accounts.flat = ['s1', 's2', 's4', 's3', 's5']
  assert.notEqual(hashPreferences(reordered), baseHash)

  // Normalization is defensive: unknown fields, duplicates and bad entries are dropped.
  const key = workspaceKey('D:/Work/Beta')
  const normalized = normalizePreferences({
    orderBy: 'some-future-mode',
    pinnedSessionIds: ['a', 'a', 3, '', 'b'],
    accounts: {
      workspaces: {
        [key]: { path: 'D:/Work/Beta', sessionIds: ['b', 'b', 'a', 4] },
        invalid: { path: '', sessionIds: ['x'] },
      },
      ungrouped: ['u', 'u'],
      flat: 'not-an-array',
    },
  })
  assert.equal(normalized.orderBy, 'updated')
  assert.deepEqual(normalized.pinnedSessionIds, ['a', 'b'])
  assert.deepEqual(Object.keys(normalized.accounts.workspaces), [key])
  assert.deepEqual(normalized.accounts.workspaces[key].sessionIds, ['b', 'a'])
  assert.deepEqual(normalized.accounts.ungrouped, ['u'])
  assert.deepEqual(normalized.accounts.flat, [])

  // Invalid sessions are removed from pins and every manual-order account.
  const cleaned = withoutPreferenceSessions(snapshot, ['s2', 's5'])
  assert.deepEqual(cleaned.pinnedSessionIds, ['s4'])
  assert.deepEqual(cleaned.accounts.workspaces[workspaceKey('D:/Work/Alpha')].sessionIds, ['s1'])
  assert.deepEqual(cleaned.accounts.workspaces[workspaceKey('D:/Work/Beta')].sessionIds, ['s4', 's3'])
  assert.deepEqual(cleaned.accounts.ungrouped, [])
  assert.deepEqual(cleaned.accounts.flat, ['s1', 's4', 's3'])
  assert.equal(cleaned.updatedAt, snapshot.updatedAt)
  assert.equal(hashPreferences(cleaned), hashPreferences(withoutPreferenceSessions(snapshot, ['s2', 's5'])))
})

test('OneDrive: pinned order, manual order and sort mode sync both ways with local-change and conflict protection', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  const cfgA = configFor(repo)
  const cfgB = configFor(repo)
  await writeConfig(cfgA, configFile(A.env), A.env)
  await writeConfig(cfgB, configFile(B.env), B.env)

  // ----- A builds a manual layout and pins two sessions (newest pin first). -----
  await writeRegistry(A, { pinned: ['s2', 's1'] })
  const seededA = await saveLocalPreferencesFromView(viewFor(A, { workspaceOrder: ['s2', 's1', 's3'], flat: ['s2', 's1', 's3'] }), A.env)
  assert.equal(seededA.confirmed, false, 'no restore is awaiting confirmation yet')
  assert.equal(seededA.snapshot.orderBy, 'manual')
  assert.deepEqual(seededA.snapshot.pinnedSessionIds, ['s2', 's1'])

  const backupA = await runBackup(cfgA, backupOptions(A))
  assert.equal(backupA.ok, true)
  assert.equal(backupA.provider, 'onedrive')
  assert.deepEqual(
    { enabled: backupA.preferences.enabled, synced: backupA.preferences.synced, changed: backupA.preferences.changed, orderBy: backupA.preferences.orderBy, pinned: backupA.preferences.pinned },
    { enabled: true, synced: true, changed: true, orderBy: 'manual', pinned: 2 },
  )
  assert.equal(existsSync(join(repo, 'dsh-sync', 'preferences.json')), true)
  const remoteA = await readPreferences(repo, 'onedrive')
  assert.equal(remoteA.orderBy, 'manual')
  assert.deepEqual(remoteA.pinnedSessionIds, ['s2', 's1'])
  assert.deepEqual(remoteA.accounts.workspaces[workspaceKey(A.workspace)].sessionIds, ['s2', 's1', 's3'])
  assert.deepEqual(remoteA.accounts.flat, ['s2', 's1', 's3'])
  const hashA = hashPreferences(remoteA)
  const stateA0 = await readState(repo, A.env)
  assert.equal(stateA0.preferences.localHash, hashA)
  assert.equal(stateA0.preferences.remoteHash, hashA)
  assert.equal(stateA0.preferences.awaitingLocalHash, false)

  // Unchanged layout: no rewrite even though each snapshot has a timestamp.
  const rawBefore = await readFile(preferencesFile(repo, 'onedrive'), 'utf8')
  const againA = await runBackup(cfgA, backupOptions(A))
  assert.equal(againA.preferences.synced, true)
  assert.equal(againA.preferences.changed, false)
  assert.equal(await readFile(preferencesFile(repo, 'onedrive'), 'utf8'), rawBefore)

  // ----- B starts with its own layout, then restores A's snapshot. -----
  await writeRegistry(B, { pinned: ['s1'] })
  await saveLocalPreferencesFromView(viewFor(B, { orderBy: 'updated' }), B.env)
  const restoreB1 = await runRestore(cfgB, restoreOptions(B))
  assert.equal(restoreB1.ok, true)
  assert.equal(restoreB1.preferences.action, 'apply')
  assert.equal(restoreB1.preferences.snapshot.orderBy, 'manual')
  assert.deepEqual(restoreB1.preferences.snapshot.pinnedSessionIds, ['s2', 's1'])
  assert.deepEqual(restoreB1.preferences.snapshot.accounts.workspaces[workspaceKey(A.workspace)].sessionIds, ['s2', 's1', 's3'])
  let stateB = await readState(repo, B.env)
  assert.equal(stateB.preferences.awaitingLocalHash, true)
  assert.equal(stateB.preferences.remoteHash, hashA)
  assert.equal(stateB.preferences.localHash, null)

  // The renderer applies the snapshot to its own workspace UUIDs; its mirror
  // post confirms B's local baseline (which uses B's path hash, not A's).
  await writeRegistry(B, { pinned: ['s2', 's1'] })
  const confirmedB = await saveLocalPreferencesFromView(viewFor(B, { workspaceOrder: ['s2', 's1', 's3'], flat: ['s2', 's1', 's3'] }), B.env, { confirm: true })
  assert.equal(confirmedB.confirmed, true)
  stateB = await readState(repo, B.env)
  const hashB1 = stateB.preferences.localHash
  assert.ok(hashB1)
  assert.equal(stateB.preferences.awaitingLocalHash, false)
  assert.equal(stateB.preferences.remoteHash, hashA)
  assert.notEqual(hashB1, hashA, 'local baseline is normalized with this device’s workspace keys')

  // Nothing changed on either side -> no re-apply.
  const restoreB2 = await runRestore(cfgB, restoreOptions(B))
  assert.equal(restoreB2.preferences.action, 'unchanged')
  assert.ok(restoreB2.preferences.snapshot, 'unchanged returns the snapshot so the host can re-verify live pins')
  assert.deepEqual(restoreB2.preferences.snapshot.pinnedSessionIds, ['s2', 's1'])

  // ----- B edits its layout locally. Remote still equals B's baseline. -----
  await writeRegistry(B, { pinned: ['s3', 's1'] })
  await saveLocalPreferencesFromView(viewFor(B, { workspaceOrder: ['s1', 's3', 's2'], ungrouped: ['s3'], flat: ['s1', 's3', 's2'] }), B.env)
  const restoreBLocal = await runRestore(cfgB, restoreOptions(B))
  assert.equal(restoreBLocal.preferences.action, 'local-changed', 'local layout edits are not overwritten by the older remote snapshot')
  assert.equal(restoreBLocal.preferences.snapshot, undefined)

  // Backing up B publishes B's layout; pinned list is read fresh from B's registry.
  const backupB = await runBackup(cfgB, backupOptions(B))
  assert.equal(backupB.preferences.changed, true)
  assert.equal(backupB.preferences.pinned, 2)
  const remoteB = await readPreferences(repo, 'onedrive')
  assert.deepEqual(remoteB.pinnedSessionIds, ['s3', 's1'])
  assert.deepEqual(remoteB.accounts.workspaces[workspaceKey(B.workspace)].sessionIds, ['s1', 's3', 's2'])
  assert.deepEqual(remoteB.accounts.ungrouped, ['s3'])
  assert.deepEqual(remoteB.accounts.flat, ['s1', 's3', 's2'])
  assert.equal(Object.keys(remoteB.accounts.workspaces).includes(workspaceKey(A.workspace)), false)
  const hashB = hashPreferences(remoteB)
  assert.notEqual(hashB, hashA)
  stateB = await readState(repo, B.env)
  assert.equal(stateB.preferences.localHash, hashB)
  assert.equal(stateB.preferences.remoteHash, hashB)

  // ----- A was untouched since its backup, so it adopts B's newer snapshot. -----
  const restoreA1 = await runRestore(cfgA, restoreOptions(A))
  assert.equal(restoreA1.preferences.action, 'apply')
  assert.deepEqual(restoreA1.preferences.snapshot.pinnedSessionIds, ['s3', 's1'])
  assert.deepEqual(restoreA1.preferences.snapshot.accounts.workspaces[workspaceKey(B.workspace)].sessionIds, ['s1', 's3', 's2'])
  let stateA = await readState(repo, A.env)
  assert.equal(stateA.preferences.awaitingLocalHash, true)
  assert.equal(stateA.preferences.remoteHash, hashB)
  await writeRegistry(A, { pinned: ['s3', 's1'] })
  const confirmedA = await saveLocalPreferencesFromView(viewFor(A, { workspaceOrder: ['s1', 's3', 's2'], ungrouped: ['s3'], flat: ['s1', 's3', 's2'] }), A.env, { confirm: true })
  assert.equal(confirmedA.confirmed, true)
  stateA = await readState(repo, A.env)
  assert.equal(stateA.preferences.awaitingLocalHash, false)
  assert.equal(stateA.preferences.remoteHash, hashB)

  // ----- Both devices change the layout before syncing -> conflict keeps local. -----
  await saveLocalPreferencesFromView(viewFor(A, { workspaceOrder: ['s3', 's1', 's2'], flat: ['s3', 's1', 's2'] }), A.env)
  await writeRegistry(B, { pinned: ['s1'] })
  await saveLocalPreferencesFromView(viewFor(B, { workspaceOrder: ['s2', 's1', 's3'], flat: ['s2', 's1', 's3'] }), B.env)
  const backupB2 = await runBackup(cfgB, backupOptions(B))
  assert.equal(backupB2.preferences.changed, true)
  const hashRemote2 = hashPreferences(await readPreferences(repo, 'onedrive'))
  assert.notEqual(hashRemote2, hashB)
  assert.deepEqual((await readState(repo, B.env)).preferences.localHash, hashRemote2)

  const mirrorBeforeConflict = await readPreferencesMirror(A.env)
  const conflict = await runRestore(cfgA, restoreOptions(A))
  assert.equal(conflict.preferences.action, 'conflict')
  assert.equal(conflict.preferences.snapshot, undefined)
  assert.deepEqual(await readPreferencesMirror(A.env), mirrorBeforeConflict, 'local mirror is untouched on conflict')
  stateA = await readState(repo, A.env)
  assert.equal(stateA.preferences.awaitingLocalHash, false)
  assert.equal(stateA.preferences.remoteHash, hashB)

  // A decides to keep its local arrangement: the next backup publishes it, local wins.
  const backupAFinal = await runBackup(cfgA, backupOptions(A))
  assert.equal(backupAFinal.preferences.changed, true)
  const remoteFinal = await readPreferences(repo, 'onedrive')
  assert.deepEqual(remoteFinal.pinnedSessionIds, ['s3', 's1'])
  assert.deepEqual(remoteFinal.accounts.workspaces[workspaceKey(A.workspace)].sessionIds, ['s3', 's1', 's2'])
  assert.equal(hashPreferences(remoteFinal), hashPreferences(await readPreferencesMirror(A.env)))
})

test('OneDrive: switching sort back to recently updated syncs the mode and clears remote manual orders', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  const cfgA = configFor(repo)
  const cfgB = configFor(repo)
  await writeConfig(cfgA, configFile(A.env), A.env)
  await writeConfig(cfgB, configFile(B.env), B.env)
  await writeRegistry(A, { pinned: ['s2'] })
  await saveLocalPreferencesFromView(viewFor(A, { workspaceOrder: ['s2', 's1'], flat: ['s2', 's1'] }), A.env)
  await runBackup(cfgA, backupOptions(A))
  await writeRegistry(B, { pinned: [] })
  await saveLocalPreferencesFromView(viewFor(B, { orderBy: 'updated' }), B.env)
  const first = await runRestore(cfgB, restoreOptions(B))
  assert.equal(first.preferences.action, 'apply')
  assert.equal(first.preferences.orderBy, 'manual')
  await writeRegistry(B, { pinned: ['s2'] })
  const confirmedB2 = await saveLocalPreferencesFromView(viewFor(B, { workspaceOrder: ['s2', 's1'], flat: ['s2', 's1'] }), B.env, { confirm: true })
  assert.equal(confirmedB2.confirmed, true)

  // On A the user goes back to Recently updated. DSH clears manual orders and
  // keeps pinned membership; that mode change is itself a preferences change.
  const updatedView = viewFor(A, { orderBy: 'updated' })
  await saveLocalPreferencesFromView(updatedView, A.env)
  const pushed = await runBackup(cfgA, backupOptions(A))
  assert.equal(pushed.preferences.changed, true)
  assert.equal(pushed.preferences.orderBy, 'updated')
  const remote = await readPreferences(repo, 'onedrive')
  assert.equal(remote.orderBy, 'updated')
  assert.deepEqual(remote.pinnedSessionIds, ['s2'])
  assert.deepEqual(remote.accounts.flat, [])
  assert.deepEqual(remote.accounts.workspaces, {})
  assert.equal(remote.accounts.ungrouped.length, 0)

  const applied = await runRestore(cfgB, restoreOptions(B))
  assert.equal(applied.preferences.action, 'apply')
  assert.equal(applied.preferences.snapshot.orderBy, 'updated')
  assert.deepEqual(applied.preferences.snapshot.accounts.workspaces, {})
  assert.deepEqual(applied.preferences.snapshot.accounts.flat, [])
})

test('OneDrive: an explicit manual restore adopts the repository layout and pins even after a layout conflict', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  const cfgA = configFor(repo)
  const cfgB = configFor(repo)
  await writeConfig(cfgA, configFile(A.env), A.env)
  await writeConfig(cfgB, configFile(B.env), B.env)

  // Source B publishes the first layout (manual, pinned s2).
  await writeRegistry(B, { pinned: ['s2'] })
  await saveLocalPreferencesFromView(viewFor(B, { workspaceOrder: ['s2', 's1', 's3'], flat: ['s2', 's1', 's3'] }), B.env)
  await runBackup(cfgB, backupOptions(B))

  // A restores initially and confirms its baseline.
  await writeRegistry(A, { pinned: [] })
  await saveLocalPreferencesFromView(viewFor(A, { orderBy: 'updated' }), A.env)
  const initial = await runRestore(cfgA, restoreOptions(A))
  assert.equal(initial.preferences.action, 'apply')
  await writeRegistry(A, { pinned: ['s2'] })
  const confirmed = await saveLocalPreferencesFromView(viewFor(A, { workspaceOrder: ['s2', 's1', 's3'], flat: ['s2', 's1', 's3'] }), A.env, { confirm: true })
  assert.equal(confirmed.confirmed, true)
  const baselineState = await readState(repo, A.env)
  assert.equal(baselineState.preferences.awaitingLocalHash, false)

  // A edits its local layout (for example after deleting sessions / un-pinning),
  // while B publishes a newer layout with different pins.
  await writeRegistry(A, { pinned: [] })
  await saveLocalPreferencesFromView(viewFor(A, { workspaceOrder: ['s1', 's3'], flat: ['s1', 's3'] }), A.env)
  await writeRegistry(B, { pinned: ['s3', 's1'] })
  await saveLocalPreferencesFromView(viewFor(B, { workspaceOrder: ['s1', 's3', 's2'], ungrouped: ['s3'], flat: ['s1', 's3', 's2'] }), B.env)
  await runBackup(cfgB, backupOptions(B))

  // Automatic/protective restore keeps local dirty layout and reports conflict.
  const protective = await runRestore(cfgA, restoreOptions(A))
  assert.equal(protective.preferences.action, 'conflict')
  assert.equal(protective.preferences.snapshot, undefined)
  assert.equal((await readState(repo, A.env)).preferences.awaitingLocalHash, false)

  // Manual restore from the sync page sets forcePreferences: repository wins.
  const forced = await runRestore(cfgA, { ...restoreOptions(A), forcePreferences: true })
  assert.equal(forced.preferences.action, 'apply')
  assert.equal(forced.preferences.forced, true)
  assert.equal(forced.preferences.overrode, 'conflict')
  assert.equal(forced.preferences.snapshot.orderBy, 'manual')
  assert.deepEqual(forced.preferences.snapshot.pinnedSessionIds, ['s3', 's1'])
  assert.deepEqual(forced.preferences.snapshot.accounts.workspaces[workspaceKey(B.workspace)].sessionIds, ['s1', 's3', 's2'])
  const awaiting = await readState(repo, A.env)
  assert.equal(awaiting.preferences.awaitingLocalHash, true)
  assert.equal(awaiting.preferences.remoteHash, hashPreferences(forced.preferences.snapshot))

  // The renderer applies it and confirms; the following protective restore is unchanged.
  await writeRegistry(A, { pinned: ['s3', 's1'] })
  const applied = await saveLocalPreferencesFromView(viewFor(A, { workspaceOrder: ['s1', 's3', 's2'], ungrouped: ['s3'], flat: ['s1', 's3', 's2'] }), A.env, { confirm: true })
  assert.equal(applied.confirmed, true)
  const stable = await runRestore(cfgA, restoreOptions(A))
  assert.equal(stable.preferences.action, 'unchanged')
  assert.deepEqual(stable.preferences.snapshot.pinnedSessionIds, ['s3', 's1'])
})

test('OneDrive: disabled preference sync neither writes nor reads shared layout snapshots', async (t) => {
  const { repo, A, B } = await setupCloud(t)
  const cfgA = configFor(repo, { syncPreferences: false })
  const cfgB = configFor(repo, { syncPreferences: false })
  await writeConfig(cfgA, configFile(A.env), A.env)
  await writeRegistry(A, { pinned: ['s2'] })
  await saveLocalPreferencesFromView(viewFor(A, { workspaceOrder: ['s2', 's1'], flat: ['s2', 's1'] }), A.env)
  const backup = await runBackup(cfgA, backupOptions(A))
  assert.equal(backup.preferences.enabled, false)
  assert.equal(backup.preferences.synced, false)
  assert.equal(existsSync(preferencesFile(repo, 'onedrive')), false)

  // Even if a snapshot exists in a shared repository, a disabled device ignores it.
  await writeFile(preferencesFile(repo, 'onedrive'), JSON.stringify({ schema: 1, kind: 'dsh-sync-preferences', orderBy: 'manual', pinnedSessionIds: ['s2'], accounts: { workspaces: {}, ungrouped: [], flat: [] }, updatedAt: new Date().toISOString() }))
  const restore = await runRestore(cfgB, restoreOptions(B))
  assert.equal(restore.preferences.enabled, false)
  assert.equal(restore.preferences.action, 'disabled')
  assert.equal(restore.preferences.snapshot, undefined)
})

test('OneDrive: corrupt or unknown shared preferences are reported without failing session restore', async (t) => {
  const { repo, A } = await setupCloud(t)
  const cfg = configFor(repo)
  await writeConfig(cfg, configFile(A.env), A.env)
  await runBackup(cfg, backupOptions(A))
  await writeFile(preferencesFile(repo, 'onedrive'), '{ not json')
  const restore = await runRestore(cfg, restoreOptions(A))
  assert.equal(restore.ok, true)
  assert.equal(restore.preferences.action, 'invalid')
  assert.match(restore.preferences.message, /not valid JSON/)
  await writeFile(preferencesFile(repo, 'onedrive'), JSON.stringify({ schema: 99, kind: 'other', updatedAt: new Date().toISOString() }))
  const unsupported = await runRestore(cfg, restoreOptions(A))
  assert.equal(unsupported.ok, true)
  assert.equal(unsupported.preferences.action, 'invalid')
  assert.match(unsupported.preferences.message, /unsupported format/)
})

test('OneDrive: the offline exit/CLI backup includes the mirrored view preferences', async (t) => {
  const { repo, A } = await setupCloud(t)
  const cfg = configFor(repo, { autoBackup: true })
  const file = configFile(A.env)
  await writeConfig(cfg, file, A.env)
  await writeRegistry(A, { pinned: ['s2', 's1'] })
  await saveLocalPreferencesFromView(viewFor(A, { workspaceOrder: ['s2', 's1'], flat: ['s2', 's1'] }), A.env)
  const result = await cliMain(['backup', '--config', file], A.env)
  assert.equal(result.ok, true)
  assert.equal(result.preferences.synced, true)
  assert.equal(result.preferences.changed, true)
  assert.equal(result.preferences.orderBy, 'manual')
  const remote = await readPreferences(repo, 'onedrive')
  assert.equal(remote.orderBy, 'manual')
  assert.deepEqual(remote.pinnedSessionIds, ['s2', 's1'])
  assert.deepEqual(remote.accounts.workspaces[workspaceKey(A.workspace)].sessionIds, ['s2', 's1'])
})
