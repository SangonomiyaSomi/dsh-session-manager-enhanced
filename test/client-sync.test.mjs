import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

// A dependency-free renderer for the tiny functional subset the client uses
// (createElement, useState, useEffect, function components). It lets the sync
// tab be exercised as a real stateful tree without a browser or React install.
function createMiniReact() {
  const instances = new Map()
  let current = null
  let hookIndex = 0
  const pendingEffects = []
  let scheduled = false
  let hostRoots = []
  const rootState = { tree: [] }

  function scheduleRender() {
    if (scheduled) return
    scheduled = true
    Promise.resolve().then(function () {
      scheduled = false
      renderRoot()
    })
  }

  const React = {
    createElement(type, props) {
      const children = Array.prototype.slice.call(arguments, 2)
      const nextProps = Object.assign({}, props || {})
      if (children.length === 1) nextProps.children = children[0]
      else if (children.length > 1) nextProps.children = children
      return { __element: true, type: type, props: nextProps }
    },
    Fragment: 'Fragment',
    useState(initial) {
      const instance = current
      const index = hookIndex++
      if (!(index in instance.hooks)) instance.hooks[index] = typeof initial === 'function' ? initial() : initial
      const setState = function (value) {
        const previous = instance.hooks[index]
        instance.hooks[index] = typeof value === 'function' ? value(previous) : value
        scheduleRender()
      }
      return [instance.hooks[index], setState]
    },
    useEffect(fn, deps) {
      const instance = current
      const index = hookIndex++
      instance.pendingEffects.push({ index: index, fn: fn, deps: deps })
    },
  }

  function renderNode(node, path) {
    if (node === null || node === undefined || node === false || node === true) return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) {
      const out = []
      node.forEach(function (child, index) {
        const rendered = renderNode(child, path + '.' + index)
        if (rendered === null || rendered === undefined) return
        if (Array.isArray(rendered)) out.push(...rendered)
        else out.push(rendered)
      })
      return out
    }
    if (typeof node !== 'object' || !node.__element) return null
    const type = node.type
    if (type === React.Fragment) return renderNode(node.props.children, path + '.f')
    if (typeof type === 'function') {
      let instance = instances.get(path)
      if (!instance || instance.type !== type) {
        instance = { type: type, hooks: [], pendingEffects: [] }
        instances.set(path, instance)
      }
      const previous = current
      const previousIndex = hookIndex
      current = instance
      hookIndex = 0
      instance.pendingEffects = []
      let output
      try {
        output = type(node.props)
      } finally {
        current = previous
        hookIndex = previousIndex
      }
      for (const effect of instance.pendingEffects) pendingEffects.push({ instance: instance, index: effect.index, fn: effect.fn, deps: effect.deps })
      return renderNode(output, path + '.r')
    }
    if (typeof type === 'string') {
      const props = node.props || {}
      const rawChildren = props.children === undefined ? [] : (Array.isArray(props.children) ? props.children : [props.children])
      const renderedChildren = []
      rawChildren.forEach(function (child, index) {
        const rendered = renderNode(child, path + '.c' + index)
        if (rendered === null || rendered === undefined) return
        if (Array.isArray(rendered)) renderedChildren.push(...rendered)
        else renderedChildren.push(rendered)
      })
      return { tag: type, props: props, children: renderedChildren }
    }
    return null
  }

  function renderRoot() {
    pendingEffects.length = 0
    const renderedRoots = []
    for (const root of hostRoots) {
      const rendered = renderNode(root(), 'root' + renderedRoots.length)
      if (Array.isArray(rendered)) renderedRoots.push(...rendered)
      else if (rendered !== null && rendered !== undefined) renderedRoots.push(rendered)
    }
    rootState.tree = renderedRoots
    const effects = pendingEffects.slice()
    pendingEffects.length = 0
    for (const effect of effects) {
      const previous = effect.instance.hooks[effect.index]
      const changed = !previous || !effect.deps || !previous.deps || effect.deps.length !== previous.deps.length ||
        effect.deps.some(function (value, index) { return !Object.is(value, previous.deps[index]) })
      if (!changed) continue
      if (previous && typeof previous.cleanup === 'function') previous.cleanup()
      const cleanup = effect.fn()
      effect.instance.hooks[effect.index] = { deps: effect.deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
    }
  }

  return {
    React,
    roots: rootState,
    setRoots(factories) { hostRoots = factories; },
    render: renderRoot,
  }
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && node.children) return node.children.map(textOf).join('')
  return ''
}

