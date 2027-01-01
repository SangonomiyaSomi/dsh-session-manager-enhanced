/**
 * Manually stop a stuck/live session and release its in-process write owner.
 *
 * DSH cancels a running turn asynchronously: `workspace/session-stop` only
 * requests cancellation and does not wait for settlement. The Agent's
 * persistence handle is closed during its full teardown, while the desktop
 * controller keeps the live Agent/published Session until that teardown runs.
 * Deleting immediately can therefore fail with SessionAlreadyOwnedError
 * ("already owned by an active write handle").
 *
 * This helper is deliberately an explicit, confirmed operation:
 *   1. Ask all workspace/session-stop providers to stop the target and cancel
 *      its running turn directly (clearing queued input).
 *   2. Wait until the same Agent reports idle. If it does not settle within
 *      the deadline, fail without detaching anything.
 *   3. Release that exact idle Agent. A public dispose() is preferred; on
 *      DSH 0.4.0-rc.1 it is not retained by the desktop controller, so its
 *      scoped resources are disposed and the exact live entries are detached
 *      from the agents and sessions stores. The session/disposed listener
 *      then drains and closes the persistence writer.
 *   4. If no live Agent exists but an already published Session entry still
 *      holds the writer (for example after an idle Agent was detached), detach
 *      that exact entry and wait for its writer to drain and close.
 *   5. Probe reserveDeletion() until the writer ownership is released. The
 *      probe is released immediately and never deletes or modifies a log.
 *
 * The caller must present the second confirmation warning before invoking
 * this operation. This module never deletes session history or files.
 */

export const STOP_IDLE_TIMEOUT_MS = 15_000
export const STOP_RELEASE_TIMEOUT_MS = 8_000
export const STOP_POLL_INTERVAL_MS = 50

function stopError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function messageOf(error) {
  return error && error.message ? error.message : String(error)
}

function service(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function isActiveWriterError(error) {
  const text = [error?.name, error?.code, error?.message].filter(Boolean).join(' ')
  return /AlreadyOwned|already owned|active write handle|ReleaseTimeout|held/i.test(text)
}

async function probeWriteOwnership(persistence, id) {
  if (!persistence || typeof persistence.reserveDeletion !== 'function') return null
  let reservation
  try {
    reservation = await persistence.reserveDeletion(id)
    return true
  } catch (error) {
    if (isActiveWriterError(error)) return false
    if (/delete.*unsupported|unsupported.*delete/i.test(messageOf(error))) return null
    throw stopError('stop-failed', `Cannot verify write ownership of session ${id}: ${messageOf(error)}`)
  } finally {
    if (reservation && typeof reservation.release === 'function') {
      try { await reservation.release() } catch { /* a short-lived probe must not mask the outcome */ }
    }
  }
}

async function waitForAgentIdle(agent, agents, id, timeoutMs, pollMs) {
  if (typeof agent.whenIdle === 'function') {
    let timer
    try {
      await Promise.race([
        Promise.resolve(agent.whenIdle()),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(stopError('stop-timeout', `Timed out after ${timeoutMs} ms waiting for session ${id} to stop; nothing was forcibly detached`)), timeoutMs)
        }),
      ])
    } catch (error) {
      if (error && error.code === 'stop-timeout') throw error
      throw stopError('stop-failed', `Session ${id} did not stop cleanly: ${messageOf(error)}`)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  } else {
    const deadline = Date.now() + timeoutMs
    while (agent.status === 'running' && agents.get(id) === agent) {
      if (Date.now() >= deadline) {
        throw stopError('stop-timeout', `Timed out after ${timeoutMs} ms waiting for session ${id} to stop; nothing was forcibly detached`)
      }
      await delay(Math.min(pollMs, Math.max(1, deadline - Date.now())))
    }
  }
  if (agent.status === 'running') {
    throw stopError('stop-timeout', `Session ${id} still reports running after its driver settled; nothing was forcibly detached`)
  }
}

