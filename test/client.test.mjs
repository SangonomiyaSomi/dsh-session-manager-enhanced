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

const windowStub = {
  __ModuleLoader__: { load(value) { definition = value; } },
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
};

const sandbox = {
  window: windowStub,
  document: documentStub,
  navigator: { language: 'zh-CN', userAgent: 'Windows NT 10.0' },
  URL: { createObjectURL() { return 'blob:test'; }, revokeObjectURL() {} },
};
sandbox.globalThis = sandbox;
// Expose the pure session-view helpers to this smoke test without changing the
// bundle's public shape. The injected statement only reads factory bindings.
const testableSource = source.replace(
  '    function visibleSessions(state) {',
  '    window.__dsmeTestHooks = { visibleSessions: visibleSessions, sessionMatchesFilters: sessionMatchesFilters, initialState: initialState, store: store, sessionSelectionModel: sessionSelectionModel, selectAllIds: selectAllIds, dependentContextIds: dependentContextIds };\n    function visibleSessions(state) {',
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

const ctx = {
  logger: { warn() {}, debug() {} },
  effect(fn, label) {
    const dispose = fn();
    return typeof dispose === 'function' ? dispose : () => {};
  },
  get() { return undefined; },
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

assert.equal(menus.length, 2);
const sessionMenu = menus.find((menu) => menu.target === 'session');
const workspaceMenu = menus.find((menu) => menu.target === 'workspace');
assert.ok(sessionMenu && workspaceMenu, 'both context menus registered');

const sessionActions = sessionMenu.resolve({ sessionId: 'abc', displayTitle: 'Demo' });
assert.equal(Array.from(sessionActions, (action) => action.id).join(','), 'dsme.merge,dsme.move,dsme.backup,dsme.delete');
for (const action of Array.from(sessionActions)) assert.equal(typeof action.run, 'function');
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

assert.equal(sessionMenu.resolve({}).length, 0);
assert.equal(workspaceMenu.resolve({}).length, 0);

// Subagent contexts are hidden by default so they cannot crowd ordinary
// sessions; the explicit toolbar switch reveals them with their owners.
const hooks = windowStub.__dsmeTestHooks;
assert.ok(hooks, 'session-view hooks available');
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

// Context menu: an orphan gets an enabled delete action; a child whose parent
// still exists keeps an explanatory disabled entry; ordinary roots keep all
// existing actions.
store.state = { ...selectState };
const orphanMenu = Array.from(sessionMenu.resolve({ sessionId: selOrphanChild }));
assert.deepEqual(orphanMenu.map((action) => action.id), ['dsme.backup', 'dsme.delete']);
const orphanDelete = orphanMenu.find((action) => action.id === 'dsme.delete');
assert.equal(orphanDelete.disabled, false, 'orphan subagent context is manually deletable from its context menu');
assert.equal(orphanDelete.danger, true);
orphanDelete.run();
assert.equal(store.state.dialog.kind, 'delete');
assert.deepEqual(Array.from(store.state.dialog.ids), [selOrphanChild]);
store.state = { ...selectState };
const liveChildMenu = Array.from(sessionMenu.resolve({ sessionId: selLiveChild }));
assert.deepEqual(liveChildMenu.map((action) => action.id), ['dsme.backup', 'dsme.delete']);
assert.equal(liveChildMenu.find((action) => action.id === 'dsme.delete').disabled, true, 'a child whose parent still exists is not deleted alone');
assert.match(liveChildMenu.find((action) => action.id === 'dsme.delete').label, /父会话/);
const parentMenu = Array.from(sessionMenu.resolve({ sessionId: selParent }));
assert.deepEqual(parentMenu.map((action) => action.id), ['dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.delete']);
assert.equal(parentMenu.find((action) => action.id === 'dsme.delete').disabled, false);
const runningChildMenu = Array.from(sessionMenu.resolve({ sessionId: selRunningChild }));
assert.equal(runningChildMenu.find((action) => action.id === 'dsme.delete').disabled, true, 'running child is never deletable');
store.state = { ...initialState };

console.log('client bundle smoke test passed');
