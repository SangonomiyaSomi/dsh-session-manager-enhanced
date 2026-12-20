/**
 * Portable view preferences for session sync: sort mode, pinned order and
 * manually arranged per-account session orders.
 *
 * DSH keeps the sidebar's manual order in a browser-local store keyed
 * `dsh.workspace.view.v5`. Its workspace accounts are keyed by local Workspace
 * UUIDs, which differ between machines. This module turns that local view into
 * a portable snapshot keyed by stable workspace path hashes, and provides a
 * deterministic hash that ignores timestamps and display-only metadata.
 */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

export const VIEW_STORE_KEY = 'dsh.workspace.view.v5'
export const UNGROUPED_ACCOUNT_KEY = ''
export const FLAT_ORDER_ACCOUNT_KEY = '__flat_session_order__'
export const PREFERENCES_SCHEMA = 1
export const PREFERENCES_KIND = 'dsh-session-sync-preferences'

const MAX_ORDER_ITEMS = 50000
const MAX_ID_LENGTH = 512
const WORKSPACE_KEY_RE = /^[0-9a-f]{16}$/

function comparablePath(value) {
  return resolve(value).replace(/[\\/]+$/, '').toLowerCase()
}

/** Stable short key for a workspace path. Mirrors the key used by the repository layout. */
export function workspaceKey(path) {
  if (!path) return 'no-workspace'
  return createHash('sha256').update(comparablePath(path)).digest('hex').slice(0, 16)
}

export function normalizeOrderBy(value) {
  return value === 'manual' ? 'manual' : 'updated'
}

function sessionIdList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (id.length === 0 || id.length > MAX_ID_LENGTH || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MAX_ORDER_ITEMS) break
  }
  return out
}

/**
 * Normalize a stored or received preference snapshot. Unknown fields are
 * dropped; malformed entries are skipped instead of failing a whole restore.
 * @returns normalized snapshot, or null when the input is not an object.
 */
export function normalizePreferences(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const accountsRaw = input.accounts && typeof input.accounts === 'object' && !Array.isArray(input.accounts) ? input.accounts : {}
  const rawWorkspaces = accountsRaw.workspaces && typeof accountsRaw.workspaces === 'object' && !Array.isArray(accountsRaw.workspaces) ? accountsRaw.workspaces : {}
  const workspaces = {}
  for (const [rawKey, rawValue] of Object.entries(rawWorkspaces)) {
    if (!rawValue || typeof rawValue !== 'object') continue
    const path = typeof rawValue.path === 'string' ? rawValue.path : ''
    const key = WORKSPACE_KEY_RE.test(rawKey) ? rawKey : (path.length > 0 ? workspaceKey(path) : null)
    if (!key) continue
    const sessionIds = sessionIdList(rawValue.sessionIds !== undefined ? rawValue.sessionIds : rawValue.order)
    const title = typeof rawValue.title === 'string' ? rawValue.title : ''
    if (workspaces[key]) {
      const merged = sessionIdList([...workspaces[key].sessionIds, ...sessionIds])
      workspaces[key] = { path: path || workspaces[key].path, title: title || workspaces[key].title, sessionIds: merged }
    } else {
      workspaces[key] = { path, title, sessionIds }
    }
  }
  return {
    schema: PREFERENCES_SCHEMA,
    kind: PREFERENCES_KIND,
    orderBy: normalizeOrderBy(input.orderBy),
    pinnedSessionIds: sessionIdList(input.pinnedSessionIds),
    accounts: {
      workspaces,
      ungrouped: sessionIdList(accountsRaw.ungrouped),
      flat: sessionIdList(accountsRaw.flat),
    },
    updatedAt: typeof input.updatedAt === 'string' && input.updatedAt.length > 0 ? input.updatedAt : null,
  }
}

/** True for a snapshot file written by this plugin with a supported schema. */
export function isPreferencesSnapshot(input) {
  return Boolean(input && typeof input === 'object' && !Array.isArray(input) &&
    input.schema === PREFERENCES_SCHEMA && input.kind === PREFERENCES_KIND)
}

/**
 * Build a portable snapshot from raw DSH browser view state.
 * @param view - parsed `dsh.workspace.view.v5` value.
 * @param options - `{ workspaces, pinnedSessionIds, updatedAt }`; workspaces are
 *   the local registry's `{ id, path, title }` rows and pinned ids come from the
 *   host registry (newest pinned first).
 * @returns normalized snapshot, or null when the view is not an object.
 */
