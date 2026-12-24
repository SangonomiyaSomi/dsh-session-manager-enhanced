import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { encodeLog, encodeSegment, projectKey, sessionLogName } from '../lib/log-format.js'
import {
  getStartupRepairReport,
  repairHomeDir,
  repairWorkspaceAccounting,
  runStartupWorkspaceRepair,
} from '../lib/startup-repair.js'

const FIXED_NOW = () => new Date('2026-12-24T10:57:01.559Z')
const FIXED_BACKUP = 'workspace.json.repair-backup-20261224T105701559Z.bak'
const SESSION_A = 'session-2e88c4bf-ec1e-4aef-9b4d-6ab6f2a78725'
const SESSION_B = 'session-71d7a1f5-3d8e-42d7-80e3-8a3a36eb1c6e'

async function makeHome(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsme-startup-repair-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const alpha = join(root, 'work', 'alpha')
  const beta = join(root, 'work', 'beta')
  await mkdir(alpha, { recursive: true })
  await mkdir(beta, { recursive: true })
  return { root, home: join(root, 'home'), alpha, beta }
}

async function writeWorkspaceState(home, records, options = {}) {
  const table = {}
  let index = 0
  for (const [workspaceId, record] of Object.entries(records)) {
    table[workspaceId] = {
      path: record.path,
      title: record.title ?? '示例项目',
      sessionIds: record.sessionIds,
      createdAt: record.createdAt ?? `2026-12-24T10:14:${String(10 + index).padStart(2, '0')}.000Z`,
      updatedAt: record.updatedAt ?? `2026-12-24T10:14:${String(20 + index).padStart(2, '0')}.000Z`,
      ...(record.extra ?? {}),
    }
    index++
  }
  const doc = {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      workspaceIds: Object.keys(records),
      archivedSessionIds: [],
      pinnedSessionIds: [],
      ...(options.global ?? {}),
    },
    tables: { workspaces: table },
    ...(options.top ?? {}),
  }
  const path = join(home, 'storages', 'workspace.json')
  await mkdir(dirname(path), { recursive: true })
  const text = `${JSON.stringify(doc, null, 2)}\n`
  await writeFile(path, text, 'utf8')
  return { path, text, doc }
}

async function writeSessionLog(home, bucketCwd, id, headerFields = {}, options = {}) {
  const compressed = options.compressed !== false
  const header = {
    type: 'session',
    version: 4,
    id,
    createdAt: 1766561665000,
    cwd: bucketCwd,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
    ...headerFields,
  }
  const dir = join(home, 'sessions', projectKey(bucketCwd), encodeSegment(id))
  await mkdir(dir, { recursive: true })
  const name = sessionLogName(4, compressed ? 'zstd' : 'none')
  const text = `${JSON.stringify(header)}\n${JSON.stringify({ type: 'user/message', seq: 0, time: 1766561666000, data: { text: '演示消息' } })}\n`
  await writeFile(join(dir, name), encodeLog(text, compressed))
  return join(dir, name)
}

