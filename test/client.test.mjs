import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');

const registrations = [];
const menus = [];
const styleElements = [];
let definition = null;

const documentStub = {
  getElementById() { return null; },
  createElement(tag) {
    return {
      tag, id: '', textContent: '', style: {},
      setAttribute(name, value) { this[name] = value; },
    };
  },
  head: { appendChild(element) { styleElements.push(element); } },
  body: { appendChild() {}, removeChild() {} },
  addEventListener() {},
  removeEventListener() {},
};

let reloadCalls = 0;
let reloadError = null;
const windowStub = {
  __ModuleLoader__: { load(value) { definition = value; } },
  __DSH_BOOT__: { release: { version: '0.4.1-alpha.2' } },
  localStorage: {
    length: 0,
    key() { return null; },
    getItem() { return null; },
    setItem() {},
    removeItem() {},
  },
  addEventListener() {},
  removeEventListener() {},
  setTimeout() { return 1; },
  clearTimeout() {},
  location: { reload() { reloadCalls += 1; if (reloadError) throw reloadError; } },
};

const sandbox = {
  window: windowStub,
  document: documentStub,
  navigator: { language: 'zh-CN', userAgent: 'Windows NT 10.0' },
  URL: { createObjectURL() { return 'blob:test'; }, revokeObjectURL() {} },
};
sandbox.globalThis = sandbox;
const fetchCalls = [];
const queuedLists = [];
let stopResponse = { status: 200, payload: { ok: true, results: [] } };
let deleteResponse = { status: 200, payload: { ok: true, results: [] } };
let moveResponse = { status: 200, payload: { ok: true, results: [] } };
let mergeResponse = { status: 200, payload: { ok: true, session: { id: 'session-merged', title: 'Merged', preset: 'standard', eventCount: 3 }, deleted: [], warnings: [] } };
let previewResponse = { status: 200, payload: { ok: true, session: {}, preview: { readOnly: true, items: [], stats: {} } } };
let undoResponse = { status: 200, payload: { ok: true, plan: { keptEvents: 7, target: { turn: 0 } }, session: {} } };
let revealResponse = { status: 200, payload: { ok: true, revealed: true, directory: 'C:\\logs\\session-a' } };
let revealBackupResponse = { status: 200, payload: { ok: true, revealed: true, directory: 'D:\\Backup\\workspaces\\ws\\sessions', file: 'session-main-new.zip' } };
sandbox.fetch = async function (url, init) {
  const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : null;
  fetchCalls.push({ url: String(url), body });
  let payload;
  let status = 200;
  if (String(url).endsWith('/stop')) {
    status = stopResponse.status;
    payload = stopResponse.payload;
  } else if (String(url).endsWith('/delete')) {
    status = deleteResponse.status;
    payload = deleteResponse.payload;
  } else if (String(url).endsWith('/move')) {
    status = moveResponse.status;
    payload = moveResponse.payload;
  } else if (String(url).endsWith('/merge')) {
    status = mergeResponse.status;
    payload = mergeResponse.payload;
  } else if (String(url).endsWith('/preview')) {
    status = previewResponse.status;
    payload = previewResponse.payload;
  } else if (String(url).endsWith('/undo')) {
    status = undoResponse.status;
    payload = undoResponse.payload;
  } else if (String(url).endsWith('/sync/reveal')) {
    status = revealBackupResponse.status;
    payload = revealBackupResponse.payload;
  } else if (String(url).endsWith('/reveal')) {
    status = revealResponse.status;
    payload = revealResponse.payload;
  } else if (String(url).endsWith('/list')) {
    payload = queuedLists.length > 0
      ? await queuedLists.shift()
      : { ok: true, version: 'test', sessions: [], workspaces: [], archivedSessionIds: [], cache: null };
  } else {
    throw new Error('unexpected fetch: ' + url);
  }
  return { ok: status >= 200 && status < 300, status, async text() { return JSON.stringify(payload); } };
};
// Expose the pure session-view helpers to this smoke test without changing the
// bundle's public shape. The injected statement only reads factory bindings.
const testableSource = source.replace(
  '    function visibleSessions(state) {',
  '    window.__dsmeTestHooks = { visibleSessions: visibleSessions, sessionMatchesFilters: sessionMatchesFilters, initialState: initialState, store: store, sessionSelectionModel: sessionSelectionModel, selectAllIds: selectAllIds, dependentContextIds: dependentContextIds, canStopSession: canStopSession, canUndoSession: canUndoSession, dshUsesNativeDeleteMenu: dshUsesNativeDeleteMenu, refresh: refresh, stopSessions: stopSessions, deleteSessions: deleteSessions, runUndo: runUndo, revealSessionFile: revealSessionFile, revealBackupArchive: revealBackupArchive, StopDialog: StopDialog, PreviewDialog: PreviewDialog, UndoDialog: UndoDialog, SyncTab: SyncTab, formatTimestamp: formatTimestamp, workspaceDirectoryPaths: workspaceDirectoryPaths, preferredMergeWorkspace: preferredMergeWorkspace, mergeDestinationPayload: mergeDestinationPayload, MergeDialog: MergeDialog, mergeSessions: mergeSessions, MoveDialog: MoveDialog, moveSessions: moveSessions, normalizeUiLocale: normalizeUiLocale, syncLocale: syncLocale, currentUiLocale: function () { return appLocale; }, L: L };\n    function visibleSessions(state) {',
);
assert.notEqual(testableSource, source, 'pure session-view hooks located');
vm.runInNewContext(testableSource, sandbox, { filename: 'lib/client.js' });

assert.ok(definition, 'bundle registered through __ModuleLoader__');
assert.equal(definition.id, 'dsh-session-manager-enhanced');

const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: 'Fragment',
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: null }),
};
const requireStub = (name) => {
  if (name === 'react') return React;
  if (name === 'react-dom') return { createPortal: (node) => node };
  throw new Error('unexpected require: ' + name);
};

const plugin = definition.factory(requireStub);
assert.ok(Array.isArray(plugin.inject));
for (const service of ['slots', 'contextMenus', 'locale']) assert.ok(plugin.inject.includes(service), 'injects ' + service);

let activeLocale = 'zh';
const localeListeners = new Set();
const localeService = {
  getLocale() { return { active: activeLocale }; },
  subscribe(listener) {
    localeListeners.add(listener);
    return () => localeListeners.delete(listener);
  },
};
const notifyLocale = (next) => {
  activeLocale = next;
  for (const listener of [...localeListeners]) listener();
};

const ctx = {
  logger: { warn() {}, debug() {} },
  effect(fn, label) {
    const dispose = fn();
    return typeof dispose === 'function' ? dispose : () => {};
  },
  get(name) { return name === 'locale' ? localeService : undefined; },
  slots: {
    inject(name, factory) {
      const dispose = factory();
      return typeof dispose === 'function' ? dispose : () => {};
    },
    register(spec, component) {
      registrations.push({ spec, component });
      return () => {};
    },
  },
  contextMenus: {
    register(contribution) {
      menus.push(contribution);
      return () => {};
    },
  },
};

plugin.apply(ctx);

const slotNames = registrations.map((entry) => entry.spec.name);
assert.ok(slotNames.includes('sidebar.panellist'), 'sidebar entry registered');
assert.ok(slotNames.includes('main'), 'management page registered');
assert.ok(slotNames.includes('shell.overlay'), 'overlay registered');
assert.ok(styleElements.length === 1, 'stylesheet injected');
assert.ok(styleElements[0].textContent.includes('.dsme-page'), 'stylesheet carries page rules');
const menuIconSlots = registrations.filter((entry) => entry.spec.name === 'contextMenu.icon');
assert.deepEqual(
  menuIconSlots.map((entry) => entry.spec.key).sort(),
  ['dsme.backup', 'dsme.delete', 'dsme.import', 'dsme.merge', 'dsme.move', 'dsme.preview', 'dsme.release', 'dsme.stop', 'dsme.undo'],
  'every context-menu icon key is contributed through the official keyed icon slot',
);
for (const entry of menuIconSlots) {
  const node = entry.component({ icon: { key: entry.spec.key } });
  assert.equal(node.type, 'svg', entry.spec.key + ' renders an outline SVG');
  assert.equal(node.props['data-dsme-icon'], entry.spec.key);
  assert.equal(node.props.stroke, 'currentColor', entry.spec.key + ' inherits normal/danger menu colour');
  assert.ok(node.children.length > 0 && node.children.every((child) => child.type === 'path' && typeof child.props.d === 'string'), entry.spec.key + ' has vector paths');
}

// The panel follows the active DSH locale, updates live without remounting,
// and uses English as the deterministic fallback for unsupported UI locales.
const i18nHooks = windowStub.__dsmeTestHooks;
assert.equal(i18nHooks.currentUiLocale(), 'zh');
assert.equal(localeListeners.size, 1, 'panel subscribes to DSH locale changes');
const beforeLocaleRevision = Number(i18nHooks.store.state.localeRevision) || 0;
notifyLocale('en-US');
assert.equal(i18nHooks.currentUiLocale(), 'en');
assert.equal(i18nHooks.L('中文', 'English'), 'English');
assert.equal(i18nHooks.store.state.localeRevision, beforeLocaleRevision + 1, 'locale change triggers a fresh render state');
notifyLocale('ja-JP');
assert.equal(i18nHooks.currentUiLocale(), 'en', 'unsupported DSH locale falls back to English, not browser Chinese');
notifyLocale('pt-BR');
assert.equal(i18nHooks.currentUiLocale(), 'en');
notifyLocale('zh-Hans-CN');
assert.equal(i18nHooks.currentUiLocale(), 'zh');
assert.equal(i18nHooks.normalizeUiLocale('ZH_tw'), 'zh');
assert.equal(i18nHooks.normalizeUiLocale('en_GB'), 'en');
assert.equal(i18nHooks.normalizeUiLocale(''), '');

assert.equal(menus.length, 2);
const sessionMenu = menus.find((menu) => menu.target === 'session');
const workspaceMenu = menus.find((menu) => menu.target === 'workspace');
assert.ok(sessionMenu && workspaceMenu, 'both context menus registered');

