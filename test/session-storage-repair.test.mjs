import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { decodeLog, encodeLog, encodeSegment, projectKey, scanZstdFrames } from '../lib/log-format.js'
import { repairSessionStorage } from '../lib/session-storage-repair.js'

const LOG_NAME = 'session.v4.jsonl.zstd'

async function fixture(t, unitVersion = 3) {
  const root = await mkdtemp(join(tmpdir(), 'dsme-storage-repair-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sessionsDir = join(root, 'sessions')
  await mkdir(join(root, 'storages'), { recursive: true })
  await mkdir(sessionsDir, { recursive: true })
  return { root, sessionsDir, workspaceFile: join(root, 'storages', 'workspace.json'), unitVersion }
}

async function writeWorkspace(fx, directories) {
  const envId = 'env-test'
  const doc = fx.unitVersion === 3
    ? {
        unit: { name: 'workspace', version: 3 },
        global: { initialized: true, workspaceIds: ['ws-test'] },
        tables: {
          workspaces: { 'ws-test': { title: 'Test', defaultEnvironmentId: envId, sessionIds: [] } },
          environments: { [envId]: { resources: directories.map(path => ({ kind: 'dir', path })) } },
        },
      }
    : {
        unit: { name: 'workspace', version: 2 },
        global: { initialized: true },
        tables: { workspaces: { 'ws-test': { title: 'Test', path: directories[0], sessionIds: [] } } },
      }
  await writeFile(fx.workspaceFile, JSON.stringify(doc, null, 2))
}

async function putLog(fx, bucket, id, header, body = '{"type":"event","seq":0,"time":1}\n') {
  const dir = join(fx.sessionsDir, bucket, encodeSegment(id))
  await mkdir(dir, { recursive: true })
  const logPath = join(dir, LOG_NAME)
  const raw = encodeLog(JSON.stringify(header) + '\n' + body, true)
  await writeFile(logPath, raw)
  return { dir, logPath, raw, text: JSON.stringify(header) + '\n' + body }
}

function fixedNow() {
  return new Date('2026-12-28T12:34:56.789Z')
}

test('re-homes misplaced DSH 0.4 root and orphan-subagent logs, preserving history and backing up originals', async (t) => {
  const fx = await fixture(t)
  const actual = join(fx.root, 'current workspace')
  const stale = join(fx.root, 'deleted old workspace')
  await mkdir(actual, { recursive: true })
  await writeWorkspace(fx, [actual])
  const actualBucket = projectKey(actual)
  const staleBucket = projectKey(stale)
  assert.notEqual(actualBucket, staleBucket)

  const body = '{"type":"user/message","seq":0,"time":10,"data":{"text":"keep me"}}\n{"type":"assistant/message","seq":1,"time":11,"data":{"text":"历史不能丢"}}\n'
  const rootHeader = { type: 'session', version: 4, id: 'session-abc', cwd: stale, createdAt: 5, isSeeded: false, delegationDepth: 0, agentPreset: 'standard' }
  const childHeader = { type: 'session', version: 4, id: '43c7aa0f-1111-4222-8333-944455556666', cwd: stale, createdAt: 6, isSeeded: false, delegationDepth: 1, origin: 'subagent', parentSession: 'session-missing-parent', agentPreset: 'standard' }
  const rootLog = await putLog(fx, actualBucket, rootHeader.id, rootHeader, body)
  const childLog = await putLog(fx, actualBucket, childHeader.id, childHeader, body)

  const dry = repairSessionStorage({ home: fx.root, now: fixedNow, dryRun: true })
  assert.equal(dry.status, 'planned')
  assert.equal(dry.planned.length, 2)
  assert.equal(dry.changed, false)
  assert.deepEqual(await readFile(rootLog.logPath), rootLog.raw, 'dry run does not write')

  const report = repairSessionStorage({ home: fx.root, now: fixedNow })
  assert.equal(report.status, 'repaired')
  assert.equal(report.changed, true)
  assert.equal(report.repaired.length, 2)
  assert.deepEqual(report.unresolved, [])
  assert.deepEqual(report.failed, [])

  for (const [entry, expected] of [[rootLog, rootHeader], [childLog, childHeader]]) {
    const rewritten = await readFile(entry.logPath)
    const originalFrames = scanZstdFrames(entry.raw).frames
    const rewrittenFrames = scanZstdFrames(rewritten).frames
    assert.equal(rewrittenFrames.length, originalFrames.length, 'event frames keep their count')
    assert.deepEqual(
      rewritten.subarray(rewrittenFrames[0].end),
      entry.raw.subarray(originalFrames[0].end),
      'every frame after the header frame stays byte-for-byte identical',
    )
    const text = decodeLog(rewritten, true)
    const [headerLine, ...eventLines] = text.split('\n')
    const header = JSON.parse(headerLine)
    assert.equal(header.id, expected.id)
    assert.equal(header.cwd, actual)
    assert.equal(header.origin, expected.origin)
    assert.equal(header.parentSession, expected.parentSession)
    assert.equal(header.createdAt, expected.createdAt)
    assert.equal(eventLines.join('\n'), body, 'the complete conversation body is unchanged')
    const item = report.repaired.find(row => row.sessionId === expected.id)
    assert.equal(item.fromCwd, stale)
    assert.equal(item.toCwd, actual)
    assert.ok(entry.logPath.startsWith(join(fx.sessionsDir, actualBucket, encodeSegment(expected.id))))
    assert.ok(item.backupFile.startsWith(entry.logPath + '.repair-backup-'))
    assert.deepEqual(await readFile(item.backupFile), entry.raw, 'backup is the exact original compressed log')
  }

  const again = repairSessionStorage({ home: fx.root, now: fixedNow })
  assert.equal(again.status, 'clean')
  assert.equal(again.changed, false)
  assert.equal((await readdir(dirname(rootLog.logPath))).filter(name => name.includes('.repair-backup-')).length, 1, 'second run is idempotent')
})

test('does not touch healthy logs or logs whose bucket already matches a deleted cwd', async (t) => {
  const fx = await fixture(t)
  const registered = join(fx.root, 'registered')
  const gone = join(fx.root, 'also-gone')
  await mkdir(registered, { recursive: true })
  await writeWorkspace(fx, [registered])
  const healthy = { type: 'session', version: 4, id: 'session-healthy', cwd: registered, createdAt: 1 }
  const identityValidButGone = { type: 'session', version: 4, id: 'session-gone', cwd: gone, createdAt: 2 }
  const a = await putLog(fx, projectKey(registered), healthy.id, healthy)
  const b = await putLog(fx, projectKey(gone), identityValidButGone.id, identityValidButGone)
  const report = repairSessionStorage({ home: fx.root, now: fixedNow })
  assert.equal(report.status, 'clean')
  assert.equal(report.repaired.length, 0)
  assert.deepEqual(await readFile(a.logPath), a.raw)
  assert.deepEqual(await readFile(b.logPath), b.raw)
  assert.equal((await readdir(dirname(a.logPath))).length, 1)
  assert.equal((await readdir(dirname(b.logPath))).length, 1)
})

test('leaves ambiguous or unsafe misplacements untouched and reports why', async (t) => {
  const fx = await fixture(t)
  const registered = join(fx.root, 'registered')
  await mkdir(registered, { recursive: true })
  await writeWorkspace(fx, [registered])

  const unknownBucket = projectKey(join(fx.root, 'not-registered-but-exists'))
  await mkdir(join(fx.root, 'not-registered-but-exists'), { recursive: true })
  const noCandidate = { type: 'session', version: 4, id: 's-no-candidate', cwd: join(fx.root, 'deleted-a'), createdAt: 1 }
  const noCandidateLog = await putLog(fx, unknownBucket, noCandidate.id, noCandidate)

  const stillExists = join(fx.root, 'old-but-alive')
  await mkdir(stillExists, { recursive: true })
  const originalAlive = { type: 'session', version: 4, id: 's-old-alive', cwd: stillExists, createdAt: 2 }
  const originalAliveLog = await putLog(fx, projectKey(registered), originalAlive.id, originalAlive)

  const wrongDirectory = { type: 'session', version: 4, id: 's-header-id', cwd: join(fx.root, 'deleted-b'), createdAt: 3 }
  const wrongDir = join(fx.sessionsDir, projectKey(registered), 'other-directory-name')
  await mkdir(wrongDir, { recursive: true })
  const wrongLogPath = join(wrongDir, LOG_NAME)
  const wrongRaw = encodeLog(JSON.stringify(wrongDirectory) + '\n{"type":"event"}\n', true)
  await writeFile(wrongLogPath, wrongRaw)

  const report = repairSessionStorage({ home: fx.root, now: fixedNow })
  assert.equal(report.status, 'unresolved')
  assert.equal(report.changed, false)
  assert.equal(report.repaired.length, 0)
  const reasons = new Map(report.unresolved.map(item => [item.sessionId, item.reason]))
  assert.equal(reasons.get(noCandidate.id), 'no-existing-registered-directory-for-bucket')
  assert.equal(reasons.get(originalAlive.id), 'recorded-cwd-still-exists')
  assert.equal(reasons.get(wrongDirectory.id), 'session-directory-does-not-match-header-id')
  assert.deepEqual(await readFile(noCandidateLog.logPath), noCandidateLog.raw)
  assert.deepEqual(await readFile(originalAliveLog.logPath), originalAliveLog.raw)
  assert.deepEqual(await readFile(wrongLogPath), wrongRaw)
})

test('never rewrites legacy DSH 0.3 workspace data', async (t) => {
  const fx = await fixture(t, 2)
  const registered = join(fx.root, 'legacy-workspace')
  await mkdir(registered, { recursive: true })
  await writeWorkspace(fx, [registered])
  const header = { type: 'session', version: 3, id: 'legacy-session', cwd: join(fx.root, 'old-legacy-dir'), createdAt: 1 }
  const legacy = await putLog(fx, projectKey(registered), header.id, header)
  const report = repairSessionStorage({ home: fx.root, now: fixedNow })
  assert.equal(report.status, 'unsupported')
  assert.equal(report.reason, 'workspace-unit-v2')
  assert.equal(report.changed, false)
  assert.deepEqual(await readFile(legacy.logPath), legacy.raw)
})

test('plugin entry performs the storage repair automatically and exports its report', async (t) => {
  const fx = await fixture(t)
  const actual = join(fx.root, 'current')
  await mkdir(actual, { recursive: true })
  await writeWorkspace(fx, [actual])
  const stale = join(fx.root, 'old-deleted')
  const header = { type: 'session', version: 4, id: 'session-entry-test', cwd: stale, createdAt: 1 }
  const log = await putLog(fx, projectKey(actual), header.id, header)
  const entry = new URL('../index.js', import.meta.url).href
  const probe = `const m = await import(${JSON.stringify(entry)}); console.log(JSON.stringify({ version: m.VERSION, storageRepair: m.storageRepair }))`
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    env: { ...process.env, DSH_HOME: fx.root, DSH_SESSION_MANAGER_NO_AUTO_SYNC: '1' },
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
  const lastLine = child.stdout.trim().split(/\r?\n/).at(-1)
  const result = JSON.parse(lastLine)
  const expectedVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
  assert.equal(result.version, expectedVersion, 'plugin entry reports the package version under test')
  assert.equal(result.storageRepair.status, 'repaired')
  assert.equal(result.storageRepair.repaired.length, 1)
  assert.equal(result.storageRepair.repaired[0].sessionId, header.id)
  const rewritten = await readFile(log.logPath)
  assert.equal(decodeLog(rewritten, true).split('\n')[0].includes('"cwd":"' + actual.replace(/\\/g, '\\\\') + '"'), true)
  assert.equal((await readdir(dirname(log.logPath))).filter(name => name.includes('.repair-backup-')).length, 1)
})
