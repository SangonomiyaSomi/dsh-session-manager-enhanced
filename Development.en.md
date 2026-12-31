# Development & version history

[简体中文](Development.md) | English

This project is a source-only plugin for DeepSeek Harness (DSH). Features, build commands and installation are in [README.en.md](README.en.md). This document records architecture, local development and verification, i18n maintenance, compatibility boundaries and version history.

### Architecture and repository layout

- `index.js`: DSH Host entry exporting `apply/inject/name/VERSION`; runs startup repairs while the bundle is imported.
- `lib/host.js`: Cordis Host plugin and `/api/session-manager-enhanced/*` routes. Reads session indexes, workspace registries and environment directories; serves move, archive, delete, merge, export/import, draft metadata and sync bridges.
- `lib/client.js`: React web client registered through `window.__ModuleLoader__.load` with no build step. Contains the sidebar entry, manager page, dialogs, context menus and sync tab.
- `lib/merge.js`, `lib/archive.js`, `lib/log-format.js`, `lib/compat.js`: merge/archive/log conversions and DSH 0.3/0.4 storage compatibility.
- `lib/sync.js`, `lib/sync-cli.js`, `lib/preferences.js`: Git/OneDrive backup and restore, index, workspace manifests, view preferences and CLI.
- `lib/session-stop.js`: stopping running sessions, releasing idle holds and probing write ownership.
- `lib/startup-repair.js`, `lib/session-storage-repair.js`: duplicate workspace-accounting repair and conservative DSH 0.4 misbucketed-log repair with backups.
- `locale/*.json`: localized plugin-manager titles and descriptions; `assets/` holds icons and screenshots.
- `test/*.test.mjs`: Node built-in test runner suites with no external framework.
- `docs/`: historical release notes and compatibility references. `docs/legacy-readme-v0.4.7.md` archives the pre-restructure README read-only.
- `README.md` / `README.en.md`: Chinese / English feature, build and installation docs.
- `Development.md` / `Development.en.md`: Chinese / English architecture, development, release and version history.

### Local development and testing

No dependency install or build step is required; source is the artifact.

```powershell
npm run check   # node --check over runtime JavaScript
npm test        # node --test discovery of test/*.test.mjs
npm pack        # candidate tgz controlled by package.json files
```

- Verification baseline: system Node.js 26 and isolated runtime Node.js 24.
- `test/client.test.mjs` runs the real client bundle against lightweight React/DOM stubs, covering view models, move requests, stop/release confirmations and live locale switching.
- `test/client-sync.test.mjs` drives the real sync page. `test/sync.test.mjs` and `test/onedrive.test.mjs` cover backup/restore, workspace identity across versions and sync policies.
- `test/host-routes.test.mjs`, `test/host-merge.test.mjs`, `test/merge-preserve.test.mjs`, `test/session-stop.test.mjs`, `test/startup-repair.test.mjs`, `test/session-storage-repair.test.mjs` and `test/i18n.test.mjs` cover host routes, log operations and resource integrity.

### Internationalization (i18n) maintenance

- Runtime UI copy lives in `lib/client.js` through `normalizeUiLocale`, `syncLocale` and `L(zh, en)` and is fully maintained for **Simplified Chinese** and **English**.
- The panel reads DSH's active locale via `locale.getLocale().active` and subscribes with `locale.subscribe`. Switching languages updates a store `localeRevision` and re-renders immediately without reloading. Older DSH versions without subscribe still work.
- `zh*` selects Chinese; `en*` and every other DSH UI language fall back consistently to English. Only when no active DSH locale exists (standalone tests or older hosts) does it consult `navigator.language`. This prevents DSH settings such as `ja` or `de` from being overridden by a Chinese browser.
- The plugin error boundary uses the same `L` helper, removing a hard-coded Chinese fallback.
- Plugin metadata is supplied for all eight built-in DSH locale identifiers: `zh`, `en`, `ja`, `es`, `fr`, `de`, `ru`, `pt`. `test/i18n.test.mjs` validates every `meta.title/description`, forbids zero-width spaces and BOMs, requires distinct titles and checks locale export/package inclusion.
- Adding metadata: create `locale/<id>.json` with `meta.title/description` and add it to the test list. Adding a **runtime** language requires extending `normalizeUiLocale` and the `L(zh,en)` branches/dictionary; full runtime support beyond zh/en is not claimed yet.

### Release and verification workflow