function allNodes(tree, predicate, out = []) {
  if (!tree) return out
  if (Array.isArray(tree)) {
    for (const item of tree) allNodes(item, predicate, out)
    return out
  }
  if (typeof tree !== 'object') return out
  if (predicate(tree)) out.push(tree)
  for (const child of tree.children || []) allNodes(child, predicate, out)
  return out
}

test('client sync page: switch to OneDrive, browse a folder, test, save and validate', async () => {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const mini = createMiniReact()
  const effects = []
  const styleElements = []
  const listeners = { keydown: new Set() }
  const documentStub = {
    getElementById() { return null },
    createElement(tag) { return { tag, id: '', textContent: '', style: {}, setAttribute(name, value) { this[name] = value } } },
    head: { appendChild(element) { styleElements.push(element) } },
    body: { appendChild() {}, removeChild() {} },
  }
  const windowStub = {
    __ModuleLoader__: { load(definition) { windowStub.definition = definition } },
    localStorage: { length: 0, key() { return null }, getItem() { return null }, setItem() {}, removeItem() {} },
    addEventListener(type, fn) { if (listeners[type]) listeners[type].add(fn) },
    removeEventListener(type, fn) { if (listeners[type]) listeners[type].delete(fn) },
    setTimeout() { return 1 },
    clearTimeout() {},
  }
  const calls = []
  let folderRequests = []
  let saveBodies = []
  const oneDriveRoot = 'D:\\OneDrive'
  const suggested = 'D:\\OneDrive\\DSH-Session-Sync'
  const chosen = 'D:\\OneDrive\\Projects\\DSH Sync'
  const folderPayloads = {
    [oneDriveRoot]: {
      ok: true, roots: [oneDriveRoot], suggestedDir: suggested, root: oneDriveRoot, path: oneDriveRoot, relative: '', parent: null,
      folders: [{ name: 'DSH-Session-Sync', path: suggested }, { name: 'Projects', path: 'D:\\OneDrive\\Projects' }],
    },
    'D:\\OneDrive\\Projects': {
      ok: true, roots: [oneDriveRoot], suggestedDir: suggested, root: oneDriveRoot, path: 'D:\\OneDrive\\Projects', relative: 'Projects', parent: oneDriveRoot,
      folders: [{ name: 'DSH Sync', path: chosen }],
    },
    [chosen]: {
      ok: true, roots: [oneDriveRoot], suggestedDir: suggested, root: oneDriveRoot, path: chosen, relative: 'Projects\\DSH Sync', parent: 'D:\\OneDrive\\Projects',
      folders: [],
    },
  }
  let statusPayload = {
    ok: true, config: null, configured: false, locked: false, index: null, state: null, repo: null,
    oneDrive: { roots: [oneDriveRoot], suggestedDir: suggested, currentRoot: null },
  }
  function reply(payload, ok = true) {
    return { ok, status: ok ? 200 : 500, async text() { return JSON.stringify(payload) } }
  }
  const fetchStub = async function (url, init) {
    const path = String(url).slice('/api/session-manager-enhanced/'.length)
    let body = {}
    try { body = init && init.body ? JSON.parse(init.body) : {} } catch { body = {} }
    calls.push({ path, body })
    if (path === 'list') return reply({ ok: true, sessions: [], workspaces: [{ id: 'ws-local', title: '本地工作区', path: 'D:\\Work', sessionCount: 0 }], version: '0.2.4', archivedSessionIds: [], cache: null })
    if (path === 'sync/status') return reply(statusPayload)
    if (path === 'sync/onedrive/folders') {
      const requested = body.path || oneDriveRoot
      folderRequests.push(body.path === undefined ? null : body.path)
      const payload = folderPayloads[requested]
      if (!payload) return reply({ ok: false, error: { code: 'onedrive-folder-missing', message: 'The folder does not exist yet: ' + requested } }, false)
      return reply(payload)
    }
    if (path === 'sync/test') {
      const config = body.config || {}
      return reply({ ok: true, result: { ok: true, provider: config.provider, localDir: config.localDir, root: oneDriveRoot, exists: true, writable: true, initialized: false, remoteSessions: 0, updatedAt: null } })
    }
    if (path === 'sync/save') {
      saveBodies.push(body)
      const config = Object.assign({ branch: 'main', authMode: 'credential', deleteMode: 'keep', autoBackup: true, autoRestore: true, scope: 'all', workspacePaths: [], includeAttachments: true, fallbackWorkspacePath: '', restoreDeleted: false, remoteUrl: '' }, body.config)
      statusPayload = {
        ok: true, config, configured: true, locked: false,
        index: { updatedAt: null, sessions: 0 },
        state: { lastBackup: null, lastRestore: null, pendingPush: false, deleted: 0 },
        repo: { provider: 'onedrive', localDir: config.localDir, root: oneDriveRoot, exists: false, initialized: false },
        oneDrive: { roots: [oneDriveRoot], suggestedDir: suggested, currentRoot: oneDriveRoot },
      }
      return reply(statusPayload)
    }
    return reply({ ok: false, error: { code: 'not-found', message: 'Unexpected route: ' + path } }, false)
  }
  const sandbox = {
    window: windowStub,
    document: documentStub,
    navigator: { language: 'zh-CN', userAgent: 'Windows NT 10.0' },
    fetch: fetchStub,
    console,
    setTimeout,
    clearTimeout,
  }
  sandbox.globalThis = sandbox
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
  const registered = new Map()
  const ctx = {
    logger: { warn() {}, debug() {} },
    effect(fn) { const dispose = fn(); effects.push(dispose) },
    get() { return undefined },
    slots: {
      inject(name, factory) { factory() },
      register(spec, component) { registered.set(spec.name, component); return () => {} },
    },
    contextMenus: { register() { return () => {} } },
  }
  const plugin = windowStub.definition.factory((name) => {
    if (name === 'react') return mini.React
    if (name === 'react-dom') return { createPortal: (node) => node }
    throw new Error('unexpected require: ' + name)
  })
  plugin.apply(ctx)
  assert.ok(registered.has('main') && registered.has('shell.overlay'))
  const Main = registered.get('main')
  const Overlay = registered.get('shell.overlay')
  mini.setRoots([() => mini.React.createElement(Main, null), () => mini.React.createElement(Overlay, null)])
  mini.render()
  const flush = async function () { for (let i = 0; i < 10; i += 1) await new Promise(resolve => setImmediate(resolve)) }
  await flush()
  const tree = () => mini.roots.tree
  const nodes = (predicate) => allNodes(tree(), predicate)
  const button = (text) => nodes(node => node.tag === 'button' && textOf(node).includes(text))[0]
  const click = async (node) => { assert.ok(node, 'clickable node exists'); node.props.onClick(); await flush() }

  // Open the sync tab and wait for the initial status round-trip.
  await click(button('同步'))
  assert.ok(calls.some(call => call.path === 'sync/status'))
  let radios = nodes(node => node.tag === 'input' && node.props.type === 'radio' && node.props.name === 'dsme-sync-provider')
  assert.equal(radios.length, 2)
  assert.equal(radios[0].props.checked, true, 'Git is the default provider')
  assert.equal(radios[1].props.checked, false)
  assert.ok(nodes(node => node.tag === 'input' && String(node.props.placeholder || '').startsWith('https://github.com/')).length === 1, 'Git fields are shown initially')
  assert.equal(nodes(node => node.tag === 'input' && node.props['aria-label'] === 'OneDrive 仓库文件夹路径').length, 0)

  // Switch the sync method to OneDrive: Git-only fields disappear and the
  // suggested folder inside the detected OneDrive root is prefilled.
  radios[1].props.onChange()
  await flush()
  radios = nodes(node => node.tag === 'input' && node.props.type === 'radio' && node.props.name === 'dsme-sync-provider')
  assert.equal(radios[1].props.checked, true)
  assert.equal(nodes(node => node.tag === 'input' && String(node.props.placeholder || '').startsWith('https://github.com/')).length, 0, 'Git-only fields are hidden')
  assert.equal(nodes(node => node.tag === 'input' && node.props.type === 'password').length, 0)
  let pathInput = nodes(node => node.tag === 'input' && node.props['aria-label'] === 'OneDrive 仓库文件夹路径')[0]
  assert.equal(pathInput.props.value, suggested)
  assert.equal(nodes(node => node.tag === 'select' && node.props.value === 'D:\\Work').length, 1, 'a local workspace is preselected as fallback')
  const pageText = () => textOf(tree())
  assert.match(pageText(), /检测到的 OneDrive 文件夹：D:\\OneDrive/)
  assert.match(pageText(), /等待 OneDrive 显示已同步/)

  // Browse: the suggested folder does not exist yet, so the picker falls back
  // to the OneDrive root and tells the user why.
  folderRequests = []
  await click(button('浏览 OneDrive 文件夹…'))
  assert.deepEqual(folderRequests, [suggested, null])
  let dialogs = nodes(node => node.props && node.props.role === 'dialog')
  assert.equal(dialogs.length, 1)
  assert.match(textOf(dialogs[0]), /选择 OneDrive 仓库文件夹/)
  assert.match(textOf(dialogs[0]), /D:\\OneDrive/)
  assert.ok(nodes(node => node.tag === 'button' && node.props.className === 'dsme-folder').some(node => textOf(node) === 'Projects'))
  assert.equal(button('选择当前文件夹').props.disabled, true, 'the OneDrive root itself cannot be selected')
  assert.match(textOf(nodes(node => node.props && node.props.className === 'dsme-toast-wrap')[0]), /该文件夹尚不存在/)

  // Navigate into a subfolder, then select it.
  await click(nodes(node => node.tag === 'button' && node.props.className === 'dsme-folder' && textOf(node) === 'Projects')[0])
  assert.equal(folderRequests[folderRequests.length - 1], 'D:\\OneDrive\\Projects')
  dialogs = nodes(node => node.props && node.props.role === 'dialog')
  assert.match(textOf(dialogs[0]), /DSH Sync/)
  assert.equal(button('↑ 上一级').props.disabled, false)
  await click(nodes(node => node.tag === 'button' && node.props.className === 'dsme-folder' && textOf(node) === 'DSH Sync')[0])
  assert.equal(folderRequests[folderRequests.length - 1], chosen)
  dialogs = nodes(node => node.props && node.props.role === 'dialog')
  assert.match(textOf(dialogs[0]), /此文件夹内没有子文件夹/)
  assert.equal(button('选择当前文件夹').props.disabled, false)
  await click(button('选择当前文件夹'))
  assert.equal(nodes(node => node.props && node.props.role === 'dialog').length, 0, 'picker closes after selection')
  pathInput = nodes(node => node.tag === 'input' && node.props['aria-label'] === 'OneDrive 仓库文件夹路径')[0]
  assert.equal(pathInput.props.value, chosen)

  // Test connection posts the OneDrive configuration and shows OneDrive-specific feedback.
  await click(button('测试连接'))
  const testCall = calls.filter(call => call.path === 'sync/test').pop()
  assert.ok(testCall, 'test route called without Git fields')
  assert.equal(testCall.body.config.provider, 'onedrive')
  assert.equal(testCall.body.config.localDir, chosen)
  assert.match(pageText(), /OneDrive 文件夹可用/)
  assert.match(pageText(), /还没有备份索引/)

  // Save posts provider=onedrive without a token and renders the OneDrive status rows.
  await click(button('保存配置'))
  assert.equal(saveBodies.length, 1)
  assert.equal(saveBodies[0].config.provider, 'onedrive')
  assert.equal(saveBodies[0].config.localDir, chosen)
  assert.equal(saveBodies[0].config.fallbackWorkspacePath, 'D:\\Work')
  assert.equal(saveBodies[0].token, undefined)
  assert.match(pageText(), /同步方式：OneDrive/)
  assert.match(pageText(), /OneDrive 仓库文件夹：D:\\OneDrive\\Projects\\DSH Sync/)
  assert.match(pageText(), /备份索引：尚无备份/)
  assert.match(pageText(), /dsh-sync\/index\.json/)
  assert.equal(button('立即备份').props.disabled, false)
  assert.equal(button('立即还原').props.disabled, false)

  // The OneDrive root itself is rejected in the page before any request is sent.
  const savesBefore = saveBodies.length
  pathInput = nodes(node => node.tag === 'input' && node.props['aria-label'] === 'OneDrive 仓库文件夹路径')[0]
  pathInput.props.onChange({ target: { value: oneDriveRoot } })
  await flush()
  await click(button('保存配置'))
  assert.equal(saveBodies.length, savesBefore, 'invalid root is not saved')
  const toast = nodes(node => node.props && node.props.className === 'dsme-toast error')[0] || nodes(node => node.props && String(node.props.className || '').includes('dsme-toast'))[0]
  assert.ok(toast, 'validation toast is shown')
  assert.match(textOf(toast), /专用子文件夹/)
})