const sessionActions = sessionMenu.resolve({ sessionId: 'abc', displayTitle: 'Demo' });
assert.equal(Array.from(sessionActions, (action) => action.id).join(','), 'dsme.merge,dsme.move,dsme.backup,dsme.undo');
for (const action of Array.from(sessionActions)) assert.equal(typeof action.run, 'function');
assert.deepEqual(Array.from(sessionActions, (action) => action.icon && action.icon.key), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo'], 'ordinary idle menu actions all carry icons');
assert.ok(!Array.from(sessionActions).some((action) => action.id === 'dsme.delete' || action.id === 'dsme.stop'), 'DSH alpha.2+ owns Delete and idle/held Release, so the plugin contributes neither');
const idleUndo = sessionActions.find((action) => action.id === 'dsme.undo');
assert.equal(idleUndo.afterContent, true, 'plugin undo joins the host tail group');
assert.equal(idleUndo.order, 800, 'plugin undo sorts after native Delete order 700');
assert.equal(idleUndo.danger, true);
assert.equal(idleUndo.separatorBefore, undefined, 'native after-content grouping supplies the separator without an extra blank gap');
assert.ok(styleElements[0].textContent.includes('.dsme-merge-order'), 'stylesheet carries merge dialog rules');

// The bulk "合并到" control sits immediately before "移动" in the action bar.
const toolbarActions = source.indexOf("const actions = h('div', { className: 'dsme-actions' }");
assert.ok(toolbarActions > 0, 'action bar found');
const mergeButton = source.indexOf("openDialog({ kind: 'merge', ids: regularSelected.slice() })", toolbarActions);
const moveButton = source.indexOf("openDialog({ kind: 'move', ids: regularSelected.slice() })", toolbarActions);
assert.ok(mergeButton > toolbarActions && moveButton > mergeButton, '合并到 sits left of 移动');
assert.ok(source.indexOf("L('合并到', 'Merge into'))", toolbarActions) < source.indexOf("L('移动', 'Move'))", toolbarActions), 'labels in expected order');
assert.ok(source.includes("openDialog({ kind: 'delete', ids: deletableRoots.slice() })"), 'bulk delete offers regular sessions and orphaned subagent roots');
assert.ok(!source.includes('actionable'), 'the old regular-sessions-only selection name is gone');

const workspaceActions = workspaceMenu.resolve({ workspaceId: 'w1', path: 'D:\\Work', displayTitle: 'Work' });
assert.equal(Array.from(workspaceActions, (action) => action.id).join(','), 'dsme.import');
assert.deepEqual(Array.from(workspaceActions, (action) => action.icon && action.icon.key), ['dsme.import'], 'workspace import carries an upload icon');

assert.equal(sessionMenu.resolve({}).length, 0);
assert.equal(workspaceMenu.resolve({}).length, 0);

// Subagent contexts are hidden by default so they cannot crowd ordinary
// sessions; the explicit toolbar switch reveals them with their owners.
const hooks = windowStub.__dsmeTestHooks;
assert.ok(hooks, 'session-view hooks available');
const menuVersionGate = hooks.dshUsesNativeDeleteMenu;
assert.equal(typeof menuVersionGate, 'function', 'DSH menu capability is version-gated on the client');
for (const version of ['0.4.1-alpha.2', '0.4.1-alpha.10', '0.4.1-beta.1', '0.4.1', '0.4.2-alpha.1', 'v0.4.1-alpha.2', '0.4.1-alpha.2+build']) {
  assert.equal(menuVersionGate(version), true, version + ' uses the native-Delete menu layout');
}
for (const version of ['0.4.1-alpha.1', '0.4.0-rc.2', '0.4.0', '0.3.0-rc.5', '0.2.3-alpha.4', '', 'unknown']) {
  assert.equal(menuVersionGate(version), false, version + ' keeps the legacy complete plugin menu');
}
assert.equal(menuVersionGate(), true, 'the live test window advertises 0.4.1-alpha.2 through __DSH_BOOT__.release.version');
const { visibleSessions, sessionMatchesFilters, initialState } = hooks;
assert.equal(initialState.showSubagentSessions, false, 'subagent contexts are hidden by default');
const visibleIds = (state) => Array.from(visibleSessions(state), (session) => session.id);
const fixtureChild = '7ffda79f-0000-4000-8000-0000000000c1';
const orphanChild = '7ffda79f-0000-4000-8000-0000000000c2';
const fixtures = [
  { id: 'session-demo-1', title: '普通会话一', subagent: false, archived: false, workspaceId: 'w1', workspaceTitle: '工作区一', cwd: 'D:\\Work' },
  { id: 'session-demo-2', title: '普通会话二', subagent: false, archived: true, workspaceId: 'w1', workspaceTitle: '工作区一', cwd: 'D:\\Work' },
  {
    id: fixtureChild, title: null, subagent: true, origin: 'subagent', subagentLabel: '探索代码结构',
    parentSessionId: 'session-demo-1', parentTitle: '普通会话一', parentExists: true,
    rootSessionId: 'session-demo-1', rootTitle: '普通会话一', archived: false, workspaceId: 'w1', workspaceTitle: '工作区一',
  },
  {
    id: orphanChild, title: null, subagent: true, origin: 'subagent', subagentLabel: '整理实验数据',
    parentSessionId: 'session-gone', parentExists: false, rootSessionId: 'session-gone',
    archived: false, workspaceId: 'w2', workspaceTitle: '工作区二',
  },
];
const viewState = { ...initialState, sessions: fixtures };
assert.deepEqual(visibleIds(viewState), ['session-demo-1'], 'default view shows ordinary unarchived sessions only');
assert.deepEqual(visibleIds({ ...viewState, showArchived: true }), ['session-demo-1', 'session-demo-2'], 'archived switch keeps subagent contexts hidden');
assert.deepEqual(visibleIds({ ...viewState, showSubagentSessions: true }), ['session-demo-1', fixtureChild, orphanChild], 'the switch shows children of present and missing parents');
assert.deepEqual(visibleIds({ ...viewState, showSubagentSessions: true, showArchived: true }), ['session-demo-1', 'session-demo-2', fixtureChild, orphanChild], 'all visibility switches combine');
assert.deepEqual(visibleIds({ ...viewState, query: '探索代码' }), [], 'searching a hidden subagent label returns no rows until shown');
assert.deepEqual(visibleIds({ ...viewState, query: '探索代码', showSubagentSessions: true }), [fixtureChild], 'label search finds the subagent context once shown');
assert.deepEqual(visibleIds({ ...viewState, query: '整理实验数据', showSubagentSessions: true }), [orphanChild], 'an orphan context remains searchable by its label');
assert.deepEqual(visibleIds({ ...viewState, query: '普通会话一', showSubagentSessions: true }), ['session-demo-1', fixtureChild], 'a parent title also finds its attributed subagent context');
assert.deepEqual(visibleIds({ ...viewState, workspaceId: 'w2' }), [], 'workspace filter does not reveal hidden children');
assert.deepEqual(visibleIds({ ...viewState, workspaceId: 'w2', showSubagentSessions: true }), [orphanChild], 'workspace filter applies after showing children');
// The shared predicate excludes archived/workspace/query filtering only, so the
// toolbar can report how many children are hidden by the visibility switch.
const hiddenState = { ...viewState, workspaceId: 'w2' };
assert.equal(sessionMatchesFilters(hiddenState, fixtures[3]), true, 'filter predicate does not include the subagent switch');
assert.equal(Array.from(hiddenState.sessions).filter((session) => session.subagent === true && sessionMatchesFilters(hiddenState, session)).length, 1, 'hidden count follows other active filters');
assert.ok(source.includes("L('显示子智能体会话', 'Show subagent sessions')"), 'toolbar exposes the explicit show-subagent control');
assert.ok(source.includes('已隐藏子智能体会话'), 'toolbar hint reports hidden subagent sessions');

// ---------------------------------------------------------------------------
// Selection / deletion model: select-all covers shown subagent contexts and
// deletion accepts orphaned contexts or cascades from a selected parent.
// ---------------------------------------------------------------------------
const {
  sessionSelectionModel: vmSelectionModel,
  selectAllIds: vmSelectAllIds,
  dependentContextIds: vmDependentContextIds,
  store,
} = hooks;
// The client runs in a separate VM realm; copy its arrays into this realm so
// deep comparisons check values instead of the VM's Array prototype.
const sessionSelectionModel = (state) => JSON.parse(JSON.stringify(vmSelectionModel(state)));
const selectAllIds = (state, checked) => JSON.parse(JSON.stringify(vmSelectAllIds(state, checked)));
const dependentContextIds = (ids, sessions) => JSON.parse(JSON.stringify(vmDependentContextIds(ids, sessions)));
const selParent = 'session-select-parent';
const selExtra = 'session-select-extra';
const selOrphanParent = 'session-select-orphan-parent';
const selLiveChild = 'aaaaaaaa-0000-4000-8000-000000000001';
const selGrandChild = 'aaaaaaaa-0000-4000-8000-000000000002';
const selRunningChild = 'aaaaaaaa-0000-4000-8000-000000000003';
const selOrphanChild = 'aaaaaaaa-0000-4000-8000-000000000004';
const selOrphanGrand = 'aaaaaaaa-0000-4000-8000-000000000005';
const selDetached = 'aaaaaaaa-0000-4000-8000-000000000006';
const selRunningRoot = 'session-select-running';
const selectionFixtures = [
  { id: selParent, title: '有子会话的父会话', subagent: false, archived: false, running: false, rootSessionId: selParent, workspaceId: 'w1' },
  { id: selExtra, title: '没有子会话的普通会话', subagent: false, archived: false, running: false, rootSessionId: selExtra, workspaceId: 'w1' },
  { id: selRunningRoot, title: '运行中的普通会话', subagent: false, archived: false, running: true, rootSessionId: selRunningRoot, workspaceId: 'w1' },
  { id: selLiveChild, title: null, subagentLabel: '活父会话下的子智能体', subagent: true, origin: 'subagent', archived: false, running: false, parentSessionId: selParent, parentExists: true, parentTitle: '有子会话的父会话', rootSessionId: selParent, rootTitle: '有子会话的父会话', workspaceId: 'w1' },
  { id: selGrandChild, title: null, subagentLabel: '二级子智能体', subagent: true, origin: 'subagent', archived: false, running: false, parentSessionId: selLiveChild, parentExists: true, parentTitle: '子智能体 · 活父会话下的子智能体', rootSessionId: selParent, rootTitle: '有子会话的父会话', workspaceId: 'w1' },
  { id: selRunningChild, title: null, subagentLabel: '运行中的子智能体', subagent: true, origin: 'subagent', archived: false, running: true, parentSessionId: selParent, parentExists: true, parentTitle: '有子会话的父会话', rootSessionId: selParent, rootTitle: '有子会话的父会话', workspaceId: 'w1' },
  { id: selOrphanChild, title: null, subagentLabel: '父会话已删除的子智能体', subagent: true, origin: 'subagent', archived: false, running: false, parentSessionId: selOrphanParent, parentExists: false, parentTitle: null, rootSessionId: selOrphanChild, rootTitle: null, workspaceId: 'w2' },
  { id: selOrphanGrand, title: null, subagentLabel: '孤儿名下的孙级智能体', subagent: true, origin: 'subagent', archived: false, running: false, parentSessionId: selOrphanChild, parentExists: true, parentTitle: '子智能体 · 父会话已删除的子智能体', rootSessionId: selOrphanChild, rootTitle: null, workspaceId: 'w2' },
  { id: selDetached, title: null, subagentLabel: '未记录父会话的子智能体', subagent: true, origin: 'subagent', archived: false, running: false, parentSessionId: null, parentExists: false, parentTitle: null, rootSessionId: selDetached, rootTitle: null, workspaceId: 'w2' },
];
const selectState = { ...initialState, loaded: true, sessions: selectionFixtures, showSubagentSessions: true };
const shownIdleIds = [selParent, selExtra, selLiveChild, selGrandChild, selOrphanChild, selOrphanGrand, selDetached];
const selHeldRoot = 'session-select-held';
const heldSession = { id: selHeldRoot, title: '未运行但仍被占用的普通会话', subagent: false, archived: false, running: false, live: true, rootSessionId: selHeldRoot, workspaceId: 'w1' };
const heldState = { ...selectState, sessions: [...selectionFixtures, heldSession] };

// Default view still hides subagent contexts; Select all never reaches rows
// the user cannot see or rows whose checkbox is disabled because they run.
const hiddenSelectState = { ...selectState, showSubagentSessions: false };
assert.deepEqual(selectAllIds(hiddenSelectState, true), [selParent, selExtra], 'hidden subagents are not selected behind the user’s back; running sessions stay out');
assert.deepEqual(selectAllIds(selectState, true), shownIdleIds, 'select-all covers every shown idle session, including live-parent children, orphans and descendants');
assert.equal(sessionSelectionModel(selectState).manageable.length, shownIdleIds.length, 'manageable rows include subagent sessions');
assert.equal(sessionSelectionModel(hiddenSelectState).manageable.length, 2, 'hidden subagents are not manageable rows');
assert.deepEqual(selectAllIds({ ...selectState, selection: [selOrphanChild] }, true), [selOrphanChild, selParent, selExtra, selLiveChild, selGrandChild, selOrphanGrand, selDetached], 'select-all keeps an earlier selection and adds the visible idle rows');
assert.deepEqual(selectAllIds({ ...selectState, selection: [...shownIdleIds, 'session-filtered-away'] }, false), ['session-filtered-away'], 'clearing the selection removes all currently visible rows, including visible subagent rows, and keeps filtered-out picks');
const allPickState = { ...selectState, selection: selectAllIds(selectState, true) };
const allModel = sessionSelectionModel(allPickState);
assert.equal(allModel.allSelected, true, 'header checkbox is checked when every shown idle row, subagent rows included, is selected');
assert.equal(allModel.someSelected, false);
assert.equal(allModel.regularSelected.length, 2, 'merge/move/archive only receive regular idle sessions');
assert.equal(allModel.exportable.length, 7, 'export receives every selected idle session');
assert.deepEqual(allModel.deletableRoots, [selParent, selExtra, selOrphanChild, selDetached], 'delete roots are regular sessions plus orphaned subagent contexts with no existing parent');
assert.deepEqual(allModel.coveredSelectedIds.sort(), [selGrandChild, selLiveChild, selOrphanGrand].sort(), 'children of a selected parent (including a selected orphan root) are removed by that parent’s cascade');
assert.equal(allModel.blockedSelectedIds.length, 0, 'a full selection has no blocked child');
const partlySelected = sessionSelectionModel({ ...selectState, selection: [selParent, selExtra, selOrphanChild, selGrandChild] });
assert.deepEqual(partlySelected.deletableRoots, [selParent, selExtra, selOrphanChild], 'only deletable roots are sent to the delete API');
assert.deepEqual(partlySelected.coveredSelectedIds, [selGrandChild], 'a selected grandchild is covered by its selected orphan parent');
assert.equal(partlySelected.blockedSelectedIds.length, 0);
assert.equal(sessionSelectionModel({ ...selectState, selection: [selParent, selExtra], showArchived: false }).selectedIds.length, 2, 'ordinary selections remain unchanged');

// Live-parent child alone: it can be exported, but it is not a delete root
// until its parent is selected too.
const liveOnly = sessionSelectionModel({ ...selectState, selection: [selLiveChild] });
assert.deepEqual(liveOnly.selectedIds, [selLiveChild]);
assert.deepEqual(liveOnly.exportable, [selLiveChild]);
assert.deepEqual(liveOnly.deletableRoots, []);
assert.deepEqual(liveOnly.blockedSelectedIds, [selLiveChild]);
const liveWithOtherRoot = sessionSelectionModel({ ...selectState, selection: [selExtra, selLiveChild] });
assert.deepEqual(liveWithOtherRoot.deletableRoots, [selExtra]);
assert.deepEqual(liveWithOtherRoot.blockedSelectedIds, [selLiveChild], 'deleting an unrelated root does not authorize a still-parented child');
const parentFirst = sessionSelectionModel({ ...selectState, selection: [selParent, selLiveChild] });
assert.deepEqual(parentFirst.deletableRoots, [selParent]);
assert.deepEqual(parentFirst.coveredSelectedIds, [selLiveChild], 'selecting the parent covers its still-parented child');

// Orphan contexts are real delete roots, even when they are not visible
// unless the subagent switch is on.
const orphanOnly = sessionSelectionModel({ ...selectState, selection: [selOrphanChild] });
assert.deepEqual(orphanOnly.deletableRoots, [selOrphanChild]);
assert.deepEqual(orphanOnly.orphanSelectedIds, [selOrphanChild]);
const orphanGrandOnly = sessionSelectionModel({ ...selectState, selection: [selOrphanGrand] });
assert.deepEqual(orphanGrandOnly.deletableRoots, [], 'a child of an existing orphan parent is cleaned through that parent, not separately');
assert.deepEqual(orphanGrandOnly.blockedSelectedIds, [selOrphanGrand]);
assert.deepEqual(sessionSelectionModel({ ...selectState, selection: [selOrphanChild, selOrphanGrand] }).deletableRoots, [selOrphanChild]);
assert.deepEqual(sessionSelectionModel({ ...selectState, selection: [selDetached] }).deletableRoots, [selDetached], 'a context without a recorded parent is deletable as an orphan root');
assert.deepEqual(sessionSelectionModel({ ...selectState, showSubagentSessions: false, selection: [selOrphanChild] }).deletableRoots, [], 'a hidden subagent cannot be deleted through a stale selection');
assert.deepEqual(sessionSelectionModel({ ...selectState, selection: [selRunningRoot, selRunningChild, selParent] }).deletableRoots, [selParent], 'running sessions and running child contexts are never delete roots');

// Cascade preview includes descendant contexts that are hidden by the
// current view and excludes roots already listed explicitly.
assert.deepEqual(dependentContextIds([selParent], selectionFixtures), [selLiveChild, selRunningChild, selGrandChild], 'parent deletion preview includes every descendant at any depth in breadth-first order, including running contexts');
assert.deepEqual(dependentContextIds([selOrphanChild], selectionFixtures), [selOrphanGrand], 'deleting an orphan includes its own subtree');
assert.deepEqual(dependentContextIds([selParent, selLiveChild, selExtra], selectionFixtures), [selRunningChild, selGrandChild], 'explicitly selected descendants are not double-counted in the preview');
assert.deepEqual(dependentContextIds([selExtra], selectionFixtures), [], 'deleting an unrelated regular session previews no contexts');
assert.ok(source.includes('deletableRoots.slice()'), 'delete dialog receives only deletable roots');
assert.ok(source.includes('dependentContextIds(props.ids, state.sessions || [])'), 'delete dialog previews cascaded subagent contexts');
assert.ok(source.includes('子智能体上下文将随所选父会话一并永久删除'), 'delete dialog explicitly warns about the cascade');

// Context menu: subagent entries keep export (and read-only preview when archived).
// Deletion and release stay in the manager UI; the native alpha.2 menu owns
// Delete, so the plugin must not contribute a second delete button.
store.state = { ...selectState };
const orphanMenu = Array.from(sessionMenu.resolve({ sessionId: selOrphanChild }));
assert.deepEqual(orphanMenu.map((action) => action.id), ['dsme.backup']);
assert.deepEqual(orphanMenu.map((action) => action.icon && action.icon.key), ['dsme.backup'], 'orphan subagent context keeps export only in the native menu; deletion remains in the manager');
store.state = { ...selectState };
const liveChildMenu = Array.from(sessionMenu.resolve({ sessionId: selLiveChild }));
assert.deepEqual(liveChildMenu.map((action) => action.id), ['dsme.backup']);
assert.deepEqual(liveChildMenu.map((action) => action.icon && action.icon.key), ['dsme.backup']);
assert.ok(!liveChildMenu.some((action) => action.id === 'dsme.delete' || action.id === 'dsme.stop'), 'subagent menus expose no plugin delete/release entry');
const parentMenu = Array.from(sessionMenu.resolve({ sessionId: selParent }));
assert.deepEqual(parentMenu.map((action) => action.id), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo']);
assert.deepEqual(parentMenu.map((action) => action.icon && action.icon.key), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo']);
assert.ok(!parentMenu.some((action) => action.id === 'dsme.delete' || action.id === 'dsme.stop'), 'ordinary idle menu no longer duplicates native Delete or shows a disabled release placeholder');
const runningChildMenu = Array.from(sessionMenu.resolve({ sessionId: selRunningChild }));
assert.ok(!runningChildMenu.some((action) => action.id === 'dsme.delete'), 'running child gets no plugin delete item either');

// ---------------------------------------------------------------------------
// v0.4.6: stop running sessions and release non-running but live (held)
// sessions. Ordinary sessions get the row "Stop"/"Release" action; running
// sessions also keep the plugin context-menu Stop entry. The plugin no longer
// contributes context-menu Release/Delete because DSH 0.4.1-alpha.2+ supplies
// native Delete. Every destructive action opens the second-confirmation
// dialog that stays disabled until the explicit acknowledgement is ticked.
// ---------------------------------------------------------------------------
const { canStopSession, stopSessions, deleteSessions, StopDialog } = hooks;
assert.equal(canStopSession(selectionFixtures.find((session) => session.id === selRunningRoot)), true, 'ordinary running session can be stopped');
assert.equal(canStopSession(selectionFixtures.find((session) => session.id === selParent)), false, 'idle session without a live holder has no row stop/release action');
assert.equal(canStopSession(heldSession), true, 'non-running but live (held) ordinary session can be released');
assert.equal(canStopSession({ ...heldSession, id: 'held-side', origin: 'side', subagent: false }), false, 'held side context follows its parent and cannot be released separately');
assert.equal(canStopSession(selectionFixtures.find((session) => session.id === selRunningChild)), false, 'subagent context follows its parent and cannot be stopped separately');
assert.equal(canStopSession({ ...heldSession, id: 'held-subagent', subagent: true, origin: 'subagent' }), false, 'held subagent context follows its parent and cannot be released separately');
assert.equal(canStopSession({ id: 'side-running', origin: 'side', subagent: false, running: true }), false, 'side context follows its parent and cannot be stopped separately');
assert.equal(canStopSession(null), false);

store.state = { ...heldState };
const heldMenu = Array.from(sessionMenu.resolve({ sessionId: selHeldRoot }));
assert.deepEqual(heldMenu.map((action) => action.id), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo'], 'held row keeps plugin normal actions and undo only; native Delete and manager Release replace the old context entries');
assert.deepEqual(heldMenu.map((action) => action.icon && action.icon.key), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo']);
assert.ok(!heldMenu.some((action) => action.id === 'dsme.stop' || action.id === 'dsme.delete'), 'held ordinary sessions expose neither plugin Release nor plugin Delete in the native menu');
const heldMenuUndo = heldMenu.find((action) => action.id === 'dsme.undo');
assert.equal(heldMenuUndo.danger, true);
assert.equal(heldMenuUndo.afterContent, true);
assert.equal(heldMenuUndo.order, 800);
assert.match(heldMenuUndo.label, /解除占用并撤回/, 'held undo keeps its combined release-and-undo label');
heldMenuUndo.run();
assert.equal(store.state.dialog.kind, 'undo');
assert.equal(store.state.dialog.id, selHeldRoot);

store.state = { ...selectState };
const runningRootMenu = Array.from(sessionMenu.resolve({ sessionId: selRunningRoot }));
assert.deepEqual(runningRootMenu.map((action) => action.id), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo', 'dsme.stop'], 'running ordinary row keeps plugin normal group, disabled undo and the plugin-only stop action');
assert.deepEqual(runningRootMenu.map((action) => action.icon && action.icon.key), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo', 'dsme.stop'], 'running stop uses the stop-square glyph');
const stopAction = runningRootMenu.find((action) => action.id === 'dsme.stop');
assert.equal(stopAction.danger, true);
assert.equal(stopAction.afterContent, true, 'running stop joins the native tail group');
assert.equal(stopAction.order, 900, 'running stop sorts after undo in that tail group');
assert.equal(typeof stopAction.run, 'function');
assert.match(stopAction.label, /停止运行中的会话/, 'running row menu uses stop wording');
assert.ok(!runningRootMenu.some((action) => action.id === 'dsme.delete'), 'running ordinary row has no plugin delete duplicate');
assert.equal(runningChildMenu.some((action) => action.id === 'dsme.stop'), false, 'running subagent menu has no independent stop action');
stopAction.run();
assert.equal(store.state.dialog.kind, 'stop');
assert.deepEqual(Array.from(store.state.dialog.ids), [selRunningRoot]);

const stopDialog = StopDialog({ ids: [selRunningRoot] });
assert.match(stopDialog.props.title, /再次确认：停止运行中的会话/);
const [stopCancel, stopConfirm] = stopDialog.props.footer;
assert.equal(stopCancel.props.disabled, false, 'cancel is always available');
assert.equal(stopConfirm.props.disabled, true, 'final danger button is disabled until acknowledgement');
assert.match(stopConfirm.props.className, /\bdanger\b/, 'final button uses the danger style');
const collectText = (node) => {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  return collectText(node.children);
};
const findNodes = (node, predicate, out = []) => {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const item of node) findNodes(item, predicate, out); return out; }
  if (predicate(node)) out.push(node);
  findNodes(node.children, predicate, out);
  if (node.props && node.props.footer) findNodes(node.props.footer, predicate, out);
  return out;
};
const stopText = collectText(stopDialog.children);
assert.match(stopText, /没有智能体或后台任务正在为这个会话运行/, 'dialog warns to ensure no agent or background task is running');
assert.match(stopText, /丢弃尚未处理的排队输入/, 'dialog explains queued input is discarded');
assert.match(stopText, /外部副作用无法撤销/, 'dialog warns about irreversible external side effects');
assert.match(collectText(stopConfirm.children), /确认停止并释放/, 'final button carries an explicit confirm label');
const ackBoxes = findNodes(stopDialog.children, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox');
assert.equal(ackBoxes.length, 1, 'dialog has one acknowledgement checkbox');
assert.equal(ackBoxes[0].props.checked, false, 'acknowledgement starts unticked');
assert.equal(typeof ackBoxes[0].props.onChange, 'function');
assert.ok(source.includes('disabled: !acknowledged'), 'confirm button is gated by the acknowledgement state');
assert.ok(source.includes("setAcknowledged(event.target.checked)"), 'checkbox updates acknowledgement only from an explicit click');
assert.ok(source.includes("openDialog({ kind: 'stop', ids: [session.id] })"), 'row Stop/Release button opens the confirmation dialog');
assert.ok(source.includes("canStopSession(session)"), 'row gates the Stop/Release button with the ordinary stop-or-release rule');
assert.ok(source.includes("postJson('stop', { ids: ids, confirm: true })"), 'client sends explicit confirmation to the host');
assert.ok(source.includes("Badge({ tone: 'held' }, L('占用中', 'Held'))"), 'held rows render the occupied badge');
assert.ok(source.includes("L('释放', 'Release')"), 'held rows expose the row release button');
assert.ok(!source.includes("Open this session (available while held; no need to release first)"), 'the old Open-session row action is gone; held rows keep a File location action that does not release the live hold');
assert.ok(source.includes("if (event.target.closest('button, a, select, label')) return;"), 'double-click reaches the row when it starts on the checkbox or plain row content, while real buttons keep their own behavior');
assert.ok(source.includes("L('释放被占用的会话…', 'Release held session…')"), 'held menu uses release wording');
assert.ok(source.includes("L('释放会话占用（若被锁）…', 'Release session hold (if locked)…')"), 'other ordinary rows keep the recovery release entry');

store.state = { ...heldState };
const heldDialog = StopDialog({ ids: [selHeldRoot] });
assert.match(heldDialog.props.title, /再次确认：释放会话占用/, 'non-running target opens the release confirmation');
const [heldCancel, heldConfirm] = heldDialog.props.footer;
assert.equal(heldCancel.props.disabled, false, 'cancel is always available for release');
assert.equal(heldConfirm.props.disabled, true, 'release confirmation is disabled until acknowledgement');
assert.match(heldConfirm.props.className, /\bdanger\b/, 'release confirmation uses the danger style');
const heldText = collectText(heldDialog.children);
assert.match(heldText, /没有智能体或后台任务正在为这个会话运行/, 'release dialog warns about agents and background tasks');
assert.match(heldText, /占用中/, 'release dialog explains the held state');
assert.match(heldText, /不会删除会话日志/, 'release dialog states the session log is left untouched');
assert.match(heldText, /丢弃尚未处理的排队输入/, 'release dialog explains queued input is discarded');
assert.match(collectText(heldConfirm.children), /确认释放会话占用/, 'release confirmation carries an explicit label');
const heldAck = findNodes(heldDialog.children, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox');
assert.equal(heldAck.length, 1, 'release dialog has one acknowledgement checkbox');
assert.equal(heldAck[0].props.checked, false, 'release acknowledgement starts unticked');
assert.equal(typeof heldAck[0].props.onChange, 'function');

store.state = { ...selectState };
fetchCalls.length = 0;
stopResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selRunningRoot, ok: true, value: { sessionId: selRunningRoot, stopped: true, wasRunning: true, released: true, warnings: [] } }] },
};
assert.equal(await stopSessions([selRunningRoot]), true, 'released stop succeeds');
assert.equal(fetchCalls[0].url, '/api/session-manager-enhanced/stop');
assert.deepEqual(fetchCalls[0].body, { ids: [selRunningRoot], confirm: true }, 'request carries explicit confirm:true');
assert.ok(fetchCalls.some((call) => call.url.endsWith('/list')), 'success refreshes the session list');
assert.match(store.state.toast.message, /已释放会话占用与写入句柄/, 'success reports that the write holder was released');
assert.equal(store.state.toast.tone, 'info');
assert.equal(store.state.busy, null);

store.state = { ...heldState };
fetchCalls.length = 0;
stopResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selHeldRoot, ok: true, value: { sessionId: selHeldRoot, stopped: true, wasRunning: false, alreadyInactive: false, cancelRequested: false, released: true, releaseMode: 'session-detach', warnings: [] } }] },
};
assert.equal(await stopSessions([selHeldRoot]), true, 'release of a non-running held session succeeds');
assert.equal(fetchCalls[0].url, '/api/session-manager-enhanced/stop');
assert.deepEqual(fetchCalls[0].body, { ids: [selHeldRoot], confirm: true }, 'release request carries explicit confirm:true');
assert.match(store.state.toast.message, /已释放会话占用与写入句柄/, 'release reports that the write holder was released');
assert.equal(store.state.toast.tone, 'info');
assert.equal(store.state.busy, null);