async function storagesEntries(home) {
  try {
    return (await readdir(join(home, 'storages'))).sort()
  } catch {
    return []
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

test('repairs a moved session left accounted by both workspaces and backs up the original', async (t) => {
  const { home, alpha, beta } = await makeHome(t)
  const wsAlpha = 'ws-alpha'
  const wsBeta = 'ws-beta'
  await writeSessionLog(home, beta, SESSION_A)
  const original = await writeWorkspaceState(home, {
    [wsAlpha]: { path: alpha, title: '示例项目', sessionIds: [SESSION_A] },
    [wsBeta]: { path: beta, title: '示例项目', sessionIds: [SESSION_A], extra: { customField: { keep: ['x'] } } },
  }, { global: { defaultWorkspaceId: wsBeta }, top: { futureSection: { keep: true } } })
  const before = await readFile(original.path)

  const report = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(report.status, 'repaired')
  assert.equal(report.changed, true)
  assert.equal(report.workspaceFile, original.path)
  assert.equal(report.sessionsDir, join(home, 'sessions'))
  assert.equal(report.backupFile, join(dirname(original.path), FIXED_BACKUP))
  assert.deepEqual(report.unresolved, [])
  assert.deepEqual(report.repaired, [{
    sessionId: SESSION_A,
    keptWorkspaceId: wsBeta,
    actualCwd: beta,
    removedFrom: [{ workspaceId: wsAlpha, removed: 1 }],
    removedDuplicatesFromKept: 0,
  }])

  // The original bytes survive verbatim next to the repaired unit.
  assert.deepEqual(await readFile(report.backupFile), before)

  const after = await readJson(original.path)
  const expected = JSON.parse(original.text)
  expected.tables.workspaces[wsAlpha].sessionIds = []
  assert.deepEqual(after, expected)
  assert.deepEqual(after.tables.workspaces[wsAlpha].sessionIds, [])
  assert.deepEqual(after.tables.workspaces[wsBeta].sessionIds, [SESSION_A])
  assert.equal(after.tables.workspaces[wsAlpha].updatedAt, JSON.parse(original.text).tables.workspaces[wsAlpha].updatedAt)
  assert.deepEqual(after.tables.workspaces[wsBeta].customField, { keep: ['x'] })
  assert.deepEqual(after.futureSection, { keep: true })
  assert.deepEqual(after.global.defaultWorkspaceId, wsBeta)

  const entries = await storagesEntries(home)
  assert.deepEqual(entries, ['workspace.json', FIXED_BACKUP])

  // A second start on the repaired registry is a no-op: no rewrite, no backup.
  const repairedBytes = await readFile(original.path)
  const again = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(again.status, 'clean')
  assert.equal(again.changed, false)
  assert.equal(again.backupFile, null)
  assert.deepEqual(again.repaired, [])
  assert.deepEqual(again.unresolved, [])
  assert.deepEqual(await readFile(original.path), repairedBytes)
  assert.deepEqual(await storagesEntries(home), ['workspace.json', FIXED_BACKUP])
})

test('removes duplicates inside the owning workspace and all residual entries elsewhere', async (t) => {
  const { home, alpha, beta } = await makeHome(t)
  await writeSessionLog(home, beta, SESSION_A)
  const other = 'session-untouched-0001'
  const original = await writeWorkspaceState(home, {
    'ws-alpha': { path: alpha, sessionIds: [SESSION_A, other, SESSION_A] },
    'ws-beta': { path: beta, sessionIds: ['session-before', SESSION_A, SESSION_A, 'session-after'] },
  })

  const report = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(report.status, 'repaired')
  assert.deepEqual(report.repaired, [{
    sessionId: SESSION_A,
    keptWorkspaceId: 'ws-beta',
    actualCwd: beta,
    removedFrom: [{ workspaceId: 'ws-alpha', removed: 2 }],
    removedDuplicatesFromKept: 1,
  }])
  const after = await readJson(original.path)
  assert.deepEqual(after.tables.workspaces['ws-alpha'].sessionIds, [other])
  assert.deepEqual(after.tables.workspaces['ws-beta'].sessionIds, ['session-before', SESSION_A, 'session-after'])
})

test('settles several conflicts independently according to their real session locations', async (t) => {
  const { home, alpha, beta } = await makeHome(t)
  await writeSessionLog(home, alpha, SESSION_A)
  await writeSessionLog(home, beta, SESSION_B)
  const original = await writeWorkspaceState(home, {
    'ws-alpha': { path: alpha, sessionIds: [SESSION_A, SESSION_B] },
    'ws-beta': { path: beta, sessionIds: [SESSION_B, SESSION_A] },
  })

  const report = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(report.status, 'repaired')
  assert.deepEqual(report.repaired.map(item => [item.sessionId, item.keptWorkspaceId]), [
    [SESSION_A, 'ws-alpha'],
    [SESSION_B, 'ws-beta'],
  ])
  const after = await readJson(original.path)
  assert.deepEqual(after.tables.workspaces['ws-alpha'].sessionIds, [SESSION_A])
  assert.deepEqual(after.tables.workspaces['ws-beta'].sessionIds, [SESSION_B])
})

test('leaves the file untouched when the duplicated session log is missing', async (t) => {
  const { home, alpha, beta } = await makeHome(t)
  const original = await writeWorkspaceState(home, {
    'ws-alpha': { path: alpha, sessionIds: [SESSION_A] },
    'ws-beta': { path: beta, sessionIds: [SESSION_A] },
  })
  const before = await readFile(original.path)

  const report = repairWorkspaceAccounting({ home })
  assert.equal(report.status, 'unresolved')
  assert.equal(report.changed, false)
  assert.equal(report.backupFile, null)
  assert.deepEqual(report.repaired, [])
  assert.deepEqual(report.unresolved, [{
    sessionId: SESSION_A,
    holders: ['ws-alpha', 'ws-beta'],
    reason: 'session-log-missing',
  }])
  assert.deepEqual(await readFile(original.path), before)
  assert.deepEqual(await storagesEntries(home), ['workspace.json'])
})

test('does not guess when the real workspace is not one of the accounting holders', async (t) => {
  const { home, root, alpha, beta } = await makeHome(t)
  const gamma = join(root, 'work', 'gamma')
  await mkdir(gamma, { recursive: true })
  await writeSessionLog(home, gamma, SESSION_A)
  const original = await writeWorkspaceState(home, {
    'ws-alpha': { path: alpha, sessionIds: [SESSION_A] },
    'ws-beta': { path: beta, sessionIds: [SESSION_A] },
    'ws-gamma': { path: gamma, sessionIds: [] },
  })
  const before = await readFile(original.path)

  const report = repairWorkspaceAccounting({ home })
  assert.equal(report.status, 'unresolved')
  assert.equal(report.changed, false)
  assert.deepEqual(report.unresolved, [{
    sessionId: SESSION_A,
    holders: ['ws-alpha', 'ws-beta'],
    reason: 'session-workspace-not-among-holders',
  }])
  assert.deepEqual(await readFile(original.path), before)
  assert.deepEqual(await storagesEntries(home), ['workspace.json'])
})

test('does not guess when the session cwd is not a registered workspace path', async (t) => {
  const { home, root, alpha, beta } = await makeHome(t)
  const unknown = join(root, 'work', 'not-registered-anywhere')
  await writeSessionLog(home, unknown, SESSION_A)
  const original = await writeWorkspaceState(home, {
    'ws-alpha': { path: alpha, sessionIds: [SESSION_A] },
    'ws-beta': { path: beta, sessionIds: [SESSION_A] },
  })
  const before = await readFile(original.path)

  const report = repairWorkspaceAccounting({ home })
  assert.equal(report.status, 'unresolved')
  assert.equal(report.changed, false)
  assert.equal(report.backupFile, null)
  assert.deepEqual(report.unresolved, [{
    sessionId: SESSION_A,
    holders: ['ws-alpha', 'ws-beta'],
    reason: 'session-cwd-not-a-registered-workspace',
  }])
  assert.deepEqual(await readFile(original.path), before)
  assert.deepEqual(await storagesEntries(home), ['workspace.json'])
})

test('refuses to attribute a session from an unreliable or ambiguous log', async (t) => {
  const duplicated = async (home, alpha, beta) => {
    const original = await writeWorkspaceState(home, {
      'ws-alpha': { path: alpha, sessionIds: [SESSION_A] },
      'ws-beta': { path: beta, sessionIds: [SESSION_A] },
    })
    return { original, before: await readFile(original.path) }
  }
  const expectUnresolved = async (home, original, before, reason) => {
    const report = repairWorkspaceAccounting({ home })
    assert.equal(report.status, 'unresolved')
    assert.equal(report.changed, false)
    assert.equal(report.backupFile, null)
    assert.deepEqual(report.unresolved, [{ sessionId: SESSION_A, holders: ['ws-alpha', 'ws-beta'], reason }])
    assert.deepEqual(await readFile(original.path), before)
    assert.deepEqual(await storagesEntries(home), ['workspace.json'])
  }

  await t.test('header id differs from the directory id', async (t) => {
    const { home, alpha, beta } = await makeHome(t)
    await writeSessionLog(home, beta, SESSION_A, { id: 'session-someone-else' })
    const { original, before } = await duplicated(home, alpha, beta)
    await expectUnresolved(home, original, before, 'session-location-unreliable')
  })

  await t.test('session log has no cwd', async (t) => {
    const { home, alpha, beta } = await makeHome(t)
    await writeSessionLog(home, beta, SESSION_A, { cwd: undefined })
    const { original, before } = await duplicated(home, alpha, beta)
    await expectUnresolved(home, original, before, 'session-location-unreliable')
  })

  await t.test('session log is corrupt', async (t) => {
    const { home, alpha, beta } = await makeHome(t)
    const dir = join(home, 'sessions', projectKey(beta), encodeSegment(SESSION_A))
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, sessionLogName(4, 'zstd')), Buffer.from('not a zstandard frame'))
    const { original, before } = await duplicated(home, alpha, beta)
    await expectUnresolved(home, original, before, 'session-location-unreliable')
  })

  await t.test('two readable copies point at different workspaces', async (t) => {
    const { home, alpha, beta } = await makeHome(t)
    await writeSessionLog(home, alpha, SESSION_A, { cwd: alpha })
    await writeSessionLog(home, beta, SESSION_A, { cwd: beta })
    const { original, before } = await duplicated(home, alpha, beta)
    await expectUnresolved(home, original, before, 'session-location-ambiguous')
  })

  await t.test('two registry records claim the same path', async (t) => {
    const { home, beta } = await makeHome(t)
    await writeSessionLog(home, beta, SESSION_A)
    const original = await writeWorkspaceState(home, {
      'ws-alpha': { path: beta, sessionIds: [SESSION_A] },
      'ws-beta': { path: beta, sessionIds: [SESSION_A] },
    })
    const before = await readFile(original.path)
    await expectUnresolved(home, original, before, 'session-cwd-matches-multiple-workspaces')
  })
})

