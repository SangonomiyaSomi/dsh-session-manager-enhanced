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
const fetchCalls = [];
let stopResponse = { status: 200, payload: { ok: true, results: [] } };
sandbox.fetch = async function (url, init) {
  const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : null;
  fetchCalls.push({ url: String(url), body });
  let payload;
  let status = 200;
  if (String(url).endsWith('/stop')) {
    status = stopResponse.status;
    payload = stopResponse.payload;
  } else if (String(url).endsWith('/list')) {
    payload = { ok: true, version: 'test', sessions: [], workspaces: [], archivedSessionIds: [], cache: null };
  } else {
    throw new Error('unexpected fetch: ' + url);
  }
  return { ok: status >= 200 && status < 300, status, async text() { return JSON.stringify(payload); } };
};
// Expose the pure session-view helpers to this smoke test without changing the
// bundle's public shape. The injected statement only reads factory bindings.
const testableSource = source.replace(
  '    function visibleSessions(state) {',
  '    window.__dsmeTestHooks = { visibleSessions: visibleSessions, sessionMatchesFilters: sessionMatchesFilters, initialState: initialState, store: store, sessionSelectionModel: sessionSelectionModel, selectAllIds: selectAllIds, dependentContextIds: dependentContextIds, canStopSession: canStopSession, stopSessions: stopSessions, StopDialog: StopDialog };\n    function visibleSessions(state) {',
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

// ---------------------------------------------------------------------------
// v0.4.5: manually stop a running session. Only ordinary running rows get the
// action; the menu opens a second-confirmation dialog which stays disabled
// until the explicit acknowledgement checkbox is ticked.
// ---------------------------------------------------------------------------
const { canStopSession, stopSessions, StopDialog } = hooks;
assert.equal(canStopSession(selectionFixtures.find((session) => session.id === selRunningRoot)), true, 'ordinary running session can be stopped');
assert.equal(canStopSession(selectionFixtures.find((session) => session.id === selParent)), false, 'idle session has no stop action');
assert.equal(canStopSession(selectionFixtures.find((session) => session.id === selRunningChild)), false, 'subagent context follows its parent and cannot be stopped separately');
assert.equal(canStopSession({ id: 'side-running', origin: 'side', subagent: false, running: true }), false, 'side context follows its parent and cannot be stopped separately');
assert.equal(canStopSession(null), false);

store.state = { ...selectState };
const runningRootMenu = Array.from(sessionMenu.resolve({ sessionId: selRunningRoot }));
assert.deepEqual(runningRootMenu.map((action) => action.id), ['dsme.stop', 'dsme.merge', 'dsme.move', 'dsme.backup', 'dsme.delete'], 'running ordinary row exposes stop before the blocked actions');
const stopAction = runningRootMenu.find((action) => action.id === 'dsme.stop');
assert.equal(stopAction.danger, true);
assert.equal(typeof stopAction.run, 'function');
assert.equal(runningChildMenu.some((action) => action.id === 'dsme.stop'), false, 'running subagent menu has no independent stop action');
assert.equal(parentMenu.some((action) => action.id === 'dsme.stop'), false, 'idle menu does not offer stop');
stopAction.run();
assert.equal(store.state.dialog.kind, 'stop');
assert.deepEqual(Array.from(store.state.dialog.ids), [selRunningRoot]);

const stopDialog = StopDialog({ ids: [selRunningRoot] });
assert.match(stopDialog.props.title, /再次确认/);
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
assert.match(stopText, /没有智能体正在为这个会话运行/, 'dialog warns to ensure no agent is running');
assert.match(stopText, /丢弃尚未处理的排队输入/, 'dialog explains queued input is discarded');
assert.match(stopText, /外部副作用无法撤销/, 'dialog warns about irreversible external side effects');
assert.match(collectText(stopConfirm.children), /确认停止会话/, 'final button carries an explicit confirm label');
const ackBoxes = findNodes(stopDialog.children, (node) => node.type === 'input' && node.props && node.props.type === 'checkbox');
assert.equal(ackBoxes.length, 1, 'dialog has one acknowledgement checkbox');
assert.equal(ackBoxes[0].props.checked, false, 'acknowledgement starts unticked');
assert.equal(typeof ackBoxes[0].props.onChange, 'function');
assert.ok(source.includes('disabled: !acknowledged'), 'confirm button is gated by the acknowledgement state');
assert.ok(source.includes("setAcknowledged(event.target.checked)"), 'checkbox updates acknowledgement only from an explicit click');
assert.ok(source.includes("openDialog({ kind: 'stop', ids: [session.id] })"), 'row Stop button opens the confirmation dialog');
assert.ok(source.includes("canStopSession(session)"), 'row gates the Stop button with the ordinary-running rule');
assert.ok(source.includes("postJson('stop', { ids: ids, confirm: true })"), 'client sends explicit confirmation to the host');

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
assert.match(store.state.toast.message, /释放写入句柄/, 'success reports that the write holder was released');
assert.equal(store.state.toast.tone, 'info');
assert.equal(store.state.busy, null);

stopResponse = {
  status: 200,
  payload: { ok: true, results: [{ id: selRunningRoot, ok: true, value: { sessionId: selRunningRoot, stopped: true, wasRunning: true, released: false, warnings: ['not released'] } }] },
};
assert.equal(await stopSessions([selRunningRoot]), false, 'unreleased writer is reported as partial failure');
assert.equal(store.state.toast.tone, 'warn');
assert.match(store.state.toast.message, /写入句柄未在等待时间内释放/);

fetchCalls.length = 0;
stopResponse = { status: 409, payload: { ok: false, error: { code: 'stop-timeout', message: 'session still running' } } };
assert.equal(await stopSessions([selRunningRoot]), false, 'host refusal is reported as failure');
assert.equal(fetchCalls.length, 1, 'failed stop does not pretend to refresh');
assert.equal(store.state.toast.tone, 'error');
assert.match(store.state.toast.message, /停止失败: session still running/);
assert.equal(store.state.busy, null);
store.state = { ...initialState };

console.log('client bundle smoke test passed');