store.state = { ...selectState };
fetchCalls.length = 0;
stopResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selParent, ok: true, value: { sessionId: selParent, stopped: false, wasRunning: false, alreadyInactive: true, cancelRequested: false, released: true, warnings: [] } }] },
};
assert.equal(await stopSessions([selParent]), true, 'an idle session without a live holder is an idempotent no-op');
assert.match(store.state.toast.message, /没有检测到本进程可释放的实时持有/, 'no-op explains that no live holder was found');
assert.equal(store.state.toast.tone, 'info');
assert.equal(store.state.busy, null);

stopResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selRunningRoot, ok: true, value: { sessionId: selRunningRoot, stopped: true, wasRunning: true, released: false, warnings: ['not released'] } }] },
};
assert.equal(await stopSessions([selRunningRoot]), false, 'unreleased writer is reported as partial failure');
assert.equal(store.state.toast.tone, 'warn');
assert.match(store.state.toast.message, /写入句柄未在等待时间内关闭/);

fetchCalls.length = 0;
stopResponse = { status: 409, payload: { ok: false, error: { code: 'stop-timeout', message: 'session still running' } } };
assert.equal(await stopSessions([selRunningRoot]), false, 'host refusal is reported as failure');
assert.equal(fetchCalls.length, 1, 'failed stop does not pretend to refresh');
assert.equal(store.state.toast.tone, 'error');
assert.match(store.state.toast.message, /停止\/释放失败: session still running/);
assert.equal(store.state.busy, null);