1. Change files inside the plugin workspace, bump the candidate version in `package.json`, and keep `repository.url`, `dsh.bundle.patch`, `exports` and `files` complete.
2. Update `docs/release-notes-vX.Y.Z.md` (Simplified Chinese, first section `## 更新内容`, final section `## 安装`) and version history here; `alpha`-branch releases keep the prerelease suffix in their version names.
3. Run `npm run check` and `npm test`; rerun the full suite in the target version slot and older compatibility baselines. On the `alpha` branch, verify `D:\DeepSeek Harness\VENV\0.4.1` (DSH `0.4.1-alpha.1`, bundled Node 24), `D:\DeepSeek Harness\VENV\0.4.0` (DSH `0.4.0-rc.2`) and `D:\DeepSeek Harness\VENV\0.3.0` (DSH `0.3.0-rc.5`).
4. Run `npm pack` outside the repository; inspect file list, hash, version and notes. Install through the isolated CLI into both version slots and verify `plugin list`, installed file hashes, profile dependency and `--dump-config`.
5. Produce one candidate archive under workspace `dist/` (tgz, Chinese verification notes, SHA256SUMS) and hand it to the user for real-machine verification. **Do not commit, push or publish before explicit user confirmation.**
6. Once verified and authorized, finalize notes. Stable releases use GitHub Release (main, tag, asset) → npm (`latest`) → market PR. Under the current agreement, `alpha` test builds are published **only on the `alpha` branch as GitHub Prereleases with the tgz asset**: no npm publish (not even an `alpha` dist-tag) and no marketplace update, unless the user explicitly authorizes those for a specific version.

The local user skill `dsh-plugin-release` and `AGENTS.md` define the detailed rules. The current alpha-branch release notes are in `docs/release-notes-v0.4.9-alpha.1.md`; earlier notes remain in Git history and GitHub Releases.

### Compatibility and known boundaries

- DSH 0.3.x/0.4.x JSONL backends (including zstd) are supported. Optional SQLite or other backends are rejected explicitly for writes.
- **DSH 0.4.1-alpha.1 preset changes**: the new version removes the built-in `cordis` declaration, marks `standard` as `legacy` (shown as Traditional Mode), hides `minimal`, and defaults to `ptc` (Agent Mode). Existing standard, minimal, chat, PTC and Creator sessions continue through DSH's own migration with their permission preset, sandbox mode and approval policy preserved. Merge options come from the registry's declarations. When the registry declares `standard` but no `cordis`, the plugin canonicalizes historical `cordis` to `standard` for options, compatibility checks and the merged header while keeping historical selection events for the new version's alias resolution. If the profile declares its own `cordis`, it stays distinct. The plugin never calls the removed `agentPresets.recompose`; merge management only reads roster metadata.
- **Mode boundaries confirmed in real use**: old standard becomes Traditional Mode; Chat is unchanged but must be enabled in settings before it can be chosen as a default; old PTC becomes Agent Mode and is the new default; old Minimal sessions can still be opened and merged but new Minimal sessions cannot be created; old Creator sessions are merged and treated as Traditional Mode and cannot be created in the new version. DSH itself owns these migrations and restrictions; the plugin does not fake creation entries for removed modes. This release does **not** convert `minimal`/`cordis` session data across versions. Only if a future DSH removes those presets from its code so old logs can no longer open should export/import and backup/restore add legacy-preset conversion, preserving original logs and a rollback path rather than silently rewriting them.
- **Runtime registration and opening of merged sessions**: the DSH 0.4.1 Web client maintains its session catalog from `sessionController`'s `api-session/added`/`api-session/removed` events rather than accepting an arbitrary on-disk ID on open. Writing the merged log and updating workspace accounting makes the plugin list show the row, but opening it throws `sessions.retain: unknown session`. After writing the file and `attachSession`, the host now calls the public `sessionController.resolveAgent(newId)` so DSH itself resumes and publishes the Session/Agent and emits the same catalog event as ordinary create/fork. The response reports `runtimeSession`; if announcement fails the file is retained and `warnings` says so. Older hosts without that controller keep the old behaviour. The resumed session is live and may appear as Held; it can be explicitly released when idle and is never deleted or released automatically. Held rows keep an explicit Open button beside Held/Release and do not require release first. Double-clicking ordinary row content or its checkbox also opens the session; real buttons, links, selects and labels retain their own click behavior.
- Data movement follows workspace ID plus member directory. Sessions misassigned by older versions, extra directories, or stranded subagent contexts are not automatically moved/deleted at startup; move them by workspace ID or restore again from a verified backup. Directory restore in v0.4.7 restores only the missing workspace's own main directory and does not rebuild extra non-main directories automatically.
- Merge and manual import dialogs still select their destination workspace by path; sync backup/restore uses workspace identity. Use the Move dialog to choose a workspace ID when owners share a directory.
- Stopping running sessions and releasing idle holds are destructive actions that require user confirmation. Handles held by another process are never released automatically.
- Full runtime UI languages are zh/en; metadata covers other DSH locales and the panel falls back to English for them.

