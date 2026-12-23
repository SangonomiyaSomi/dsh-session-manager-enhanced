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
vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' });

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

console.log('client bundle smoke test passed');