fetchCalls.length = 0;
stopResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selHeldRoot, ok: false, error: { code: 'stop-busy', message: 'write handle is still held by another process' } }] },
};
assert.equal(await stopSessions([selHeldRoot]), false, 'a write handle owned outside this process is reported as failure');
assert.equal(fetchCalls.length, 1, 'stop-busy does not refresh on total failure');
assert.equal(store.state.toast.tone, 'error');
assert.match(store.state.toast.message, /另一个 DSH 窗口或进程/, 'stop-busy explains that another window or process may hold the write handle');
assert.equal(store.state.busy, null);

store.state = { ...selectState };
fetchCalls.length = 0;
deleteResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selParent, ok: false, error: { code: 'delete-busy', message: 'Cannot delete session ' + selParent + ': session is already owned by an active write handle' } }] },
};
await deleteSessions([selParent], false);
assert.equal(store.state.toast.tone, 'error');
assert.match(store.state.toast.message, /删除失败/, 'delete failure is reported');
assert.match(store.state.toast.message, /仍被写入句柄占用/, 'delete-busy toast explains the write-handle blocking');
assert.match(store.state.toast.message, /释放占用/, 'delete-busy toast points to the non-running release action');
assert.ok(fetchCalls.some((call) => call.url.endsWith('/list')), 'failed delete refreshes the list so live markers and actions update');
assert.equal(store.state.busy, null);