### Version history

- **v0.4.9-alpha.1 (alpha-branch test release)**: adapts to the DSH `0.4.1-alpha.1` Agent preset model and runtime registration of merged sessions. Historical Creator (`cordis`) sessions resolve to `standard` for merging on profiles without a custom `cordis` declaration, retaining their historical environment and initial system prompt; a custom declared `cordis` stays independent. Real local-Qwen GUI checks confirmed that old standard, PTC, minimal, chat and Creator sessions all migrate and continue with `workspace-write`/`ask` permissions preserved; the five old sessions were actually merged, opened in the GUI and continued for a sixth turn. Held rows expose an explicit Open button and double-clicking the row including its checkbox opens it. System Node.js 26 and isolated Node.js 24 both ran 144 tests with every test passing. This test build was initially mislabeled `v0.4.8-alpha.1`; because `0.4.8-alpha.1` sorts before stable `0.4.8`, the mistaken GitHub prerelease and tag were withdrawn and the version was corrected to `v0.4.9-alpha.1`.
- **v0.4.8 (released 2026-12-29)**: runtime i18n follows live DSH locale changes and deterministic fallback for unsupported locales; localized error boundary; adds Japanese, Spanish, French, German, Russian and Portuguese metadata; bilingual documentation: README limited to features/build/install and Development holding history and workflow (each language now lives in its own file); `npm test` auto-discovery.
- **v0.4.7 (released 2026-12-29)**: sync backups record `workspaceId`, title and independent workspace manifests; restore resolves archived identity so shared main directories are not misattributed; on DSH 0.4, a missing workspace is created in a private temporary directory and then assigned the shared main directory instead of reusing/renaming an existing workspace; polluted legacy environment tables are sanitized and only the workspace's own directories are restored; the next backup repairs polluted/stale manifests without repacking unchanged logs. Verified on machine B with only the default workspace and no sessions.
- **v0.4.6 (released 2026-12-29)**: non-running live sessions show Held and can release their write handles after confirmation; merges reassign the last owned Agent Teams task board to the new session ID so Shared tasks stay visible; DSH 0.4 multi-directory/shared-directory moves select workspace ID plus member directory and allow moving to another directory in the same workspace; moving a root cascades through all subagent and side contexts, and moving an already-placed root again finishes stranded contexts. DSH 0.3 remains supported.
- **v0.4.5**: manual stop for running regular sessions (second confirmation, cancel, await idle, release); conservative startup detection and repair of DSH 0.4 misbucketed logs with per-file backups and unchanged event bodies. See `docs/release-notes-v0.4.5.md`.
- **v0.4.4**: subagent sessions included in current-view Select all and selection model; deleting a regular parent always clears its full subagent/side tree, verifies and compensates registry leftovers; orphaned subagents can be deleted; merge/move/archive act on regular sessions only.
- **v0.4.3**: merges preserve change-request tools/bindings, subagent catalogs, timeline plugin records, goals/todos/approvals and other persistent panel metadata and tool results, not only chat text.
- **v0.4.2**: untitled subagent contexts are no longer excluded from sync backups; identity, parent attribution and content are kept. Subagents are collapsed by default with a reveal switch. DSH 0.4.0-alpha.2 adaptation.
- **v0.4.1**: official DSH 0.3.x and 0.4.x support. Export/sync write the common new archive format; import/restore/merge convert for the destination DSH. Bidirectional migration between 0.3 and 0.4 includes workspace v3 environments and `environment/change` remapping.
- **v0.4.0**: first support for DSH 0.4 sync backup/restore plus subagent identity, workspace models and compatibility layers; later superseded prerelease limits by v0.4.1.
- **v0.3.x**: from v0.3.3 startup automatically repairs duplicate workspace accounting. Earlier releases progressively added OneDrive/Git sync, merge, draft rescue, title/pin/order sync, archiving, view preferences and subagent context handling.
- **v0.2.x**: introduced pinned sidebar entry, bulk management, context menus, sync and preference protection.

## License

[MIT](LICENSE)
