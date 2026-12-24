/**
 * dsh-session-manager-enhanced — Host entry.
 *
 * Keeps the package entry stable while the implementation lives in lib/.
 */
import { runStartupWorkspaceRepair } from './lib/startup-repair.js'

export { apply, inject, name, VERSION } from './lib/host.js'

// Runs while DSH imports this bundle, before the workspace registry reads its
// stored domain. Older versions could leave one session accounted by both the
// old and the new workspace, which makes DSH reject the whole registry at
// startup. The repair only removes duplicates whose owner is proven from the
// session log header, backs up the original file, and never throws into the
// plugin loader. See lib/startup-repair.js for the exact rules.
export const startupRepair = runStartupWorkspaceRepair()