test('repairs only the provable conflicts and leaves the rest for a human (partial)', async (t) => {
  const { home, alpha, beta } = await makeHome(t)
  const missing = 'session-missing-log-0001'
  await writeSessionLog(home, beta, SESSION_A)
  const original = await writeWorkspaceState(home, {
    'ws-alpha': { path: alpha, sessionIds: [SESSION_A, missing] },
    'ws-beta': { path: beta, sessionIds: [SESSION_A, missing] },
  })

  const report = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(report.status, 'partial')
  assert.equal(report.changed, true)
  assert.equal(report.backupFile, join(dirname(original.path), FIXED_BACKUP))
  assert.deepEqual(report.repaired.map(item => item.sessionId), [SESSION_A])
  assert.deepEqual(report.unresolved, [{ sessionId: missing, holders: ['ws-alpha', 'ws-beta'], reason: 'session-log-missing' }])
  const after = await readJson(original.path)
  assert.deepEqual(after.tables.workspaces['ws-alpha'].sessionIds, [missing])
  assert.deepEqual(after.tables.workspaces['ws-beta'].sessionIds, [SESSION_A, missing])

  // The remaining conflict is still undecidable, so nothing more is written.
  const partialBytes = await readFile(original.path)
  const again = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(again.status, 'unresolved')
  assert.equal(again.changed, false)
  assert.equal(again.backupFile, null)
  assert.deepEqual(again.unresolved, report.unresolved)
  assert.deepEqual(await readFile(original.path), partialBytes)
  assert.deepEqual(await storagesEntries(home), ['workspace.json', FIXED_BACKUP])
})