// ---------------------------------------------------------------------------
// Move dialog: DSH 0.4 workspaces are selected by id, may own several
// directories, and may share a directory with another workspace.
// ---------------------------------------------------------------------------
const workspaceDirs = hooks.workspaceDirectoryPaths;
assert.deepEqual(Array.from(workspaceDirs({ id: 'a', path: 'D:\\Shared', directories: ['D:\\Shared', 'D:\\Added'] })), ['D:\\Shared', 'D:\\Added'], 'multi-directory workspaces keep every directory');
assert.deepEqual(Array.from(workspaceDirs({ id: 'b', path: 'D:\\Shared' })), ['D:\\Shared'], 'single-directory workspaces fall back to path');
assert.deepEqual(Array.from(workspaceDirs({ id: 'c', directories: ['d:\\shared', 'D:\\Shared', 'D:\\Added'] })), ['d:\\shared', 'D:\\Added'], 'duplicate directory spellings are collapsed');
assert.deepEqual(Array.from(workspaceDirs(null)), []);
assert.deepEqual(Array.from(workspaceDirs({ id: 'd' })), [], 'a workspace without directories is not offered as a target');

const moveWorkspaces = [
  { id: 'ws-shared-a', title: '多目录工作区', path: 'D:\\Shared', directories: ['D:\\Shared', 'D:\\Added'] },
  { id: 'ws-shared-b', title: '共享主目录工作区', path: 'D:\\Shared' },
];
store.state = { ...selectState, workspaces: moveWorkspaces };
const moveDialog = hooks.MoveDialog({ ids: [selParent] });
const moveSelects = findNodes(moveDialog.children, (node) => node.type === 'select');
assert.equal(moveSelects.length, 2, 'the move dialog renders a workspace chooser and a directory chooser');
const workspaceSelect = moveSelects[0];
const workspaceOptions = findNodes(workspaceSelect.children, (node) => node.type === 'option');
assert.deepEqual(workspaceOptions.map((option) => option.props.value), ['ws-shared-a', 'ws-shared-b'], 'workspaces are keyed and submitted by id even when they share one path');
assert.equal(workspaceSelect.props.value, 'ws-shared-a', 'a candidate workspace is selected by default');
const directorySelect = moveSelects[1];
const directoryOptions = findNodes(directorySelect.children, (node) => node.type === 'option');
assert.deepEqual(directoryOptions.map((option) => option.props.value), ['D:\\Shared', 'D:\\Added'], 'the added directory is selectable');
assert.equal(directorySelect.props.value, 'D:\\Shared', 'the workspace main directory is selected by default');
const moveText = collectText(moveDialog.children);
assert.match(moveText, /不会重复记账/, 'the dialog explains same-workspace directory changes are not double-accounted');
assert.match(moveText, /请直接选择目标工作区/, 'the dialog explains how to resolve a shared directory');
assert.match(moveText, /3 个子智能体上下文会一并迁移/, 'the dialog reports the dependent context tree that follows the selected root');
assert.match(moveText, /再次移动会补齐仍留在旧目录的子智能体上下文/, 'the dialog explains repeat moves heal stranded contexts');

const [moveCancel, moveConfirm] = moveDialog.props.footer;
assert.equal(moveCancel.props.disabled, false);
assert.equal(moveConfirm.props.disabled, false, 'a workspace and directory are ready to submit');

store.state = { ...selectState, workspaces: moveWorkspaces };
fetchCalls.length = 0;
moveResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selParent, ok: true, value: { sessionId: selParent, moved: true, to: 'D:\\Shared', workspaceId: 'ws-shared-a' } }] },
};
moveConfirm.props.onClick();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(fetchCalls[0].url, '/api/session-manager-enhanced/move');
assert.deepEqual(fetchCalls[0].body, { ids: [selParent], targetPath: 'D:\\Shared', targetWorkspaceId: 'ws-shared-a' }, 'the dialog submits the workspace id together with its selected directory');
assert.equal(reloadCalls, 1, 'a successful move reloads the renderer through the same window.location.reload protocol as Undo');
assert.equal(fetchCalls.filter((call) => call.url.endsWith('/list')).length, 0, 'a successful move reloads instead of reusing stale in-page workspace state');
assert.equal(store.state.busy, null, 'busy clears after the renderer reload call returns');
assert.deepEqual(Array.from(store.state.selection), [], 'selection clears after a successful move');

store.state = { ...selectState, workspaces: moveWorkspaces };
fetchCalls.length = 0;
moveResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selParent, ok: true, value: { sessionId: selParent, moved: true, to: 'D:\\Custom', workspaceId: 'ws-shared-a' } }] },
};
await hooks.moveSessions([selParent], 'D:\\Custom', undefined);
assert.deepEqual(fetchCalls[0].body, { ids: [selParent], targetPath: 'D:\\Custom' }, 'a custom path does not send a workspace id');
assert.equal(reloadCalls, 2, 'moving to a custom directory also reloads the renderer on success');
assert.equal(fetchCalls.filter((call) => call.url.endsWith('/list')).length, 0, 'custom-path success relies on reload, not an in-page list refresh');

store.state = { ...selectState, workspaces: moveWorkspaces };
fetchCalls.length = 0;
moveResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selParent, ok: true, value: { sessionId: selParent, moved: false, contextsMoved: 3, to: 'D:\\Shared', workspaceId: 'ws-shared-a' } }] },
};
await hooks.moveSessions([selParent], 'D:\\Shared', 'ws-shared-a');
assert.match(store.state.toast.message, /连同 3 个子智能体上下文/, 'the move toast reports relocated dependent contexts, including repair-only moves');
assert.match(store.state.toast.message, /已移动 1 个会话/, 'the root result is still summarized');
assert.equal(reloadCalls, 3, 'repair-only success is also a successful move and reloads the renderer');
assert.equal(fetchCalls.filter((call) => call.url.endsWith('/list')).length, 0);

store.state = { ...selectState, workspaces: moveWorkspaces };
fetchCalls.length = 0;
moveResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selParent, ok: false, error: { code: 'session-running', message: 'still running' } }] },
};
await hooks.moveSessions([selParent], 'D:\\Shared', 'ws-shared-a');
assert.equal(reloadCalls, 3, 'a move where no session succeeded does not reload the renderer');
assert.equal(fetchCalls.filter((call) => call.url.endsWith('/list')).length, 1, 'failed moves keep the ordinary forced list refresh');
assert.match(store.state.toast.message, /无法移动.*still running/);
assert.equal(store.state.busy, null);

store.state = { ...selectState, workspaces: moveWorkspaces };
fetchCalls.length = 0;
moveResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selParent, ok: true, value: { sessionId: selParent, moved: true, to: 'D:\\Shared', workspaceId: 'ws-shared-a' } }] },
};
reloadError = new Error('reload blocked');
await hooks.moveSessions([selParent], 'D:\\Shared', 'ws-shared-a');
assert.equal(reloadCalls, 4, 'the successful move attempted the same reload call that threw');
assert.equal(fetchCalls[0].url, '/api/session-manager-enhanced/move');
assert.equal(fetchCalls[fetchCalls.length - 1].url, '/api/session-manager-enhanced/list', 'if the renderer reload throws after a move, the forced list refresh still runs');
assert.match(store.state.toast.message, /移动成功，但自动刷新页面失败/, 'fallback tells the user a successful move could not auto-refresh and to refresh manually');
assert.equal(store.state.busy, null, 'busy clears even after reload fallback');
reloadError = null;

