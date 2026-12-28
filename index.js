/**
 * dsh-session-manager-enhanced — Host entry.
 *
 * Keeps the package entry stable while the implementation lives in lib/.
 */
import { runStartupWorkspaceRepair } from './lib/startup-repair.js'
import { runStartupSessionStorageRepair } from './lib/session-storage-repair.js'

export { apply, inject, name, VERSION } from './lib/host.js'

// Runs while DSH imports this bundle, before the workspace registry reads its
// stored domain. Older versions could leave one session accounted by both the
// old and the new workspace, which makes DSH reject the whole registry at
// startup. The repair only removes duplicates whose owner is proven from the
// session log header, backs up the original file, and never throws into the
// plugin loader. See lib/startup-repair.js for the exact rules.
export const startupRepair = runStartupWorkspaceRepair()

// DSH 0.4 also binds a stored log to header.id + header.cwd through its bucket
// path. Repair logs moved between buckets by hand only when the bucket names a
// unique existing registered directory and the old cwd is gone; the original
// bytes stay beside each rewritten log. DSH 0.3 units are never modified.
export const storageRepair = runStartupSessionStorageRepair()