test('never overwrites an existing backup file', async (t) => {
  const { home, alpha, beta } = await makeHome(t)
  await writeSessionLog(home, beta, SESSION_A)
  const original = await writeWorkspaceState(home, {
    'ws-alpha': { path: alpha, sessionIds: [SESSION_A] },
    'ws-beta': { path: beta, sessionIds: [SESSION_A] },
  })
  const earlier = join(dirname(original.path), FIXED_BACKUP)
  await writeFile(earlier, 'older-backup', 'utf8')

  const report = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(report.status, 'repaired')
  assert.equal(basename(report.backupFile), 'workspace.json.repair-backup-20261224T105701559Z-1.bak')
  assert.equal(await readFile(earlier, 'utf8'), 'older-backup')
  assert.deepEqual(await readFile(report.backupFile), Buffer.from(original.text, 'utf8'))
})

test('does not rewrite healthy registries or create files for a missing home', async (t) => {
  const { home, alpha } = await makeHome(t)
  await writeSessionLog(home, alpha, SESSION_A)
  const path = join(home, 'storages', 'workspace.json')
  await mkdir(dirname(path), { recursive: true })
  // Deliberately non-canonical formatting: a healthy unit must stay byte-identical.
  const raw = JSON.stringify({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['ws-alpha'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { 'ws-alpha': { path: alpha, title: 'A', sessionIds: [SESSION_A], createdAt: 'x', updatedAt: 'y' } } },
  }, null, 4)
  await writeFile(path, raw, 'utf8')

  const report = repairWorkspaceAccounting({ home })
  assert.equal(report.status, 'clean')
  assert.equal(report.changed, false)
  assert.equal(report.backupFile, null)
  assert.deepEqual(report.repaired, [])
  assert.deepEqual(report.unresolved, [])
  assert.equal(await readFile(path, 'utf8'), raw)
  assert.deepEqual(await storagesEntries(home), ['workspace.json'])

  const absentHome = join(home, 'no-such-home')
  const absent = repairWorkspaceAccounting({ home: absentHome })
  assert.equal(absent.status, 'absent')
  assert.equal(absent.changed, false)
  assert.equal(absent.backupFile, null)
  assert.deepEqual(absent.repaired, [])
  assert.equal(existsSync(join(absentHome, 'storages')), false)
})