// ---------------------------------------------------------------------------
// Merge dialog: the destination is selected by workspace id, never collapsed
// by its main directory. Multiple workspaces sharing one directory stay
// separate choices, and a multi-directory workspace can choose its directory.
// ---------------------------------------------------------------------------
const mergeWorkspaces = [
  { id: 'ws-shared-a', title: 'Default', path: 'D:\\Shared', directories: ['D:\\Shared', 'D:\\Added'] },
  { id: 'ws-shared-b', title: 'Education', path: 'D:\\Shared' },
  { id: 'ws-lib-a', title: 'DeepSeek Harness', path: 'D:\\Github Library' },
  { id: 'ws-lib-b', title: 'Vibe Coding', path: 'D:\\Github Library' },
];
const preferredShared = hooks.preferredMergeWorkspace(mergeWorkspaces, { workspaceId: 'ws-shared-b', cwd: 'D:\\Shared' });
assert.equal(preferredShared.workspaceId, 'ws-shared-b', 'target workspace id wins over another workspace sharing the same directory');
assert.equal(preferredShared.directory, 'D:\\Shared');
const preferredLibrary = hooks.preferredMergeWorkspace(mergeWorkspaces, { workspaceId: 'ws-lib-b', cwd: 'D:\\Github Library' });
assert.equal(preferredLibrary.workspaceId, 'ws-lib-b', 'the second workspace sharing a library directory is not replaced by the first');
assert.equal(preferredLibrary.directory, 'D:\\Github Library');
const preferredAdded = hooks.preferredMergeWorkspace(mergeWorkspaces, { workspaceId: 'ws-shared-a', cwd: 'D:\\Added' });
assert.equal(preferredAdded.workspaceId, 'ws-shared-a');
assert.equal(preferredAdded.directory, 'D:\\Added', 'the target session directory is kept when it is an added directory of its workspace');
const preferredLegacyCwd = hooks.preferredMergeWorkspace(mergeWorkspaces, { cwd: 'D:\\Github Library' });
assert.equal(preferredLegacyCwd.workspaceId, 'ws-lib-a', 'a legacy session without workspace id falls back to its directory');
const preferredFallback = hooks.preferredMergeWorkspace(mergeWorkspaces, { workspaceId: 'ws-missing', cwd: 'D:\\Elsewhere' });
assert.equal(preferredFallback.workspaceId, 'ws-shared-a', 'an unknown id falls back to the first registered workspace');
assert.equal(preferredFallback.directory, 'D:\\Shared');
assert.deepEqual({ ...hooks.preferredMergeWorkspace([], { workspaceId: 'ws-shared-b', cwd: 'D:\\Shared' }) }, { workspace: null, workspaceId: '', directory: '' });

store.state = { ...selectState, workspaces: mergeWorkspaces };
const mergeDialog = hooks.MergeDialog({ ids: [selParent] });
const mergeSelects = findNodes(mergeDialog.children, (node) => node.type === 'select');
const mergeWorkspaceSelect = mergeSelects.find((node) => node.props && node.props['aria-label'] === '合并后会话的工作区');
assert.ok(mergeWorkspaceSelect, 'merge dialog renders the destination workspace chooser');
const mergeWorkspaceOptions = findNodes(mergeWorkspaceSelect.children, (node) => node.type === 'option');
assert.deepEqual(mergeWorkspaceOptions.map((option) => option.props.value), ['ws-shared-a', 'ws-shared-b', 'ws-lib-a', 'ws-lib-b'], 'every workspace is keyed by id, including both pairs sharing main directories');
assert.deepEqual(mergeWorkspaceOptions.map((option) => option.props.key), ['ws-shared-a', 'ws-shared-b', 'ws-lib-a', 'ws-lib-b'], 'React option keys are workspace ids, never duplicated paths');
assert.match(collectText(mergeWorkspaceOptions[0]), /Default — D:\\Shared（2 个目录）/, 'multi-directory workspace label reports its directory count');
assert.match(collectText(mergeWorkspaceOptions[1]), /Education — D:\\Shared/, 'the second workspace at the same path remains visible');
assert.match(collectText(mergeWorkspaceOptions[2]), /DeepSeek Harness — D:\\Github Library/);
assert.match(collectText(mergeWorkspaceOptions[3]), /Vibe Coding — D:\\Github Library/, 'a second workspace sharing the library directory is not deduplicated');
assert.equal(mergeWorkspaceOptions.some((option) => option.props.value === 'D:\\Shared'), false, 'workspace select values are ids, not paths');
const mergeDialogText = collectText(mergeDialog.children);
assert.match(mergeDialogText, /按工作区身份精确写入/, 'the dialog tells users the workspace identity is authoritative');
assert.match(mergeDialogText, /共享同一主目录时会分别列出/, 'the dialog explains shared-directory workspaces are listed separately');
assert.deepEqual({ ...hooks.mergeDestinationPayload(false, mergeWorkspaces[1], 'D:\\Shared') }, { targetPath: 'D:\\Shared', targetWorkspaceId: 'ws-shared-b' }, 'a registered selection submits its workspace id with its member directory');
assert.deepEqual({ ...hooks.mergeDestinationPayload(true, mergeWorkspaces[1], 'D:\\Custom') }, { targetPath: 'D:\\Custom' }, 'a custom path does not submit a workspace id');
assert.deepEqual({ ...hooks.mergeDestinationPayload(false, null, 'D:\\Custom') }, { targetPath: 'D:\\Custom' }, 'no selected workspace sends only the directory');
assert.ok(source.includes("const preferredDirectory = targetCwd && dirs.some(function (dir) { return comparableFsPath(dir) === comparableFsPath(targetCwd); })"), 'choosing a workspace keeps the target directory only when it belongs to that workspace');
assert.ok(source.includes("selectedWorkspace && selectedDirectories.length > 1 && !custom"), 'the merge dialog exposes a member-directory chooser for multi-directory workspaces');
assert.ok(!source.includes("item.path === workspace.path"), 'the old path-only deduplication of workspace choices is gone');

store.state = { ...selectState, workspaces: mergeWorkspaces };
fetchCalls.length = 0;
mergeResponse = { status: 200, payload: { ok: true, session: { id: 'session-merged-shared', title: '共享目录合并', preset: 'standard', eventCount: 3, workspaceId: 'ws-shared-b' }, deleted: [], warnings: [] } };
const mergeAck = await hooks.mergeSessions({
  sourceIds: [selParent], targetId: selExtra, order: [selParent, selExtra], preset: 'standard', keepOriginals: true,
  ...hooks.mergeDestinationPayload(false, mergeWorkspaces[1], 'D:\\Shared'),
});
assert.equal(mergeAck.session.id, 'session-merged-shared');
assert.equal(fetchCalls[0].url, '/api/session-manager-enhanced/merge');
assert.deepEqual(fetchCalls[0].body, { sourceIds: [selParent], targetId: selExtra, order: [selParent, selExtra], preset: 'standard', keepOriginals: true, targetPath: 'D:\\Shared', targetWorkspaceId: 'ws-shared-b' }, 'merge request carries the chosen shared-directory workspace id');
assert.match(store.state.toast.message, /共享目录合并/, 'successful merge toast still reports the merged title');

// ---------------------------------------------------------------------------
// v0.4.9-alpha.1 build 2: read-only archived preview and one-turn undo.
// ---------------------------------------------------------------------------
const { canUndoSession, runUndo, revealSessionFile, revealBackupArchive, PreviewDialog, formatTimestamp } = hooks;
assert.notEqual(formatTimestamp(1798520242088), '—', 'numeric event timestamps from real DSH logs render as local date/time');
assert.notEqual(formatTimestamp('2026-12-30T11:36:37.000Z'), '—');
const archivedIdle = {
  id: 'session-archived-idle', title: 'Archived sample', cwd: 'C:\\work', workspaceTitle: 'Work',
  archived: true, running: false, live: false, subagent: false, origin: null,
};
assert.equal(canUndoSession(archivedIdle), true, 'an archived cold ordinary session can be previewed and undone while staying archived');
assert.equal(canUndoSession({ ...archivedIdle, running: true }), false, 'running sessions cannot be undone');
assert.equal(canUndoSession({ ...archivedIdle, live: true }), true, 'held ordinary sessions expose Undo and use the combined release-and-undo confirmation');
assert.equal(canUndoSession({ ...archivedIdle, undoAvailable: false }), false, 'sessions without a previous completed assistant final answer hide Undo');
assert.equal(canUndoSession({ ...archivedIdle, live: true, undoAvailable: true }), true, 'held sessions with a checkpoint keep the combined Undo action');
assert.equal(canUndoSession({ ...archivedIdle, archived: false, subagent: true, origin: 'subagent' }), false, 'dependent subagent contexts cannot be undone alone');
assert.equal(canUndoSession({ ...archivedIdle, archived: false, origin: 'side' }), false, 'side contexts cannot be undone alone');
assert.equal(canUndoSession(null), false);

store.state = { ...selectState, sessions: [...selectState.sessions, archivedIdle] };
const archivedMenu = Array.from(sessionMenu.resolve({ sessionId: archivedIdle.id }));
assert.deepEqual(archivedMenu.map((action) => action.id), ['dsme.preview', 'dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo']);
assert.deepEqual(archivedMenu.map((action) => action.icon && action.icon.key), ['dsme.preview', 'dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo'], 'archived preview carries the eye icon and every other plugin action stays aligned');
const archivedUndo = archivedMenu.find((action) => action.id === 'dsme.undo');
assert.equal(archivedUndo.afterContent, true);
assert.equal(archivedUndo.order, 800);
assert.ok(!archivedMenu.some((action) => action.id === 'dsme.stop' || action.id === 'dsme.delete'), 'archived menu also relies on native Delete and no longer shows plugin Release/Delete');
archivedMenu.find((action) => action.id === 'dsme.preview').run();
assert.equal(store.state.dialog.kind, 'preview');
assert.equal(store.state.dialog.id, archivedIdle.id);
assert.match(store.state.dialog.title, /Archived sample/);
store.state = { ...selectState, sessions: [...selectState.sessions, archivedIdle] };
archivedMenu.find((action) => action.id === 'dsme.undo').run();
assert.equal(store.state.dialog.kind, 'undo');
assert.equal(store.state.dialog.id, archivedIdle.id);

const heldIdle = { ...archivedIdle, id: 'session-held-idle', title: 'Held sample', archived: false, live: true };
store.state = { ...selectState, sessions: [...selectState.sessions, heldIdle] };
const heldUndoMenu = Array.from(sessionMenu.resolve({ sessionId: heldIdle.id }));
assert.ok(!heldUndoMenu.some((action) => action.id === 'dsme.stop' || action.id === 'dsme.delete'), 'held sessions no longer expose plugin Release or Delete in the native context menu');
const heldUndo = heldUndoMenu.find((action) => action.id === 'dsme.undo');
assert.ok(heldUndo, 'held sessions expose the combined Undo action directly below native Delete');
assert.match(heldUndo.label, /解除占用并撤回/);
assert.equal(heldUndo.afterContent, true);
assert.equal(heldUndo.order, 800);
heldUndo.run();
assert.equal(store.state.dialog.kind, 'undo');
assert.equal(store.state.dialog.id, heldIdle.id);