async function releaseIdleAgent(ctx, id, agent, warnings) {
  const agents = service(ctx, 'agents')
  const sessions = service(ctx, 'sessions')
  let mode = 'already-released'

  if (typeof agent.dispose === 'function') {
    try {
      await agent.dispose()
      mode = 'dispose'
    } catch (error) {
      warnings.push(`dispose failed: ${messageOf(error)}`)
    }
  }

  const stillRegistered = agents?.get?.(id) === agent
  if (mode !== 'dispose' || stillRegistered) {
    if (mode === 'dispose' || mode === 'already-released') {
      // The cordis scope owns agent-scoped listeners/resources. Disposing it is
      // safe after whenIdle(); a later factory teardown uses the same memoized
      // scope dispose and closes an already-closing writer idempotently.
      try {
        if (agent.scope && typeof agent.scope.dispose === 'function') {
          await agent.scope.dispose()
          mode = mode === 'dispose' ? mode : 'scope-dispose'
        }
      } catch (error) {
        warnings.push(`scope dispose failed: ${messageOf(error)}`)
      }
    }
    // DSH 0.4.0-rc.1's desktop controller consumes only `.agent` from the
    // AgentHandle and does not retain its dispose(). Detach the exact entry
    // from the agent store using the registry's own disposal announcement.
    try {
      const entry = agents?.store && typeof agents.store.get === 'function' ? agents.store.get(id) : undefined
      if (entry !== undefined && entry.agent === agent && typeof agents.detachEntered === 'function') {
        agents.detachEntered(entry)
        if (mode === 'already-released') mode = 'detached'
      }
    } catch (error) {
      warnings.push(`agent detach failed: ${messageOf(error)}`)
    }
    // Detaching the published Session emits session/disposed; the persistence
    // backend drains and closes the writer from that event.
    try {
      const entry = sessions?.store && typeof sessions.store.get === 'function' ? sessions.store.get(id) : undefined
      if (entry !== undefined && entry.session === agent.session && typeof entry.detach === 'function') {
        entry.detach()
        if (mode === 'already-released') mode = 'detached'
      }
    } catch (error) {
      warnings.push(`session detach failed: ${messageOf(error)}`)
    }
  }
  return mode
}

async function waitForWriteRelease(persistence, id, timeoutMs, pollMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = await probeWriteOwnership(persistence, id)
    if (state !== false) return state
    const remaining = deadline - Date.now()
    if (remaining <= 0) return false
    await delay(Math.min(Math.max(1, pollMs), remaining))
  }
}

function liveSessionEntry(ctx, id) {
  const sessions = service(ctx, 'sessions')
  const store = sessions && sessions.store
  if (!store || typeof store.get !== 'function') return undefined
  const entry = store.get(id)
  if (entry === undefined || entry === null) return undefined
  if (entry.id !== id || !entry.session || entry.session.id !== id || typeof entry.detach !== 'function') return undefined
  return entry
}

/**
 * Stop one session at the caller's explicit request.
 *
 * @param {object} ctx - plugin context exposing optional agents/sessions/sessionPersistence services and Cordis parallel().
 * @param {string} id - Session id.
 * @param {object} [options] - timeout/poll overrides (used by deterministic tests).
 * @returns {Promise<{sessionId:string, stopped:boolean, wasRunning:boolean, alreadyInactive:boolean, cancelRequested:boolean, released:boolean|null, releaseMode?:string, warnings:string[]}>}
 */