test('refuses unsupported or malformed registries without touching them', async (t) => {
  const workspaceRecord = (sessionIds) => ({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, workspaceIds: ['ws-bad'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: { 'ws-bad': { path: 'C:/not/used', title: 'bad', sessionIds, createdAt: 'x', updatedAt: 'y' } } },
  })
  const cases = [
    ['invalid json', '{ not json', 'invalid-json'],
    ['non-object document', '[]', 'foreign-unit'],
    ['foreign unit', JSON.stringify({ unit: { name: 'other', version: 2 }, global: {}, tables: {} }), 'foreign-unit'],
    ['future unit version', JSON.stringify({ unit: { name: 'workspace', version: 5 }, global: {}, tables: { workspaces: {} } }), 'unsupported-unit-version-5'],
    ['v3 without environments table', JSON.stringify({ unit: { name: 'workspace', version: 3 }, global: {}, tables: { workspaces: {} } }), 'environments-table-missing'],
    ['missing table', JSON.stringify({ unit: { name: 'workspace', version: 2 }, global: {}, tables: {} }), 'workspaces-table-missing'],
    ['non-array sessionIds', JSON.stringify(workspaceRecord('oops')), 'unexpected-workspace-record:ws-bad'],
    ['non-string session id', JSON.stringify(workspaceRecord([7])), 'unexpected-workspace-record:ws-bad'],
  ]
  for (const [name, raw, reason] of cases) {
    const root = await mkdtemp(join(tmpdir(), 'dsme-repair-unsupported-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const file = join(root, 'storages', 'workspace.json')
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, raw, 'utf8')

    const report = repairWorkspaceAccounting({ home: root })
    assert.equal(report.status, 'unsupported', name)
    assert.equal(report.reason, reason, name)
    assert.equal(report.changed, false, name)
    assert.equal(report.backupFile, null, name)
    assert.deepEqual(report.repaired, [], name)
    assert.deepEqual(report.unresolved, [], name)
    assert.equal(await readFile(file, 'utf8'), raw, name)
    assert.deepEqual(await storagesEntries(root), ['workspace.json'], name)
  }
})

test('reads an uncompressed log header and tolerates Windows path case differences', async (t) => {
  const { home, alpha, beta } = await makeHome(t)
  const headerCwd = process.platform === 'win32' ? beta.toUpperCase() : beta
  await writeSessionLog(home, headerCwd, SESSION_A, { cwd: headerCwd }, { compressed: false })
  const original = await writeWorkspaceState(home, {
    'ws-alpha': { path: alpha, sessionIds: [SESSION_A] },
    'ws-beta': { path: beta, sessionIds: [SESSION_A] },
  })

  const report = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(report.status, 'repaired')
  assert.equal(report.repaired[0].keptWorkspaceId, 'ws-beta')
  assert.equal(report.repaired[0].actualCwd, headerCwd)
  const after = await readJson(original.path)
  assert.deepEqual(after.tables.workspaces['ws-alpha'].sessionIds, [])
  assert.deepEqual(after.tables.workspaces['ws-beta'].sessionIds, [SESSION_A])
})

test('resolves DSH_HOME the same way the harness home-path helper does', () => {
  const fallback = resolve(join(homedir(), '.dsh'))
  assert.equal(repairHomeDir({}), fallback)
  assert.equal(repairHomeDir({ DSH_HOME: '' }), fallback)
  assert.equal(repairHomeDir({ DSH_HOME: '   ' }), fallback)
  assert.equal(repairHomeDir({ DSH_HOME: '~' }), resolve(homedir()))
  assert.equal(repairHomeDir({ DSH_HOME: '~/custom-dsh-home' }), resolve(join(homedir(), 'custom-dsh-home')))
  const absolute = join(tmpdir(), 'dsme-home-for-test')
  assert.equal(repairHomeDir({ DSH_HOME: absolute }), resolve(absolute))
})

test('runs the startup repair at most once per process and keeps its report', async (t) => {
  assert.equal(getStartupRepairReport(), undefined)
  const { home, alpha, beta } = await makeHome(t)
  await writeSessionLog(home, beta, SESSION_A)
  const original = await writeWorkspaceState(home, {
    'ws-alpha': { path: alpha, sessionIds: [SESSION_A] },
    'ws-beta': { path: beta, sessionIds: [SESSION_A] },
  })

  const first = runStartupWorkspaceRepair({ home, now: FIXED_NOW })
  assert.equal(first.status, 'repaired')
  assert.equal(first.changed, true)
  assert.equal(getStartupRepairReport(), first)
  const repairedBytes = await readFile(original.path)

  const second = runStartupWorkspaceRepair({ home: join(home, 'another-home') })
  assert.equal(second, first)
  assert.equal(getStartupRepairReport(), first)
  assert.deepEqual(await readFile(original.path), repairedBytes)
  assert.deepEqual(await storagesEntries(home), ['workspace.json', FIXED_BACKUP])
})

test('repairs duplicate accounting in a DSH 0.4 workspace unit v3 with multi-directory environments', async (t) => {
  const { root, home, alpha, beta } = await makeHome(t)
  const extra = join(root, 'work', 'extra')
  await mkdir(extra, { recursive: true })
  // The session now works in the second directory of the alpha workspace.
  await writeSessionLog(home, extra, SESSION_A)
  const wsAlpha = 'ws-alpha-v3'
  const wsBeta = 'ws-beta-v3'
  const envAlpha = 'env-alpha-v3'
  const envBeta = 'env-beta-v3'
  const doc = {
    unit: { name: 'workspace', version: 3 },
    global: { initialized: true, workspaceIds: [wsAlpha, wsBeta], archivedSessionIds: ['session-archived'], pinnedSessionIds: [SESSION_A] },
    tables: {
      workspaces: {
        [wsAlpha]: { title: '旧名称', defaultEnvironmentId: envAlpha, sessionIds: [SESSION_A, SESSION_A], createdAt: 'x', updatedAt: 'y' },
        [wsBeta]: { title: '新名称', defaultEnvironmentId: envBeta, sessionIds: [SESSION_A], createdAt: 'x', updatedAt: 'y' },
      },
      environments: {
        [envAlpha]: { resources: [{ kind: 'dir', path: alpha }, { kind: 'dir', path: extra }], createdAt: 'x', updatedAt: 'y' },
        [envBeta]: { resources: [{ kind: 'dir', path: beta }], createdAt: 'x', updatedAt: 'y' },
      },
    },
    extraSection: { keep: true },
  }
  const file = join(home, 'storages', 'workspace.json')
  await mkdir(dirname(file), { recursive: true })
  const raw = `${JSON.stringify(doc, null, 2)}\n`
  await writeFile(file, raw, 'utf8')

  const report = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(report.status, 'repaired')
  assert.equal(report.changed, true)
  assert.equal(report.repaired.length, 1)
  assert.equal(report.repaired[0].keptWorkspaceId, wsAlpha)
  assert.equal(report.repaired[0].removedDuplicatesFromKept, 1)
  assert.deepEqual(report.unresolved, [])
  assert.equal(await readFile(report.backupFile, 'utf8'), raw)
  const after = await readJson(file)
  assert.equal(after.unit.version, 3)
  assert.deepEqual(after.tables.workspaces[wsAlpha].sessionIds, [SESSION_A])
  assert.deepEqual(after.tables.workspaces[wsBeta].sessionIds, [])
  assert.equal(after.tables.workspaces[wsAlpha].title, '旧名称')
  assert.deepEqual(after.tables.environments, doc.tables.environments)
  assert.deepEqual(after.global.pinnedSessionIds, [SESSION_A])
  assert.deepEqual(after.global.archivedSessionIds, ['session-archived'])
  assert.deepEqual(after.extraSection, { keep: true })

  const again = repairWorkspaceAccounting({ home, now: FIXED_NOW })
  assert.equal(again.status, 'clean')
  assert.equal(again.changed, false)
})