store.state = { ...selectState, sessions: [...selectState.sessions, archivedIdle] };
const previewDialog = PreviewDialog({ id: archivedIdle.id, title: 'Archived sample' });
assert.match(previewDialog.props.title, /只读预览.*Archived sample/);
assert.match(collectText(previewDialog.children), /只读预览不会取消归档/);
assert.ok(source.includes("releaseHold ? L('解除占用并撤回', 'Release hold and undo') : L('确认撤回', 'Undo')"), 'held undo confirmation offers the combined release-and-undo action');
assert.ok(source.includes("L('解除占用并撤回一轮，恢复到上一轮助手最终输出', 'Release the hold and undo one turn to the previous assistant final answer')"), 'held rows explain the combined release-and-undo action in place');
assert.ok(source.includes("postJson('undo', { id: props.id, dryRun: true })"), 'UndoDialog inspects the checkpoint before enabling confirmation');
assert.ok(source.includes("postJson('undo', { id: id, confirm: true, releaseHold: releaseHold === true })"), 'only the confirmed undo request may carry releaseHold');
assert.ok(source.includes("session.archived ? Badge") && source.includes("kind: 'preview'"), 'archived rows expose read-only preview');
const rowSlotsStart = source.indexOf('// Every row renders the same four slots');
const rowSlotsEnd = source.indexOf('      const body = sessions.length', rowSlotsStart);
assert.ok(rowSlotsStart > 0 && rowSlotsEnd > rowSlotsStart, 'fixed row action block found');
const rowSlots = source.slice(rowSlotsStart, rowSlotsEnd);
const slotLabels = [
  "}, L('文件位置', 'Location')),",
  "}, L('预览', 'Preview')),",
  "}, L('撤回', 'Undo')),",
  "}, running ? L('停止', 'Stop') : L('释放', 'Release'))));",
];
let lastSlot = -1;
for (const label of slotLabels) {
  const at = rowSlots.indexOf(label);
  assert.ok(at > lastSlot, 'row action slots stay in fixed order: ' + label);
  lastSlot = at;
}
for (const guard of ['disabled: state.revealing === session.id', 'disabled: !canPreview', 'disabled: !undoable', 'disabled: !stoppable']) {
  assert.ok(rowSlots.includes(guard), 'unavailable row action stays rendered but disabled: ' + guard);
}
assert.ok(source.includes('grid-template-columns: repeat(4, minmax(0, 1fr))'), 'four equal-width action columns align every row');
assert.ok(source.includes('30px minmax(160px, 1fr) 120px 60px 112px 240px'), 'the main table uses the original four-slot grid with no separate fifth file-location column');
assert.ok(rowSlots.includes("className: 'dsme-file-location'") && rowSlots.includes("ariaLabel: L('打开文件所在位置', 'Open file location')") && rowSlots.includes('revealSessionFile(session.id)'), 'the first slot repurposes the former Open button to reveal the session log location');
assert.ok(!rowSlots.includes('openSessionById'), 'ordinary row action buttons no longer open sessions from the manager');
assert.ok(source.includes("L('会话操作', 'Session actions')") && !source.includes("L('文件位置', 'File location')"), 'the session table has only the session actions header, not a separate file-location column');
assert.ok(!source.includes('dsme-reveal-file'), 'the temporary fifth-column reveal button was removed');
assert.ok(!rowSlots.includes('Badge('), 'status badges do not occupy or squeeze the fixed four action slots');
const nameCellStart = source.indexOf("h('div', { className: 'dsme-name' }");
const nameCellEnd = source.indexOf('session.subagent === true', nameCellStart);
assert.ok(source.slice(nameCellStart, nameCellEnd).includes("Badge({ tone: 'held' }, L('占用中', 'Held'))"), 'held badge is rendered beside the title so four action buttons never make it clip Release');

const normalThenDanger = (menu, label) => {
  const colors = Array.from(menu, (action) => Boolean(action.danger));
  assert.deepEqual(colors, [...colors].sort((a, b) => Number(a) - Number(b)), label + ': normal (white) actions come first and danger (red) actions stay together at the end');
};
normalThenDanger(heldMenu, 'held regular menu');
normalThenDanger(runningRootMenu, 'running regular menu');
normalThenDanger(archivedMenu, 'archived regular menu');
assert.equal(archivedUndo.danger, true);
assert.equal(archivedMenu.find((action) => action.id === 'dsme.preview').danger, undefined);
assert.equal(archivedUndo.afterContent, true, 'undo joins native after-content actions instead of opening a danger group before native Archive');
assert.equal(archivedUndo.order, 800);
assert.equal(archivedUndo.separatorBefore, undefined, 'no extra separator is added inside the native tail group');
assert.equal(archivedMenu.some((action) => action.id === 'dsme.delete' || action.id === 'dsme.stop'), false, 'native Delete is the only permanent-delete entry and idle/held sessions have no plugin Release entry');

// DSH 0.4.1-alpha.2 contributes archive (white, afterContent, order 600) and
// delete (danger, afterContent, order 700). Simulate its stable tail ordering:
// plugin undo (800) must render directly below native Delete, and a running
// session's plugin Stop (900) follows in the same contiguous red tail.
const nativeTail = [
  { id: 'native.archive', danger: false, afterContent: true, order: 600 },
  { id: 'native.delete', danger: true, afterContent: true, order: 700 },
];
const renderTail = (pluginMenu) => [...nativeTail, ...pluginMenu.filter((action) => action.afterContent === true)]
  .sort((left, right) => left.order - right.order)
  .map((action) => action.id);
assert.deepEqual(renderTail(archivedMenu), ['native.archive', 'native.delete', 'dsme.undo'], 'native white Archive and red Delete come first, then plugin Undo directly below Delete');
assert.deepEqual(renderTail(runningRootMenu), ['native.archive', 'native.delete', 'dsme.undo', 'dsme.stop'], 'running session keeps plugin Stop after Undo in one contiguous native tail');
assert.deepEqual(renderTail(heldMenu), ['native.archive', 'native.delete', 'dsme.undo'], 'held session exposes the combined release-and-undo action directly below native Delete');
for (const menu of [sessionActions, orphanMenu, liveChildMenu, parentMenu, runningChildMenu, heldMenu, runningRootMenu, archivedMenu]) {
  assert.equal(Array.from(menu).some((action) => action.id === 'dsme.delete'), false, 'no plugin Delete remains in any native context-menu state');
  assert.equal(Array.from(menu).some((action) => action.id === 'dsme.stop' && /释放/.test(action.label)), false, 'no plugin Release wording remains in any native context-menu state');
}

// Hosts older than DSH 0.4.1-alpha.2 keep the complete original plugin menu:
// plugin Delete and the Release/Stop entry remain, and undo stays in the
// plugin danger group before them rather than using native afterContent slots.
const modernBoot = windowStub.__DSH_BOOT__;
windowStub.__DSH_BOOT__ = { release: { version: '0.4.1-alpha.1' } };
const legacyIds = ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo', 'dsme.stop', 'dsme.delete'];
const legacyIcons = ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo', 'dsme.release', 'dsme.delete'];
store.state = { ...selectState };
const legacyIdle = Array.from(sessionMenu.resolve({ sessionId: selParent }));
assert.deepEqual(legacyIdle.map((action) => action.id), legacyIds, '0.4.1-alpha.1 keeps the original six-item idle menu');
assert.deepEqual(legacyIdle.map((action) => action.icon && action.icon.key), legacyIcons, 'legacy idle icons are unchanged');
const legacyIdleUndo = legacyIdle.find((action) => action.id === 'dsme.undo');
assert.equal(legacyIdleUndo.separatorBefore, true);
assert.equal(legacyIdleUndo.afterContent, undefined, 'legacy undo does not request the native-only tail layout');
assert.equal(legacyIdleUndo.order, undefined);
const legacyIdleStop = legacyIdle.find((action) => action.id === 'dsme.stop');
assert.match(legacyIdleStop.label, /释放会话占用/);
assert.equal(legacyIdleStop.disabled, true, 'legacy idle release placeholder stays visible and disabled');
assert.equal(legacyIdleStop.danger, true);
assert.equal(legacyIdle.find((action) => action.id === 'dsme.delete').disabled, false);

store.state = { ...heldState };
const legacyHeld = Array.from(sessionMenu.resolve({ sessionId: selHeldRoot }));
assert.deepEqual(legacyHeld.map((action) => action.id), legacyIds, 'legacy held menu is unchanged');
assert.deepEqual(legacyHeld.map((action) => action.icon && action.icon.key), legacyIcons);
const legacyHeldStop = legacyHeld.find((action) => action.id === 'dsme.stop');
assert.match(legacyHeldStop.label, /释放被占用的会话/);
assert.equal(legacyHeldStop.disabled, false);
assert.equal(legacyHeldStop.afterContent, undefined);

