import assert from 'node:assert/strict'
import test from 'node:test'
import { stopLiveSession } from '../lib/session-stop.js'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeRuntime(options = {}) {
  const agentPresent = options.sessionOnly !== true && options.live !== false
  const sessionPresent = options.sessionOnly === true || options.live !== false
  const state = {
    status: options.status ?? 'running',
    registered: agentPresent,
    sessionRegistered: sessionPresent,
    activeWriter: options.activeWriter ?? (agentPresent || sessionPresent),
    releasedAfterDetach: options.releasedAfterDetach !== false,
    detachReleaseDelayMs: options.detachReleaseDelayMs ?? 0,
  }
  const calls = { cancel: [], parallel: [], scopeDispose: 0, publicDispose: 0, agentDetach: 0, sessionDetach: 0, probes: 0, probeReleases: 0 }
  const idle = deferred()
  const id = 'session-stop-target'
  const session = { id, header: { id, version: 4, cwd: 'C:\\work' } }
  const agent = {
    id,
    session,
    status: state.status,
    scope: { async dispose() { calls.scopeDispose += 1 } },
    cancel(cancelOptions) {
      calls.cancel.push(cancelOptions)
      if (options.cancelThrows) throw new Error('cancel refused')
      if (options.autoIdle !== false) {
        agent.status = 'idle'
        idle.resolve()
      }
    },
  }
  if (options.noWhenIdle !== true) {
    agent.whenIdle = () => (agent.status === 'running' ? idle.promise : Promise.resolve())
  }
  if (options.publicDispose === true) {
    agent.dispose = async () => {
      calls.publicDispose += 1
      agent.status = 'idle'
      state.registered = false
      state.sessionRegistered = false
      state.activeWriter = false
    }
  }
  const agentEntry = { id, agent }
  const agentStore = new Map(state.registered ? [[id, agentEntry]] : [])
  const sessionEntry = {
    id,
    session,
    detach() {
      if (options.sessionDetachThrows) throw new Error('session detach refused')
      if (sessionStore.get(id) !== sessionEntry) return
      calls.sessionDetach += 1
      sessionStore.delete(id)
      state.sessionRegistered = false
      state.registered = false
      if (!state.releasedAfterDetach) return
      const release = () => { state.activeWriter = false }
      if (state.detachReleaseDelayMs > 0) setTimeout(release, state.detachReleaseDelayMs)
      else release()
    },
  }
  const sessionStore = new Map(state.sessionRegistered ? [[id, sessionEntry]] : [])
  const agents = {
    store: agentStore,
    get(value) { return value === id && state.registered ? agent : undefined },
    detachEntered(entry) {
      if (agentStore.get(id) !== entry) return
      calls.agentDetach += 1
      agentStore.delete(id)
      state.registered = false
      // The real DSH agent registry emits agent/disposed here. The companion
      // session store detach is the edge that closes the persistence writer.
    },
  }
  const sessions = { store: sessionStore, get(value) { return value === id ? sessionStore.get(id)?.session : undefined } }
  const persistence = {
    async reserveDeletion(value) {
      calls.probes += 1
      if (state.activeWriter) {
        const error = new Error(`session "${value}" is already owned by an active write handle`)
        error.name = 'SessionAlreadyOwnedError'
        throw error
      }
      return { async release() { calls.probeReleases += 1 } }
    },
  }
  const services = { agents, sessions, sessionPersistence: persistence }
  const ctx = {
    get(key) { return services[key] },
    async parallel(name, payload) {
      calls.parallel.push({ name, payload })
      if (options.parallelThrows) throw new Error('stop listener failed')
      if (options.parallelCancels === true && agent.status === 'running') {
        agent.status = 'idle'
        idle.resolve()
      }
    },
  }
  return {
    id, state, calls, agent, session, agents, sessions, persistence, services, ctx,
    finishIdle() { agent.status = 'idle'; idle.resolve() },
    rejectIdle(error) { idle.reject(error) },
  }
}

test('refuseRunning rejects a running session before cancelling, detaching or probing its writer', async () => {
  const runtime = makeRuntime({ autoIdle: false })
  await assert.rejects(
    stopLiveSession(runtime.ctx, runtime.id, { refuseRunning: true }),
    error => error && error.code === 'session-running',
  )
  assert.deepEqual(runtime.calls.cancel, [], 'running work is never cancelled by an implicit deletion release')
  assert.deepEqual(runtime.calls.parallel, [])
  assert.equal(runtime.calls.scopeDispose, 0)
  assert.equal(runtime.calls.agentDetach, 0)
  assert.equal(runtime.calls.sessionDetach, 0)
  assert.equal(runtime.calls.probes, 0)
  assert.equal(runtime.state.registered, true)
  assert.equal(runtime.state.sessionRegistered, true)
  assert.equal(runtime.state.activeWriter, true)
})