export async function stopLiveSession(ctx, id, options = {}) {
  if (typeof id !== 'string' || id.length === 0) throw stopError('session-id-required', 'sessionId is required')
  const idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) ? Math.max(0, options.idleTimeoutMs) : STOP_IDLE_TIMEOUT_MS
  const releaseTimeoutMs = Number.isFinite(options.releaseTimeoutMs) ? Math.max(0, options.releaseTimeoutMs) : STOP_RELEASE_TIMEOUT_MS
  const pollMs = Number.isFinite(options.pollMs) ? Math.max(1, options.pollMs) : STOP_POLL_INTERVAL_MS
  const agents = service(ctx, 'agents')
  const persistence = service(ctx, 'sessionPersistence')
  const warnings = []
  const agent = agents && typeof agents.get === 'function' ? agents.get(id) : undefined

  if (options.refuseRunning === true && agent && agent.status === 'running') {
    throw stopError('session-running', `Session ${id} is running; refusing to cancel or detach it without an explicit stop request`)
  }

  if (agent === undefined) {
    // No Agent is attached in this process, but a published Session can still
    // be alive on its own (for example while the previous Agent tears down).
    // It may keep the persistence writer open and block deletion even though
    // the row does not report running. Detach only this exact, verified entry.
    const sessionEntry = liveSessionEntry(ctx, id)
    if (sessionEntry !== undefined) {
      try {
        sessionEntry.detach()
      } catch (error) {
        throw stopError('stop-failed', `Could not release the live Session holder for session ${id}: ${messageOf(error)}`)
      }
      const released = await waitForWriteRelease(persistence, id, releaseTimeoutMs, pollMs)
      if (released === false) {
        warnings.push(`write ownership for session ${id} was not released within ${releaseTimeoutMs} ms; wait a moment and retry deletion`)
      }
      return {
        sessionId: id,
        stopped: true,
        wasRunning: false,
        alreadyInactive: false,
        cancelRequested: false,
        released,
        releaseMode: 'session-detach',
        warnings,
      }
    }
    const ownership = await probeWriteOwnership(persistence, id)
    if (ownership === false) {
      throw stopError('stop-busy', `Session ${id} has no live Agent or published Session in this DSH process, but its write handle is still held (possibly by another DSH window or process) and cannot be released here`)
    }
    return {
      sessionId: id,
      stopped: false,
      wasRunning: false,
      alreadyInactive: true,
      cancelRequested: false,
      released: ownership,
      warnings,
    }
  }

  const wasRunning = agent.status === 'running'
  let cancelRequested = false
  if (wasRunning) {
    let accepted = false
    if (typeof agent.cancel === 'function') {
      try {
        // Same cause as DSH's own workspace/session-stop listener. Default
        // keepInbox=false also discards queued input that would wake it again.
        agent.cancel({ kind: 'user' })
        accepted = true
      } catch (error) {
        warnings.push(`cancel failed: ${messageOf(error)}`)
      }
    }
    if (ctx && typeof ctx.parallel === 'function') {
      try {
        await ctx.parallel('workspace/session-stop', { sessionIds: [id] })
        accepted = true
      } catch (error) {
        warnings.push(`workspace/session-stop failed: ${messageOf(error)}`)
      }
    }
    if (!accepted) {
      throw stopError('stop-unsupported', `This DSH runtime does not expose a usable stop/cancel operation for session ${id}`)
    }
    cancelRequested = true
    await waitForAgentIdle(agent, agents, id, idleTimeoutMs, pollMs)
  } else if (agent.status === 'running') {
    throw stopError('stop-timeout', `Session ${id} still reports running; nothing was forcibly detached`)
  }

  let releaseMode = 'already-released'
  if (agents.get(id) === agent) {
    releaseMode = await releaseIdleAgent(ctx, id, agent, warnings)
  }
  const released = await waitForWriteRelease(persistence, id, releaseTimeoutMs, pollMs)
  if (released === false) {
    warnings.push(`write ownership for session ${id} was not released within ${releaseTimeoutMs} ms; wait a moment and retry deletion`)
  }
  return {
    sessionId: id,
    stopped: true,
    wasRunning,
    alreadyInactive: false,
    cancelRequested,
    released,
    releaseMode,
    warnings,
  }
}

export const __sessionStopInternals = { probeWriteOwnership, releaseIdleAgent, waitForAgentIdle, liveSessionEntry }