store.state = { ...selectState };
const legacyRunning = Array.from(sessionMenu.resolve({ sessionId: selRunningRoot }));
assert.deepEqual(legacyRunning.map((action) => action.id), legacyIds, 'legacy running menu keeps six items and trailing plugin delete');
assert.deepEqual(legacyRunning.map((action) => action.icon && action.icon.key), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo', 'dsme.stop', 'dsme.delete']);
const legacyRunningStop = legacyRunning.find((action) => action.id === 'dsme.stop');
assert.match(legacyRunningStop.label, /停止运行中的会话/);
assert.equal(legacyRunningStop.disabled, false);
assert.equal(legacyRunningStop.afterContent, undefined);
assert.equal(legacyRunning.find((action) => action.id === 'dsme.delete').disabled, true);

store.state = { ...selectState };
const legacyOrphan = Array.from(sessionMenu.resolve({ sessionId: selOrphanChild }));
assert.deepEqual(legacyOrphan.map((action) => action.id), ['dsme.backup', 'dsme.delete'], 'legacy orphan subagent keeps plugin delete');
const legacyOrphanDelete = legacyOrphan.find((action) => action.id === 'dsme.delete');
assert.equal(legacyOrphanDelete.disabled, false);
assert.equal(legacyOrphanDelete.danger, true);
const legacyLiveChild = Array.from(sessionMenu.resolve({ sessionId: selLiveChild }));
assert.deepEqual(legacyLiveChild.map((action) => action.id), ['dsme.backup', 'dsme.delete'], 'legacy live child keeps explanatory disabled delete');
assert.equal(legacyLiveChild.find((action) => action.id === 'dsme.delete').disabled, true);
assert.match(legacyLiveChild.find((action) => action.id === 'dsme.delete').label, /父会话/);
const legacyRunningChild = Array.from(sessionMenu.resolve({ sessionId: selRunningChild }));
assert.equal(legacyRunningChild.find((action) => action.id === 'dsme.delete').disabled, true, 'legacy running child delete stays disabled');

store.state = { ...selectState, sessions: [...selectState.sessions, archivedIdle] };
const legacyArchived = Array.from(sessionMenu.resolve({ sessionId: archivedIdle.id }));
assert.deepEqual(legacyArchived.map((action) => action.id), ['dsme.preview', 'dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo', 'dsme.stop', 'dsme.delete'], 'legacy archived menu keeps preview plus six original actions');
assert.deepEqual(legacyArchived.map((action) => action.icon && action.icon.key), ['dsme.preview', 'dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo', 'dsme.release', 'dsme.delete']);
assert.equal(legacyArchived.find((action) => action.id === 'dsme.undo').separatorBefore, true);
assert.equal(legacyArchived.find((action) => action.id === 'dsme.undo').afterContent, undefined);

windowStub.__DSH_BOOT__ = {};
store.state = { ...selectState };
assert.deepEqual(Array.from(sessionMenu.resolve({ sessionId: selParent }), (action) => action.id), legacyIds, 'missing boot version safely falls back to the legacy menu');
windowStub.__DSH_BOOT__ = modernBoot;
assert.deepEqual(Array.from(sessionMenu.resolve({ sessionId: selParent }), (action) => action.id), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.undo'], 'restoring 0.4.1-alpha.2 selects the native-integrated menu again');

reloadCalls = 0;
fetchCalls.length = 0;
undoResponse = {
  status: 200,
  payload: { ok: true, releasedHold: { mode: 'dispose', warnings: [] }, plan: { keptEvents: 7, removedEvents: 7, removedTurns: [{ turn: 1 }], target: { turn: 0 }, undoneFinal: { turn: 1 } }, session: { archived: true } },
};
await runUndo('session-held', true);
assert.equal(fetchCalls[0].url, '/api/session-manager-enhanced/undo');
assert.deepEqual(fetchCalls[0].body, { id: 'session-held', confirm: true, releaseHold: true }, 'combined held undo submits explicit confirmation and releaseHold');
assert.equal(store.state.toast.tone, 'info');
assert.match(store.state.toast.message, /已解除原占用并撤回/);
assert.equal(store.state.busy, null);

fetchCalls.length = 0;
revealResponse = { status: 200, payload: { ok: true, revealed: true, directory: 'C:\\logs\\session-a', file: 'session.jsonl.zstd' } };
const revealed = await revealSessionFile('session-a');
assert.equal(revealed.ok, true);
assert.equal(fetchCalls.length, 1);
assert.equal(fetchCalls[0].url, '/api/session-manager-enhanced/reveal');
assert.deepEqual(fetchCalls[0].body, { id: 'session-a' }, 'only the session id is sent; paths are resolved by the host');
assert.equal(store.state.revealing, null);
assert.equal(store.state.toast.tone, 'info');
assert.match(store.state.toast.message, /已在文件管理器中显示会话文件.*session-a/);

fetchCalls.length = 0;
revealResponse = { status: 500, payload: { ok: false, error: { code: 'reveal-failed', message: 'no file manager' } } };
assert.equal(await revealSessionFile('session-a'), null);
assert.equal(fetchCalls.length, 1);
assert.equal(store.state.revealing, null);
assert.equal(store.state.toast.tone, 'error');
assert.match(store.state.toast.message, /无法打开文件所在位置.*no file manager/);

// Pending local-deletion rows reveal the archive zip, not the session log.
fetchCalls.length = 0;
revealBackupResponse = { status: 200, payload: { ok: true, revealed: true, directory: 'D:\\Backup\\workspaces\\ws\\sessions', file: 'session-main-new.zip' } };
const revealedArchive = await revealBackupArchive('session-main-new');
assert.equal(revealedArchive.ok, true);
assert.equal(fetchCalls.length, 1);
assert.equal(fetchCalls[0].url, '/api/session-manager-enhanced/sync/reveal');
assert.deepEqual(fetchCalls[0].body, { id: 'session-main-new' }, 'only the pending main-session id is sent; the archive path is resolved by the host from the configured backup index');
assert.equal(store.state.revealingBackup, null);
assert.equal(store.state.toast.tone, 'info');
assert.match(store.state.toast.message, /已在文件管理器中显示备份归档文件.*D:\\Backup/);

fetchCalls.length = 0;
revealBackupResponse = { status: 404, payload: { ok: false, error: { code: 'archive-missing', message: 'archive zip not downloaded yet' } } };
assert.equal(await revealBackupArchive('session-main-new'), null);
assert.equal(fetchCalls.length, 1);
assert.equal(store.state.revealingBackup, null);
assert.equal(store.state.toast.tone, 'error');
assert.match(store.state.toast.message, /无法打开备份归档所在位置.*archive zip not downloaded yet/);

// Undo uses the same renderer-only refresh as dsh-desktop-power-menu:
// window.location.reload(). This discards every stale in-flight renderer
// request and remounts the manager against the fresh host list.
assert.equal(reloadCalls, 1, 'successful Undo reloads the renderer once using the power-menu protocol');
assert.equal(fetchCalls.filter((call) => call.url.endsWith('/list')).length, 0, 'successful Undo reloads instead of reusing the in-page list state');
assert.equal(store.state.busy, null);
fetchCalls.length = 0;
reloadError = new Error('reload blocked');
await runUndo('session-held', true);
assert.equal(reloadCalls, 2, 'fallback path was reached through the same reload call');
assert.equal(fetchCalls[0].url, '/api/session-manager-enhanced/undo');
assert.equal(fetchCalls[fetchCalls.length - 1].url, '/api/session-manager-enhanced/list', 'if renderer reload throws, the existing forced list refresh still runs');
assert.match(store.state.toast.message, /自动刷新页面失败/, 'fallback tells the user the automatic page refresh failed');
reloadError = null;

fetchCalls.length = 0;
undoResponse = { status: 409, payload: { ok: false, error: { code: 'session-held', message: 'still held' } } };
await runUndo('session-held', true);
assert.equal(store.state.toast.tone, 'error');
assert.match(store.state.toast.message, /占用中/);
assert.equal(fetchCalls.length, 1, 'failed combined undo refreshes nothing and does not claim success');
assert.equal(store.state.busy, null);

// Sync status lists main sessions that exist in the backup but not locally,
// with their human-readable title, owning workspace, workspace folder and time.
const { SyncTab } = hooks;
assert.equal(typeof SyncTab, 'function');
hooks.syncLocale('zh');
const pendingRows = [
  {
    id: 'session-main-new', title: '编写 Vibe 项目计划', workspaceTitle: 'Vibe Coding',
    workspacePath: 'D:\\Work\\Vibe Coding', archived: false, updatedAt: '2027-01-01T04:00:00.000Z',
  },
  {
    id: 'session-main-old', title: '归档整理', workspaceTitle: 'DeepSeek Harness',
    workspacePath: 'D:\\Work\\Harness', archived: true, updatedAt: '2026-12-31T03:30:00.000Z',
  },
];
const syncBase = {
  configured: true,
  config: { provider: 'onedrive', syncPreferences: true, branch: 'main', localDir: 'D:\\Backup' },
  locked: false,
  index: { sessions: 3, updatedAt: '2027-01-01T05:00:00.000Z' },
  state: {
    lastBackup: '2027-01-01T05:00:00.000Z', lastRestore: null, pendingPush: false,
    deleted: 3, pendingDeletions: pendingRows,
  },
  repo: { provider: 'onedrive', initialized: true, localDir: 'D:\\Backup', root: 'D:\\OneDrive' },
  oneDrive: { roots: ['D:\\OneDrive'], currentRoot: 'D:\\OneDrive', suggestedDir: 'D:\\OneDrive\\dsh-sync' },
  preferences: null,
};
store.state = { ...initialState, sync: syncBase, syncLoading: false, syncError: null, workspaces: [], cache: null };
const syncView = SyncTab();
const syncViewText = collectText(syncView);
assert.match(syncViewText, /备份中存在但本地不存在的主会话（待确认）：2/, 'pending list has a clear section title and visible main-session count');
for (const label of ['会话名称', '所属工作区', '工作区目录', '上次修改时间', '操作']) assert.ok(syncViewText.includes(label), 'pending list shows column ' + label);
for (const row of pendingRows) {
  for (const value of [row.title, row.workspaceTitle, row.workspacePath, row.id, hooks.formatTimestamp(row.updatedAt)]) {
    assert.ok(syncViewText.includes(value), 'pending rows include ' + value);
  }
}
assert.match(syncViewText, /已归档/, 'archived main sessions remain identifiable');
assert.match(syncViewText, /待确认计数还包含子智能体上下文；此清单只显示主会话。/, 'total-versus-main-session difference is explained when subagent contexts are also pending');
assert.equal(findNodes(syncView, node => node.props && node.props.className === 'dsme-pending-row').length, 2, 'only the two main-session details are rendered in the pending table');
const pendingRevealButtons = findNodes(syncView, node => node.type === 'button' && node.props && String(node.props.className || '').includes('dsme-pending-reveal'));
assert.equal(pendingRevealButtons.length, 2, 'each pending main session has its own reveal-location button');
for (const button of pendingRevealButtons) {
  assert.match(collectText(button), /打开文件所在位置/);
  assert.match(button.props.title, /备份归档文件所在位置/);
  assert.equal(button.props['aria-label'], '打开文件所在位置');
  assert.equal(button.props.disabled, false);
  assert.equal(typeof button.props.onClick, 'function');
}
assert.ok(source.includes("postJson('sync/reveal', { id: id })"), 'pending row button reveals the configured backup archive through the dedicated sync route');
assert.ok(source.includes('grid-template-columns: minmax(190px, 1.15fr) minmax(110px, 0.65fr) minmax(230px, 1.35fr) 146px 158px'), 'pending table provides a dedicated rightmost action column for the full reveal button label');

store.state = {
  ...initialState,
  sync: { ...syncBase, state: { lastBackup: syncBase.state.lastBackup, lastRestore: null, pendingPush: false, deleted: 0, pendingDeletions: [] } },
  syncLoading: false, syncError: null, workspaces: [], cache: null,
};
assert.equal(collectText(SyncTab()).includes('备份中存在但本地不存在的主会话'), false, 'the pending-details table is omitted when nothing is pending');

store.state = { ...initialState };

console.log('client bundle smoke test passed');
