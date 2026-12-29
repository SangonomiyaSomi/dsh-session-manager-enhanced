# dsh-session-manager-enhanced

[简体中文](README.md) | English

An enhanced session-management plugin for DeepSeek Harness (DSH): brings sessions from every workspace into one place for moving, archiving, deleting, exporting, importing and merging, rescues unsent composer drafts, and syncs sessions to your own Git repository or OneDrive. Its display name inside DSH is “Session manager enhanced”.

> Version history, architecture and development workflow now live in [Development.en.md](Development.en.md). This file covers features, building and installation only.

## Screenshots

**Session overview and bulk management**

![Session overview and bulk management](assets/screenshots/en/sessions.png)

**Merge sessions**

![Merge sessions](assets/screenshots/en/merge-dialog.png)

**Draft rescue**

![Draft rescue](assets/screenshots/en/draft-rescue.png)

**OneDrive sync**

![OneDrive sync](assets/screenshots/en/onedrive-sync.png)

## Features

### Centralized session management

- A pinned sidebar entry opens the manager, which lists regular sessions, archived sessions and subagent contexts from every workspace.
- Search and filter by title, subagent label, owning parent, ID, path or workspace; archived sessions and subagent sessions can be revealed when needed.
- Subagent contexts are collapsed by default. Turn on **Show subagent sessions** to see their labels, parent and root attribution without crowding the regular session list.
- Select rows for bulk actions. **Select all** covers the currently shown idle subagent sessions; merge, move and archive act on regular sessions only. Permanently deleting a parent removes its whole subagent and side-context tree, while orphaned subagent sessions whose parent is already missing can be deleted individually.
- Session rows and sidebar workspace rows expose context-menu shortcuts. Untitled regular sessions remain visible as “Untitled session · last 8 ID characters”.

### Move sessions

- Pick a destination workspace and directory. DSH 0.4 identifies workspaces by ID: a workspace with several directories lets you choose the exact directory, and multiple workspaces that share one main directory are no longer confused.
- Moving within the same workspace to another directory is allowed; only a session already belonging to the target workspace at the same location is treated as a duplicate move.
- Moving a regular root session cascades through its full tree of subagent and side contexts: their buckets and header `cwd` are updated, parent attribution is kept, and only the root is accounted in workspace membership.
- Stranded contexts left by older versions can be repaired by moving an already-located root session again to its current workspace and directory. Search, indexes and storage caches follow DSH's session layout.

### Archive, delete and release holds

- Archive, unarchive and permanently delete; move and delete check running state and write-handle ownership first.
- A running regular session on DSH 0.4 can be stopped after explicit confirmation: the current turn is cancelled, idle is awaited, live holders are released and write handles are closed. Queued unprocessed input may be dropped and external side effects cannot be undone.
- A session that is **not running but still held by this process** is marked **Held**. After explicit confirmation its live holder and write handle can be released so it can be deleted normally. Handles held by another window or process are refused with a prompt to close the owner first.
- Delete never automatically stops or releases working agents. Every stop or release entry requires both a confirmation dialog and an explicit acknowledgement checkbox.

### Merge sessions

- Merge one or more source sessions into a new session in chronological effective-time order. The target session's title becomes the result title; originals can be kept or removed.
- Each participant first drops its trailing unfinished failed turns before its effective range is calculated. Effective ranges must not overlap, and newer sessions belong later in the order.
- The result keeps the chosen Agent preset actually used by the participants and still available locally, borrowing the first compatible source's initial system prompt as its environment head when needed.
- Persistent metadata needed by change requests, tool calls and bindings, subagent catalogs, timeline plugin records, goals, todos, approvals, tool results and conversation text is preserved. Source logs are never rewritten.
- The Agent Teams **Shared tasks** board follows the new session ID: the last session in merge order that still owns a task board becomes the new board, while tasks of other teams or sessions remain intact as historical data.

### Export and import

- Export logs, attachments, eligible drafts and manifests as `.zip` (default on Windows) or `.tar.gz` (default on Linux/macOS), optionally including selected subagent contexts. Archives use the common new package format (`formatVersion: 2`).
- On import, archives are converted for the target DSH version. Both the DSH 0.3.x single-directory model and the DSH 0.4.x ID/environment-directory model are supported. Subagents keep their identity and parent linkage and normalize into proper contexts.
- Imported regular roots are registered in the destination workspace membership; subagent contexts never enter membership, and existing copies are replaced or cleaned according to the import rules.

### Draft rescue

- Read unsent composer drafts from browser local storage, review them together and copy them back. Drafts of untitled, hidden and subagent sessions are included too.
- Deleting a session warns when a draft exists and allows exporting it; archives can optionally bundle drafts; import or sync restore recovers missing drafts without overwriting non-empty existing ones.

### Sync to Git or OneDrive