test('stop asks providers and agent to stop, waits for idle, then releases the exact live holder and write ownership', async () => {
  const runtime = makeRuntime({ autoIdle: false })
  let settled = false
  const stopping = stopLiveSession(runtime.ctx, runtime.id, { idleTimeoutMs: 1000, releaseTimeoutMs: 200, pollMs: 2 })
  stopping.then(() => { settled = true }, () => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(runtime.calls.cancel, [{ kind: 'user' }], 'direct cancel discards queued input')
  assert.deepEqual(runtime.calls.parallel, [{ name: 'workspace/session-stop', payload: { sessionIds: [runtime.id] } }])
  assert.equal(settled, false, 'stop waits for the agent to settle')
  assert.equal(runtime.agent.status, 'running')
  assert.equal(runtime.calls.scopeDispose, 0, 'nothing is released while the driver still reports running')
  assert.equal(runtime.calls.agentDetach, 0)
  assert.equal(runtime.state.registered, true)
  assert.equal(runtime.state.activeWriter, true)

  runtime.finishIdle()
  const result = await stopping
  assert.equal(result.sessionId, runtime.id)
  assert.equal(result.stopped, true)
  assert.equal(result.wasRunning, true)
  assert.equal(result.cancelRequested, true)
  assert.equal(result.alreadyInactive, false)
  assert.equal(result.released, true)
  assert.equal(result.releaseMode, 'scope-dispose')
  assert.deepEqual(result.warnings, [])
  assert.equal(runtime.calls.scopeDispose, 1)
  assert.equal(runtime.calls.agentDetach, 1)
  assert.equal(runtime.calls.sessionDetach, 1)
  assert.equal(runtime.state.registered, false)
  assert.equal(runtime.state.activeWriter, false)
  assert.ok(runtime.calls.probes >= 1)
  assert.equal(runtime.calls.probeReleases, runtime.calls.probes, 'every ownership probe is released immediately')
})

test('stop prefers a public Agent.dispose() and does not use fallback detaches when it releases the holder', async () => {
  const runtime = makeRuntime({ publicDispose: true })
  const result = await stopLiveSession(runtime.ctx, runtime.id, { idleTimeoutMs: 100, releaseTimeoutMs: 100, pollMs: 2 })
  assert.equal(result.released, true)
  assert.equal(result.releaseMode, 'dispose')
  assert.equal(runtime.calls.publicDispose, 1)
  assert.equal(runtime.calls.scopeDispose, 0)
  assert.equal(runtime.calls.agentDetach, 0)
  assert.equal(runtime.calls.sessionDetach, 0)
})

test('a timeout waiting for idle fails closed without detaching the agent or touching its writer', async () => {
  const runtime = makeRuntime({ autoIdle: false })
  await assert.rejects(
    stopLiveSession(runtime.ctx, runtime.id, { idleTimeoutMs: 15, releaseTimeoutMs: 50, pollMs: 2 }),
    error => error.code === 'stop-timeout' && /nothing was forcibly detached/.test(error.message),
  )
  assert.deepEqual(runtime.calls.cancel, [{ kind: 'user' }])
  assert.equal(runtime.calls.scopeDispose, 0)
  assert.equal(runtime.calls.agentDetach, 0)
  assert.equal(runtime.calls.sessionDetach, 0)
  assert.equal(runtime.calls.probes, 0)
  assert.equal(runtime.state.registered, true)
  assert.equal(runtime.state.activeWriter, true)
})

test('an already idle but live agent skips cancellation and only releases its stale holder', async () => {
  const runtime = makeRuntime({ status: 'idle' })
  const result = await stopLiveSession(runtime.ctx, runtime.id, { releaseTimeoutMs: 100, pollMs: 2 })
  assert.equal(result.stopped, true)
  assert.equal(result.wasRunning, false)
  assert.equal(result.cancelRequested, false)
  assert.equal(result.released, true)
  assert.equal(runtime.calls.cancel.length, 0)
  assert.equal(runtime.calls.parallel.length, 0)
  assert.equal(runtime.state.registered, false)
})

test('a session with no live agent and no active writer is an idempotent no-op', async () => {
  const runtime = makeRuntime({ live: false, activeWriter: false })
  const result = await stopLiveSession(runtime.ctx, runtime.id, { releaseTimeoutMs: 100, pollMs: 2 })
  assert.deepEqual(result, {
    sessionId: runtime.id,
    stopped: false,
    wasRunning: false,
    alreadyInactive: true,
    cancelRequested: false,
    released: true,
    warnings: [],
  })
  assert.equal(runtime.calls.probes, 1)
  assert.equal(runtime.calls.probeReleases, 1)
  assert.equal(runtime.calls.scopeDispose, 0)
})

test('no live agent in this process plus a held write handle is reported as stop-busy', async () => {
  const runtime = makeRuntime({ live: false, activeWriter: true })
  await assert.rejects(stopLiveSession(runtime.ctx, runtime.id, { releaseTimeoutMs: 50, pollMs: 2 }), error => {
    assert.equal(error.code, 'stop-busy')
    assert.match(error.message, /still held/)
    return true
  })
})

test('a writer that does not drain in time reports released=false and a retry warning, without deleting anything', async () => {
  const runtime = makeRuntime({ releasedAfterDetach: false })
  const result = await stopLiveSession(runtime.ctx, runtime.id, { releaseTimeoutMs: 15, pollMs: 2 })
  assert.equal(result.stopped, true)
  assert.equal(result.released, false)
  assert.match(result.warnings.join(' '), /was not released/)
  assert.ok(runtime.calls.probes >= 2, 'ownership is polled until the deadline')
  assert.equal(runtime.calls.probeReleases, 0)
  assert.equal(runtime.state.activeWriter, true)
  assert.equal(runtime.state.registered, false)
})

test('ownership release may complete asynchronously after the live stores are detached', async () => {
  const runtime = makeRuntime({ detachReleaseDelayMs: 15 })
  const result = await stopLiveSession(runtime.ctx, runtime.id, { releaseTimeoutMs: 500, pollMs: 3 })
  assert.equal(result.released, true)
  assert.equal(runtime.state.activeWriter, false)
  assert.ok(runtime.calls.probes >= 2, 'the first probe saw the writer while final drain was still in progress')
  assert.equal(runtime.calls.probeReleases, 1, 'only the successful reservation is returned and released')
})

test('a legacy running agent without whenIdle can be stopped by the provider cancel and is polled to idle', async () => {
  const runtime = makeRuntime({ autoIdle: false, noWhenIdle: true, parallelCancels: true })
  const result = await stopLiveSession(runtime.ctx, runtime.id, { idleTimeoutMs: 100, releaseTimeoutMs: 100, pollMs: 2 })
  assert.equal(result.stopped, true)
  assert.equal(result.released, true)
  assert.equal(runtime.agent.status, 'idle')
  assert.equal(runtime.calls.parallel.length, 1)
})

test('cancel failure is kept as a warning when the stop provider still stops the session', async () => {
  const runtime = makeRuntime({ cancelThrows: true, autoIdle: false, parallelCancels: true })
  const result = await stopLiveSession(runtime.ctx, runtime.id, { idleTimeoutMs: 100, releaseTimeoutMs: 100, pollMs: 2 })
  assert.equal(result.stopped, true)
  assert.equal(result.released, true)
  assert.ok(result.warnings.some(warning => /cancel failed: cancel refused/.test(warning)))
})

test('an idle published Session without a live Agent releases its writer and unblocks deletion', async () => {
  const runtime = makeRuntime({ sessionOnly: true })
  const result = await stopLiveSession(runtime.ctx, runtime.id, { releaseTimeoutMs: 100, pollMs: 2 })
  assert.equal(result.sessionId, runtime.id)
  assert.equal(result.stopped, true)
  assert.equal(result.wasRunning, false)
  assert.equal(result.alreadyInactive, false)
  assert.equal(result.cancelRequested, false)
  assert.equal(result.released, true)
  assert.equal(result.releaseMode, 'session-detach')
  assert.deepEqual(result.warnings, [])
  assert.equal(runtime.calls.agentDetach, 0)
  assert.equal(runtime.calls.sessionDetach, 1)
  assert.equal(runtime.calls.scopeDispose, 0)
  assert.equal(runtime.state.activeWriter, false)
  assert.equal(runtime.calls.cancel.length, 0)
  assert.equal(runtime.calls.parallel.length, 0)
  assert.ok(runtime.calls.probes >= 1)
  assert.equal(runtime.calls.probeReleases, 1, 'only the successful writer reservation is released')
})

test('a published Session whose detach fails is reported as stop-failed and keeps its writer', async () => {
  const runtime = makeRuntime({ sessionOnly: true, sessionDetachThrows: true })
  await assert.rejects(stopLiveSession(runtime.ctx, runtime.id, { releaseTimeoutMs: 50, pollMs: 2 }), error => {
    assert.equal(error.code, 'stop-failed')
    assert.match(error.message, /Could not release the live Session holder/)
    return true
  })
  assert.equal(runtime.calls.sessionDetach, 0)
  assert.equal(runtime.calls.probes, 0)
  assert.equal(runtime.state.sessionRegistered, true)
  assert.equal(runtime.state.activeWriter, true)
})
