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
  '    window.__dsmeTestHooks = { visibleSessions: visibleSessions, sessionMatchesFilters: sessionMatchesFilters, initialState: initialState };\n    function visibleSessions(state) {',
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
const mergeButton = source.indexOf("openDialog({ kind: 'merge', ids: actionable.slice() })", toolbarActions);
const moveButton = source.indexOf("openDialog({ kind: 'move', ids: actionable.slice() })", toolbarActions);
assert.ok(mergeButton > toolbarActions && moveButton > mergeButton, '合并到 sits left of 移动');
assert.ok(source.indexOf("L('合并到', 'Merge into'))", toolbarActions) < source.indexOf("L('移动', 'Move'))", toolbarActions), 'labels in expected order');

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

console.log('client bundle smoke test passed');