export function preferencesFromView(view, options = {}) {
  if (!view || typeof view !== 'object' || Array.isArray(view)) return null
  const workspaces = Array.isArray(options.workspaces) ? options.workspaces : []
  const byId = new Map()
  for (const workspace of workspaces) {
    if (!workspace || typeof workspace.id !== 'string' || typeof workspace.path !== 'string' || workspace.path.length === 0) continue
    byId.set(workspace.id, { key: workspaceKey(workspace.path), path: workspace.path, title: typeof workspace.title === 'string' ? workspace.title : '' })
  }
  const rawOrders = view.sessionOrderByAccount && typeof view.sessionOrderByAccount === 'object' && !Array.isArray(view.sessionOrderByAccount)
    ? view.sessionOrderByAccount
    : {}
  const workspaceAccounts = {}
  let ungrouped = []
  let flat = []
  for (const [accountKey, order] of Object.entries(rawOrders)) {
    if (accountKey === FLAT_ORDER_ACCOUNT_KEY) {
      flat = sessionIdList(order)
      continue
    }
    if (accountKey === UNGROUPED_ACCOUNT_KEY) {
      ungrouped = sessionIdList(order)
      continue
    }
    const workspace = byId.get(accountKey)
    if (!workspace) continue
    workspaceAccounts[workspace.key] = { path: workspace.path, title: workspace.title, sessionIds: sessionIdList(order) }
  }
  return normalizePreferences({
    schema: PREFERENCES_SCHEMA,
    kind: PREFERENCES_KIND,
    orderBy: view.orderBy,
    pinnedSessionIds: options.pinnedSessionIds,
    accounts: { workspaces: workspaceAccounts, ungrouped, flat },
    updatedAt: options.updatedAt || new Date().toISOString(),
  })
}

/** Replace the pinned order using the host registry's authoritative list. */
export function withPinnedSessionIds(snapshot, pinnedSessionIds, updatedAt) {
  const normalized = normalizePreferences(snapshot)
  if (!normalized) return null
  return normalizePreferences({ ...normalized, pinnedSessionIds, updatedAt: updatedAt || normalized.updatedAt })
}

/**
 * Drop session ids that are not eligible for backup (untitled/invalid sessions)
 * from pins and manual orders. Workspace accounts left without any valid order
 * entry are dropped as well; updatedAt is preserved so an unchanged snapshot
 * keeps its timestamp and is not rewritten.
 */
export function withoutPreferenceSessions(snapshot, excludedIds) {
  const normalized = normalizePreferences(snapshot)
  if (!normalized) return null
  const excluded = excludedIds instanceof Set ? excludedIds : new Set(Array.isArray(excludedIds) ? excludedIds : [])
  if (excluded.size === 0) return normalized
  const keep = value => value.filter(id => !excluded.has(id))
  const workspaces = {}
  for (const [key, account] of Object.entries(normalized.accounts.workspaces)) {
    const sessionIds = keep(account.sessionIds)
    if (sessionIds.length === 0) continue
    workspaces[key] = { ...account, sessionIds }
  }
  return normalizePreferences({
    ...normalized,
    pinnedSessionIds: keep(normalized.pinnedSessionIds),
    accounts: {
      workspaces,
      ungrouped: keep(normalized.accounts.ungrouped),
      flat: keep(normalized.accounts.flat),
    },
  })
}

/**
 * Stable content hash of the synced fields. Timestamps, workspace display
 * titles and absolute workspace paths are excluded so cosmetic metadata never
 * makes a device look dirty.
 */
export function hashPreferences(snapshot) {
  const normalized = normalizePreferences(snapshot)
  if (!normalized) return null
  const workspaces = Object.keys(normalized.accounts.workspaces).sort().map(key => ({
    key,
    sessionIds: normalized.accounts.workspaces[key].sessionIds,
  }))
  const canonical = {
    schema: PREFERENCES_SCHEMA,
    orderBy: normalized.orderBy,
    pinnedSessionIds: normalized.pinnedSessionIds,
    accounts: {
      workspaces,
      ungrouped: normalized.accounts.ungrouped,
      flat: normalized.accounts.flat,
    },
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}