- Manual and scheduled automatic backup with incremental restore. Sessions and archive state can be synchronized to your own Git repository or a dedicated folder inside OneDrive, then restored on another computer.
- Session titles travel with the logs; pinned order, manual order and sort mode can be synchronized too, with local-change detection, conflict protection, retries and verified restoration.
- Backup indexes and workspace models record `workspaceId`, title and directories; cross-device restore resolves the recorded identity. Even when several workspaces share one main directory, destination workspace IDs differ, or the workspace is missing on this computer, sessions land in the right workspace instead of being merged into another owner.
- When the missing workspace shares a main directory on DSH 0.4, a new workspace is created in an isolated temporary directory and its environment resource is pointed at the shared directory; the temporary directory is then removed. Existing workspaces are never renamed or merged. Directory restore keeps only the workspace's own main directory and never copies in another workspace's directories.
- Backups store only each workspace's own environment and directories. Polluted manifests written by older versions are sanitized during restore from per-session archives, and the next successful backup repairs them without repacking unchanged logs.
- Backups retain untitled subagent contexts, parent linkage and content, while membership contains regular roots only. The deletion policy can remove remote archives or keep remote files.
- Git sync needs `git` installed locally. OneDrive sync uses a dedicated subfolder of the detected OneDrive root, with folder browsing or a typed path. Configure repository, path and connection state on the **Sync** tab and test the connection first.

### Startup self-check and repair

- On load, duplicate session membership in the workspace registry is checked. Duplicates are removed only when the session log's location proves its owner uniquely; the original is first backed up as `workspace.json.repair-backup-*.bak`. Unsafe conflicts only produce warnings and are left unchanged.
- On DSH 0.4, logs whose header `cwd` disagrees with their storage bucket after manual moves of `.dsh/sessions` are detected. Repair happens only when the old directory no longer exists and the actual bucket maps uniquely to a registered existing directory. Per-file `.repair-backup-*.bak` backups are kept and events or bodies stay unchanged. DSH 0.3 data is not rewritten.

### Internationalization

- The panel follows **Settings → General → Language** in DSH. Switching between Chinese and English refreshes it immediately without reloading DSH. Simplified Chinese and English runtime copy are both fully maintained.
- Plugin metadata exposes titles and descriptions for all eight built-in DSH locales: 简体中文, English, 日本語, Español, Français, Deutsch, Русский and Português.
- Runtime interface copy currently supports Simplified Chinese and English. For other DSH interface languages, localized plugin metadata uses that language while panel copy falls back consistently to English.

## Requirements

- DeepSeek Harness **0.3.x / 0.4.x**; both workspace generations are supported. Verified in isolated DSH `0.3.0-rc.5` and `0.4.0-rc.1` environments.
- Only DSH's default JSONL session backend (including zstd-compressed logs) is supported. With optional non-JSONL backends such as SQLite, file-backed management routes refuse to operate rather than risk corruption.
- Git sync requires a working local `git`. OneDrive sync requires OneDrive installed and a dedicated subfolder under its root.
- The plugin has no third-party runtime dependencies and needs no compiler or bundler. Tests and CLI helpers run on Node.js; this release passed on system Node.js 26 and DSH's bundled Node.js 24.

## Build and checks

The package ships source directly: `index.js` is the Host entry, `lib/client.js` is loaded by DSH's client module loader, and the rest of `lib/` contains host-side ESM modules plus the sync CLI. **There is no frontend compile, bundling or generation step.**

```powershell
git clone https://github.com/SangonomiyaSomi/dsh-session-manager-enhanced.git
cd dsh-session-manager-enhanced

# syntax checks
npm run check

# full automated suite (discovers test/*.test.mjs)
npm test

# create an installable npm tarball
npm pack
```

`npm pack` writes `dsh-session-manager-enhanced-<version>.tgz` in the repository directory. Install that file into a DSH profile to test a local package build:

```powershell
dsh plugin --profile <profile> add .\dsh-session-manager-enhanced-<version>.tgz
```

Read the verification workflow in [Development.en.md](Development.en.md) before releasing. Individual release notes are under `docs/`, for example [docs/release-notes-v0.4.7.md](docs/release-notes-v0.4.7.md).

## Install

**From DSH (recommended)**

Open **Plugins** → **Add plugin** → type `dsh-session-manager-enhanced` → **Install**. A pinned sidebar entry appears after installation.

**From npm into a profile**

```sh
dsh plugin --profile <profile> add dsh-session-manager-enhanced@0.4.8
```

**From a GitHub Release asset**

```sh
dsh plugin --profile <profile> add https://github.com/SangonomiyaSomi/dsh-session-manager-enhanced/releases/download/v0.4.8/dsh-session-manager-enhanced-0.4.8.tgz
```

> If a registry mirror has not yet caught up with a new release, use the explicit version or the GitHub asset URL. Update an existing installation with `dsh plugin --profile <profile> add dsh-session-manager-enhanced@<version>` and restart DSH. Back up `.dsh/sessions`, `.dsh/storages` and your sync repository first.

## Development and license

- Architecture, i18n maintenance, release workflow, compatibility boundaries and full version history: [Development.en.md](Development.en.md)
- Archived release details: [docs/release-notes-v0.4.5.md](docs/release-notes-v0.4.5.md), [docs/release-notes-v0.4.6.md](docs/release-notes-v0.4.6.md), [docs/release-notes-v0.4.7.md](docs/release-notes-v0.4.7.md)
- Previous single-file README (as of v0.4.7) is archived at [docs/legacy-readme-v0.4.7.md](docs/legacy-readme-v0.4.7.md)
- License: [MIT](LICENSE)
