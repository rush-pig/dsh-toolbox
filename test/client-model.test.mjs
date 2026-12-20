/**
 * Client model / lightweight view tests for the toolbox panel: the Stow tools
 * tab (formerly the whole panel) and the integrated Disable tools tab.
 *
 * client/index.js is a CommonJS-style module body, not an ES module, so it is
 * loaded here with `new Function` and a fake `require("react")`. The fake has
 * a minimal hooks runtime so the real panel components can be mounted against
 * stubbed fetch (including optimistic toggles and write-back queues). The
 * test-only suffix exposes pure functions and components; production exports
 * are untouched.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const clientPath = join(root, 'client', 'index.js')

/**
 * Tiny React-compatible hooks runtime for tests only. It implements exactly the
 * APIs the client module uses (createElement, memo, useState, useReducer,
 * useRef, useEffect, useCallback, useMemo), keeps component instances across
 * renders and lets tests click recorded elements, flush effects and settle
 * stubbed fetch promises. No browser and no real React are involved.
 */
function createHookRuntime() {
  const runtime = {
    instances: new Map(),
    tree: null,
    dirty: false,
    currentInstance: null,
    renderedInstances: [],
    rootElement: null,
    fetchCalls: [],
    fetchHandler: null,
    timers: new Map(),
    timerSeq: 0,
  }

  const scheduleRender = () => { runtime.dirty = true }

  function nextHook(init) {
    const inst = runtime.currentInstance
    if (inst === null) throw new Error('hook called outside of render')
    const index = inst.cursor++
    if (index >= inst.hooks.length) inst.hooks.push(init())
    return inst.hooks[index]
  }

  function depsChanged(prev, next) {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    for (let index = 0; index < prev.length; index += 1) {
      if (!Object.is(prev[index], next[index])) return true
    }
    return false
  }

  function shallowEqual(left, right) {
    if (left === right) return true
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && Object.is(left[key], right[key]))
  }

  const react = {
    createElement(type, props, ...children) {
      const nextProps = { ...(props ?? {}) }
      if (children.length === 1) nextProps.children = children[0]
      else if (children.length > 1) nextProps.children = children
      return { type, props: nextProps }
    },
    memo(component) {
      const memoized = (props) => component(props)
      memoized.__tbxMemo = true
      return memoized
    },
    useState(initial) {
      const hook = nextHook(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      const setState = (action) => {
        const next = typeof action === 'function' ? action(hook.value) : action
        if (Object.is(next, hook.value)) return
        hook.value = next
        scheduleRender()
      }
      return [hook.value, setState]
    },
    useReducer(reducer, initialArg, init) {
      const hook = nextHook(() => ({ value: typeof init === 'function' ? init(initialArg) : initialArg }))
      const dispatch = (action) => {
        const next = reducer(hook.value, action)
        if (Object.is(next, hook.value)) return
        hook.value = next
        scheduleRender()
      }
      return [hook.value, dispatch]
    },
    useRef(initial) {
      return nextHook(() => ({ current: initial }))
    },
    useEffect(effect, deps) {
      const hook = nextHook(() => ({ kind: 'effect', effect: null, deps: undefined, mounted: false, pending: false, cleanup: undefined }))
      const changed = hook.mounted !== true || depsChanged(hook.deps, deps)
      hook.effect = effect
      hook.mounted = true
      if (changed) {
        hook.pending = true
        hook.deps = deps
      }
    },
    useCallback(fn, deps) {
      const hook = nextHook(() => ({ value: fn, deps: undefined, mounted: false }))
      if (hook.mounted !== true || depsChanged(hook.deps, deps)) {
        hook.value = fn
        hook.deps = deps
        hook.mounted = true
      }
      return hook.value
    },
    useMemo(factory, deps) {
      const hook = nextHook(() => ({ value: undefined, deps: undefined, mounted: false }))
      if (hook.mounted !== true || depsChanged(hook.deps, deps)) {
        hook.value = factory()
        hook.deps = deps
        hook.mounted = true
      }
      return hook.value
    },
  }

  function renderNode(node, path) {
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${path}[${index}]`))
    if (node === null || node === undefined || typeof node === 'boolean') return node
    if (typeof node !== 'object') return node
    const type = node.type
    if (typeof type === 'function') {
      let inst = runtime.instances.get(path)
      if (inst === undefined) {
        inst = { hooks: [], cursor: 0 }
        runtime.instances.set(path, inst)
      }
      // Fake React.memo: skip the render when every prop is Object.is-equal
      // (covers the locale test: a fresh t closure must invalidate ToolRow).
      if (type.__tbxMemo === true && inst.mounted === true && inst.memoTree !== undefined && shallowEqual(inst.lastProps, node.props)) {
        return inst.memoTree
      }
      inst.cursor = 0
      runtime.renderedInstances.push(inst)
      const previous = runtime.currentInstance
      runtime.currentInstance = inst
      let output
      try {
        output = type(node.props)
      } finally {
        runtime.currentInstance = previous
      }
      const rendered = renderNode(output, `${path}/r`)
      if (type.__tbxMemo === true) {
        inst.lastProps = node.props
        inst.memoTree = rendered
        inst.mounted = true
      }
      return rendered
    }
    if (typeof type === 'string') {
      const props = { ...node.props }
      if (props.children !== undefined) props.children = renderNode(props.children, `${path}/h`)
      return { type, props }
    }
    return node
  }

  runtime.flush = () => {
    let guard = 0
    while (runtime.dirty) {
      guard += 1
      if (guard > 100) throw new Error('hook runtime: too many consecutive renders')
      runtime.dirty = false
      runtime.renderedInstances = []
      runtime.tree = renderNode(runtime.rootElement, 'root')
      const pending = []
      for (const inst of runtime.renderedInstances) {
        for (const hook of inst.hooks) {
          if (hook !== null && typeof hook === 'object' && hook.kind === 'effect' && hook.pending === true) pending.push(hook)
        }
      }
      for (const hook of pending) {
        hook.pending = false
        if (typeof hook.cleanup === 'function') hook.cleanup()
        const cleanup = hook.effect()
        hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined
      }
    }
    return runtime.tree
  }

  runtime.reset = () => {
    runtime.instances.clear()
    runtime.tree = null
    runtime.dirty = false
    runtime.currentInstance = null
    runtime.renderedInstances = []
    runtime.rootElement = null
    runtime.fetchCalls = []
    runtime.timers.clear()
  }

  runtime.mount = (element) => {
    runtime.reset()
    runtime.rootElement = element
    runtime.dirty = true
    return runtime.flush()
  }

  runtime.act = (fn) => {
    fn()
    return runtime.flush()
  }

  runtime.settle = async (rounds = 4) => {
    for (let index = 0; index < rounds; index += 1) {
      runtime.flush()
      await new Promise((resolve) => setImmediate(resolve))
    }
    return runtime.flush()
  }

  runtime.runTimers = () => {
    const pending = [...runtime.timers.values()]
    runtime.timers.clear()
    for (const timer of pending) timer.fn()
    return runtime.flush()
  }

  runtime.react = react
  return runtime
}

function loadClient(runtime) {
  const source = readFileSync(clientPath, 'utf8')
  const require = (id) => {
    if (id === 'react') return runtime.react
    throw new Error(`unexpected require: ${id}`)
  }
  const window = {
    confirm: () => true,
    localStorage: {
      data: new Map(),
      getItem(key) { return this.data.has(key) ? this.data.get(key) : null },
      setItem(key, value) { this.data.set(key, String(value)) },
      removeItem(key) { this.data.delete(key) },
      clear() { this.data.clear() },
    },
  }
  const document = {
    querySelector: () => null,
    createElement: () => ({
      setAttribute() {},
      getAttribute() { return null },
      textContent: '',
      parentNode: null,
    }),
    head: { appendChild() {} },
    documentElement: { appendChild() {} },
  }
  const fakeConsole = { warn() {} }
  const fetch = (...args) => {
    runtime.fetchCalls.push({ path: args[0], init: args[1] })
    if (typeof runtime.fetchHandler !== 'function') throw new Error(`unexpected fetch: ${args[0]}`)
    return runtime.fetchHandler(...args)
  }
  const setTimeout = (fn, ms) => {
    runtime.timerSeq += 1
    runtime.timers.set(runtime.timerSeq, { fn, ms })
    return runtime.timerSeq
  }
  const clearTimeout = (id) => { runtime.timers.delete(id) }
  const suffix = [
    '',
    ';module.exports.__test = { zh, en, interpolate, normalizeConfig, buildConfig, draftFromConfig,',
    '  parseKeep, matchesPattern, validateDraft, isStowedByDraft, setToolVisible, normalizeState,',
    '  normalizeDisableState, normalizeDisabledNames, normalizeDisabledBuckets, cleanDisabledBuckets,',
    '  canonicalDisabledBucketsJson, buildUnifiedPayload, normalizeSavedConfig, presetDisabledNames,',
    '  disabledBucketsOf, isDisabledByDraft, triStateOfDraft, deriveTriStateRows, filterTriStateRows,',
    '  pickDisableScope, disableScopeTools, formatToolChars, setToolTriState, createInitialState, reducer,',
    '  ToolRow, CatalogCard, BasicCard, ToolboxSettingsPanel };',
    'return module.exports;',
    '',
  ].join('\n')
  const factory = new Function('require', 'window', 'document', 'console', 'fetch', 'setTimeout', 'clearTimeout', source + suffix)
  const loaded = factory(require, window, document, fakeConsole, fetch, setTimeout, clearTimeout)
  assert.equal(loaded.name, 'toolbox-client')
  return { ...loaded.__test, apply: loaded.apply, source, runtime, fakeWindow: window }
}

const runtime = createHookRuntime()
const client = loadClient(runtime)
const {
  zh, en, interpolate, normalizeConfig, buildConfig, draftFromConfig, validateDraft,
  isStowedByDraft, setToolVisible, normalizeState, normalizeDisableState, normalizeDisabledNames,
  normalizeDisabledBuckets, cleanDisabledBuckets, canonicalDisabledBucketsJson, buildUnifiedPayload,
  normalizeSavedConfig, presetDisabledNames, disabledBucketsOf, isDisabledByDraft, triStateOfDraft,
  deriveTriStateRows, filterTriStateRows, pickDisableScope, disableScopeTools, formatToolChars, setToolTriState,
  createInitialState, reducer, ToolRow, CatalogCard, BasicCard, ToolboxSettingsPanel,
} = client

const BASE_CONFIG = { enabled: true, mode: 'auto', rules: [], keep: [] }
const RESERVED = ['toolbox_open', 'toolbox_call', 'run_code']
const tool = (name, extra = {}) => ({ name, ...extra })
const CATALOG = [
  tool('alpha'), tool('beta'), tool('docker_info'), tool('docker_ps'), tool('docker_run'),
  tool('other_tool'), tool('toolbox_open'), tool('toolbox_call'), tool('run_code'), tool('weird*name'),
]
const draftOf = (config) => draftFromConfig(normalizeConfig(config))

// ---------------------------------------------------------------------------
// Fixtures / helpers
// ---------------------------------------------------------------------------

const STOW_STATE_URL = '/toolbox-api/state'
const DISABLE_STATE_URL = '/toolbox-api/disable/state'
const CONFIG_URL = '/toolbox-api/config'
const PRESET_STORAGE_KEY = 'dsh-tool-disable:selected-preset'

const jsonResponse = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
})

function collect(node, predicate, found = []) {
  if (Array.isArray(node)) {
    for (const item of node) collect(item, predicate, found)
    return found
  }
  if (node === null || typeof node !== 'object') return found
  if (typeof node.type === 'function') return collect(node.type(node.props), predicate, found)
  if (predicate(node)) found.push(node)
  if (node.props && node.props.children !== undefined) collect(node.props.children, predicate, found)
  return found
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object') return ''
  if (typeof node.type === 'function') return textOf(node.type(node.props))
  return node.props && node.props.children !== undefined ? textOf(node.props.children) : ''
}

const classNameHas = (node, token) => typeof node.props?.className === 'string'
  && node.props.className.split(' ').includes(token)
const tZh = (key, params) => interpolate(zh[key], params)
const tEn = (key, params) => interpolate(en[key], params)

function stowState(overrides = {}) {
  return {
    ok: true,
    config: { enabled: true, mode: 'auto', rules: [], keep: [] },
    catalog: [
      { name: 'alpha', description: 'Alpha raw description', summary: 'Alpha auto summary' },
      { name: 'beta', description: 'Beta description', summary: 'Beta description' },
      { name: 'gamma' },
    ],
    matchedCount: 0,
    warnings: [],
    ...overrides,
  }
}

function disableState(overrides = {}) {
  return {
    ok: true,
    enabled: true,
    presets: [
      {
        id: 'preset-a', name: 'Preset A', description: 'Default agent preset',
        tools: [
          { name: 'alpha', summary: 'Alpha auto summary', description: 'Alpha raw description', chars: 1200, disabled: false },
          { name: 'beta', summary: '', description: 'Beta description', chars: 800, disabled: true },
          { name: 'gamma', summary: '', description: '', chars: 0, disabled: false },
        ],
      },
      {
        id: 'preset-b', name: 'Preset B', description: '',
        tools: [
          { name: 'beta', summary: '', description: 'Beta from preset B', chars: 300, disabled: false },
          { name: 'delta', summary: '', description: 'Delta description', chars: 400, disabled: false },
        ],
      },
    ],
    fallback: {
      tools: [
        { name: 'alpha', summary: '', description: '', chars: 0, disabled: false },
        { name: 'web_search', summary: '', description: 'Search the web', chars: 300, disabled: false },
        { name: 'beta', summary: '', description: 'Beta fallback description', chars: 900, disabled: false },
      ],
      disabled: [],
    },
    buckets: { 'preset-a': ['beta'], 'preset-b': [], '*': [] },
    warnings: ['Host warning one'],
    ...overrides,
  }
}

const draftWithBuckets = (config, buckets) => {
  const draft = draftFromConfig(normalizeConfig(config))
  draft.disabled = normalizeDisabledBuckets(buckets)
  return draft
}

/** Stand-in for the Host: apply a disabled map to a disable state document. */
function applyDisabledToState(state, disabled) {
  const buckets = {}
  for (const key of Object.keys(disabled || {})) buckets[key] = normalizeDisabledNames(disabled[key])
  const next = { ...state, buckets }
  next.presets = state.presets.map((preset) => ({
    ...preset,
    tools: preset.tools.map((item) => ({ ...item, disabled: (buckets[preset.id] || []).includes(item.name) })),
  }))
  next.fallback = {
    ...state.fallback,
    disabled: (buckets['*'] || []).slice(),
    tools: state.fallback.tools.map((item) => ({ ...item, disabled: (buckets['*'] || []).includes(item.name) })),
  }
  return next
}

/** Test-side server implementing the agreed GET/POST contract with in-memory state. */
function createPanelServer(options = {}) {
  const server = {
    stow: options.stow || stowState(),
    disable: options.disable || disableState(),
    calls: [],
    onConfig: typeof options.onConfig === 'function' ? options.onConfig : null,
  }
  server.handler = async (path, init) => {
    const method = init.method
    const body = init.body !== undefined ? JSON.parse(init.body) : undefined
    server.calls.push({ path, method, body, headers: init.headers })
    if (path === STOW_STATE_URL && method === 'GET') return jsonResponse(server.stow)
    if (path === DISABLE_STATE_URL && method === 'GET') return jsonResponse(server.disable)
    if (path === CONFIG_URL && method === 'POST') {
      if (server.onConfig !== null) {
        const custom = server.onConfig(body, server)
        if (custom !== undefined) return custom
      }
      const nextConfig = { enabled: body.enabled, mode: body.mode, rules: body.rules, keep: body.keep }
      server.stow = { ...server.stow, config: nextConfig }
      server.disable = applyDisabledToState(server.disable, body.disabled || {})
      return jsonResponse({ ok: true, config: { ...nextConfig, disabled: server.disable.buckets } })
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  return server
}

const radioGroups = (tree) => collect(tree, (node) => node.props?.role === 'radiogroup')
const radioButtons = (tree) => collect(tree, (node) => node.type === 'button' && node.props.role === 'radio')
const saveButtons = (tree, t = tZh) => collect(tree, (node) => node.type === 'button' && textOf(node) === t('save'))
const refreshButtons = (tree, t = tZh) => collect(tree, (node) => node.type === 'button' && textOf(node) === t('refresh'))
const scopeSelectFor = (tree, t = tZh) => collect(tree, (node) => node.type === 'select' && node.props['aria-label'] === t('scopeLabel'))[0]

function triGroupFor(tree, name, t = tZh) {
  const label = t('triGroupLabel', { name })
  return collect(tree, (node) => node.props?.role === 'radiogroup' && node.props['aria-label'] === label)[0]
}

function triButtonFor(tree, name, label, t = tZh) {
  const group = triGroupFor(tree, name, t)
  return collect(group, (node) => node.type === 'button' && node.props.role === 'radio' && textOf(node) === label)[0]
}

function triChecked(tree, name, t = tZh) {
  const group = triGroupFor(tree, name, t)
  const checked = collect(group, (node) => node.type === 'button' && node.props.role === 'radio' && node.props['aria-checked'] === true)
  assert.equal(checked.length, 1, `expected exactly one checked radio for ${name}`)
  return textOf(checked[0])
}

// ---------------------------------------------------------------------------
// Pure stow model (kept from the earlier rounds)
// ---------------------------------------------------------------------------

test('normalizeConfig + draftFromConfig 保留高级规则的 summary/mode，并规范化空白与 keep', () => {
  const normalized = normalizeConfig({
    enabled: true,
    mode: ' proxy ',
    rules: [
      { match: ' docker_* ', summary: ' Docker 容器管理 ', mode: ' lazy ', extra: 'dropped' },
      { match: ' alpha ', summary: '   ', mode: '' },
    ],
    keep: [' docker_start ', '', 'alpha', 'docker_start'],
  })
  assert.deepEqual(normalized, {
    enabled: true,
    mode: 'proxy',
    rules: [
      { match: 'docker_*', summary: 'Docker 容器管理', mode: 'lazy' },
      { match: 'alpha' },
    ],
    keep: ['docker_start', 'alpha'],
  })
  const draft = draftFromConfig(normalized)
  assert.equal(draft.rules[0].summary, 'Docker 容器管理')
  assert.equal(draft.rules[0].mode, 'lazy')
  assert.equal(typeof draft.rules[0].id, 'number')
  assert.deepEqual(draft.keep, ['docker_start', 'alpha'])
  assert.deepEqual(buildConfig(draft), normalized)
})

test('普通工具：收起追加简单精确规则，再次打开后回到空规则空 keep', () => {
  const draft = draftOf(BASE_CONFIG)
  const hide = setToolVisible(draft, CATALOG, 'alpha', false)
  assert.equal(hide.ok, true)
  assert.equal(hide.changed, true)
  assert.deepEqual(buildConfig(hide.draft), {
    enabled: true, mode: 'auto', rules: [{ match: 'alpha' }], keep: [],
  })
  assert.deepEqual(buildConfig(draft), BASE_CONFIG) // source draft unchanged
  assert.equal(validateDraft(hide.draft).valid, true)

  const show = setToolVisible(hide.draft, CATALOG, 'alpha', true)
  assert.equal(show.ok, true)
  assert.equal(show.changed, true)
  assert.deepEqual(buildConfig(show.draft), BASE_CONFIG)

  const again = setToolVisible(show.draft, CATALOG, 'alpha', true)
  assert.equal(again.changed, false)
  assert.equal(again.draft, show.draft)
  const againHide = setToolVisible(draft, CATALOG, 'alpha', true)
  assert.equal(againHide.changed, false)
  assert.equal(againHide.draft, draft)
})

test('master 关闭只暂停生效：enabled=false 的草稿仍能用 setToolVisible 编辑，三态行仍显示配置意图', () => {
  const disabled = draftOf({ enabled: false, mode: 'lazy', rules: [], keep: [] })
  const hide = setToolVisible(disabled, CATALOG, 'alpha', false)
  assert.equal(hide.changed, true)
  assert.deepEqual(buildConfig(hide.draft), {
    enabled: false, mode: 'lazy', rules: [{ match: 'alpha' }], keep: [],
  })
  const show = setToolVisible(hide.draft, CATALOG, 'alpha', true)
  assert.equal(show.changed, true)
  assert.deepEqual(buildConfig(show.draft), { enabled: false, mode: 'lazy', rules: [], keep: [] })

  const draft = draftWithBuckets(
    { enabled: false, mode: 'auto', rules: [{ match: 'gamma' }], keep: [] },
    { 'preset-a': ['beta'], '*': [] },
  )
  assert.equal(triStateOfDraft(draft, 'preset-a', 'alpha'), 'visible')
  assert.equal(triStateOfDraft(draft, 'preset-a', 'beta'), 'disabled')
  assert.equal(triStateOfDraft(draft, 'preset-a', 'gamma'), 'stowed')
  assert.equal(deriveTriStateRows(draft, 'preset-a', disableState().presets[0].tools).counts.stowed, 1)
})

test('保留名与含 * 的名称：setToolVisible no-op；通配规则不会把保留名算作收起', () => {
  const draft = draftOf({
    enabled: true, mode: 'auto',
    rules: [{ match: '*' }, { match: 'run_code', summary: 'custom', mode: 'proxy' }], keep: [],
  })
  for (const name of RESERVED) {
    assert.equal(setToolVisible(draft, CATALOG, name, false).changed, false)
    assert.equal(isStowedByDraft(draft, name), false)
    assert.equal(triStateOfDraft(draft, 'preset-a', name), 'visible')
  }
  assert.equal(setToolVisible(draft, CATALOG, 'weird*name', true).changed, false)
  assert.equal(isStowedByDraft(draft, 'alpha'), true)
})

test('带自定义 summary / 规则级 mode 的精确规则：切换可见时用 keep 保护，规则原样保留', () => {
  const variants = [
    { match: 'alpha', summary: 'Alpha summary' },
    { match: 'alpha', mode: 'proxy' },
    { match: 'alpha', summary: 'Alpha summary', mode: 'lazy' },
  ]
  for (const rule of variants) {
    const config = { enabled: true, mode: 'auto', rules: [rule], keep: [] }
    const draft = draftOf(config)
    assert.equal(isStowedByDraft(draft, 'alpha'), true)

    const show = setToolVisible(draft, CATALOG, 'alpha', true)
    assert.equal(show.ok, true)
    assert.equal(show.changed, true)
    assert.deepEqual(buildConfig(show.draft), { ...config, keep: ['alpha'] })
    assert.deepEqual(buildConfig(draft), config)
    assert.equal(isStowedByDraft(show.draft, 'alpha'), false)

    const hide = setToolVisible(show.draft, CATALOG, 'alpha', false)
    assert.equal(hide.ok, true)
    assert.deepEqual(buildConfig(hide.draft), config)
    assert.equal(isStowedByDraft(hide.draft, 'alpha'), true)
  }
})

test('删除通配 keep 时把其他命中的当前工具补成精确 keep，不误伤也不重复', () => {
  const catalog = [
    tool('docker_info'), tool('docker_ps'), tool('docker_run'),
    tool('other_tool'), tool('toolbox_open'), tool('run_code'),
  ]
  const config = {
    enabled: true, mode: 'auto',
    rules: [{ match: 'docker_*' }],
    keep: ['docker_*', 'other_tool', 'run_code'],
  }
  const draft = draftOf(config)
  assert.equal(isStowedByDraft(draft, 'docker_info'), false)

  const result = setToolVisible(draft, catalog, 'docker_info', false)
  assert.equal(result.ok, true)
  assert.deepEqual(buildConfig(result.draft).keep, ['other_tool', 'run_code', 'docker_ps', 'docker_run'])
  assert.deepEqual(buildConfig(draft).keep, ['docker_*', 'other_tool', 'run_code'])
  assert.deepEqual(buildConfig(result.draft).rules, [{ match: 'docker_*' }])
  assert.equal(isStowedByDraft(result.draft, 'docker_info'), true)
  for (const other of ['docker_ps', 'docker_run', 'other_tool']) assert.equal(isStowedByDraft(result.draft, other), false)

  const covered = draftOf({ enabled: true, mode: 'auto', rules: [], keep: ['docker_*', 'docker_run'] })
  const second = setToolVisible(covered, catalog, 'docker_info', false)
  assert.equal(second.ok, true)
  assert.deepEqual(buildConfig(second.draft).keep, ['docker_run', 'docker_ps'])
})

test('通配 keep 迁移会超过 MAX_KEEP 时整体失败，草稿原样不动', () => {
  const others = Array.from({ length: 101 }, (_, index) => tool(`bulk_${index}`))
  const catalog = [tool('bulk_target'), ...others]
  const draft = draftOf({ enabled: true, mode: 'auto', rules: [], keep: ['bulk_*'] })
  const result = setToolVisible(draft, catalog, 'bulk_target', false)
  assert.equal(result.ok, false)
  assert.equal(result.changed, false)
  assert.equal(result.draft, draft)
  assert.deepEqual(result.error, { key: 'limitKeep', params: { n: 100 } })
  assert.deepEqual(buildConfig(draft), { enabled: true, mode: 'auto', rules: [], keep: ['bulk_*'] })
})

test('stow 上限：规则满时加收起规则失败，keep 满时用 keep 保护失败，草稿都不变', () => {
  const rules = Array.from({ length: 100 }, (_, index) => ({ match: `other_${index}` }))
  const ruleDraft = draftOf({ enabled: true, mode: 'auto', rules, keep: [] })
  const beforeRules = buildConfig(ruleDraft)
  const ruleResult = setToolVisible(ruleDraft, CATALOG, 'alpha', false)
  assert.equal(ruleResult.ok, false)
  assert.equal(ruleResult.draft, ruleDraft)
  assert.deepEqual(ruleResult.error, { key: 'limitRules', params: { n: 100 } })
  assert.deepEqual(buildConfig(ruleResult.draft), beforeRules)

  const keep = Array.from({ length: 100 }, (_, index) => `keep_${index}`)
  const keepDraft = draftOf({ enabled: true, mode: 'auto', rules: [{ match: 'alpha*' }], keep })
  const beforeKeep = buildConfig(keepDraft)
  const keepResult = setToolVisible(keepDraft, CATALOG, 'alpha', true)
  assert.equal(keepResult.ok, false)
  assert.equal(keepResult.draft, keepDraft)
  assert.deepEqual(keepResult.error, { key: 'limitKeep', params: { n: 100 } })
  assert.deepEqual(buildConfig(keepResult.draft), beforeKeep)
})

test('保存载荷：stow 规范字段去 id；unified payload 清理 disabled 并保留未知 bucket；响应缺 disabled 回退', () => {
  const config = {
    enabled: true, mode: 'proxy',
    rules: [{ match: 'docker_*', summary: 'Docker', mode: 'lazy' }, { match: 'beta' }],
    keep: ['docker_start'],
  }
  const draft = draftOf(config)
  draft.disabled = {
    'preset-a': [' beta ', 'beta', '', 'run_code', 'alpha'],
    'preset-b': ['run_code', ' ', ''],
    'legacy-preset': ['old_tool', 'old_tool'],
    '*': [' beta ', 'gamma'],
  }
  assert.deepEqual(buildConfig(draft), config) // stow payload ignores disabled and drops rule ids
  assert.equal(buildConfig(draft).rules.some((rule) => 'id' in rule), false)
  const payload = buildUnifiedPayload(draft)
  assert.deepEqual(payload, {
    ...config,
    disabled: {
      'preset-a': ['beta', 'alpha'],
      'legacy-preset': ['old_tool'],
      '*': ['beta', 'gamma'],
    },
  })
  assert.deepEqual(Object.keys(payload), ['enabled', 'mode', 'rules', 'keep', 'disabled'])
  // buildUnifiedPayload never mutates the draft buckets.
  assert.deepEqual(draft.disabled['preset-a'], [' beta ', 'beta', '', 'run_code', 'alpha'])

  assert.equal(
    canonicalDisabledBucketsJson({ 'preset-a': ['beta', 'alpha'], '*': [] }),
    canonicalDisabledBucketsJson({ '*': [], 'preset-a': ['alpha', 'beta'], unknown: ['run_code'] }),
  )
  assert.notEqual(
    canonicalDisabledBucketsJson({ 'preset-a': ['beta'] }),
    canonicalDisabledBucketsJson({ 'preset-a': ['alpha'] }),
  )

  const fallbackPayload = { disabled: { 'preset-a': ['alpha'], 'preset-b': [], '*': ['x'] } }
  assert.deepEqual(
    normalizeSavedConfig({ enabled: true, mode: 'auto', rules: [], keep: [] }, fallbackPayload),
    {
      config: { enabled: true, mode: 'auto', rules: [], keep: [] },
      disabled: { 'preset-a': ['alpha'], 'preset-b': [], '*': ['x'] },
    },
  )
  assert.deepEqual(
    normalizeSavedConfig({
      enabled: false, mode: 'lazy', rules: [{ match: 'beta' }], keep: ['x'],
      disabled: { 'preset-a': [' beta ', 'gamma'], '*': [] },
    }, fallbackPayload),
    {
      config: { enabled: false, mode: 'lazy', rules: [{ match: 'beta' }], keep: ['x'] },
      disabled: { 'preset-a': ['beta', 'gamma'], '*': [] },
    },
  )
})

// ---------------------------------------------------------------------------
// Disable scopes / tri-state model
// ---------------------------------------------------------------------------

test('normalizeDisableState：保留 enabled/buckets/presets/fallback/warnings；缺 buckets 时从旧字段推导', () => {
  const normalized = normalizeDisableState({
    ok: true,
    enabled: false,
    presets: [
      {
        id: 'p1', name: 'Main', description: 'desc',
        tools: [
          { name: 'alpha', summary: 'S', description: 'D', chars: 12.5, disabled: true },
          { name: 'beta' }, { name: '' }, null, 'x',
        ],
      },
      { id: 7, tools: [{ name: 'gamma', chars: -1, disabled: 'yes' }] },
      { id: '', name: 'dropped' }, null,
    ],
    fallback: {
      tools: [
        { name: 'delta', description: 'D', chars: 'bad', disabled: true },
        { name: 'eps', summary: 'Sum', chars: Infinity },
      ],
      disabled: ['delta', 'delta', '', 5],
    },
    buckets: { p1: ['alpha', ' alpha ', '', 'run_code'], legacy: ['old'], 7: ['gamma'], '*': ['delta', 'delta', ''] },
    warnings: ['w1', '', 3, 'w2'],
  })
  assert.equal(normalized.enabled, false)
  assert.deepEqual(normalized.presets, [
    {
      id: 'p1', name: 'Main', description: 'desc',
      tools: [
        { name: 'alpha', summary: 'S', description: 'D', chars: 12.5, disabled: true },
        { name: 'beta', summary: '', description: '', chars: 0, disabled: false },
      ],
    },
    { id: '7', name: '', description: '', tools: [{ name: 'gamma', summary: '', description: '', chars: 0, disabled: false }] },
  ])
  assert.deepEqual(normalized.fallback, {
    tools: [
      { name: 'delta', summary: '', description: 'D', chars: 0, disabled: true },
      { name: 'eps', summary: 'Sum', description: '', chars: 0, disabled: false },
    ],
    disabled: ['delta'],
  })
  assert.deepEqual(normalized.buckets, { p1: ['alpha', 'run_code'], legacy: ['old'], 7: ['gamma'], '*': ['delta'] })
  assert.deepEqual(normalized.warnings, ['w1', 'w2'])

  // Missing buckets → derived from tools[].disabled (own bucket) and fallback.disabled.
  const derived = normalizeDisableState({
    presets: [
      { id: 'p1', tools: [{ name: 'a', disabled: true }, { name: 'b' }] },
      { id: 'p2', tools: [] },
    ],
    fallback: { tools: [{ name: 'f', disabled: true }] },
  })
  assert.deepEqual(derived.buckets, { p1: ['a'], p2: [], '*': ['f'] })
  assert.deepEqual(normalizeDisableState(null), {
    enabled: true, presets: [], fallback: { tools: [], disabled: [] }, buckets: { '*': [] }, warnings: [],
  })
  assert.equal(normalizeDisableState({ enabled: 'no' }).enabled, true)
})

test('三态状态：disabled（own 或 preset 继承 "*"）优先于 stowed，否则 visible；计数互斥相加', () => {
  const draft = draftWithBuckets(
    { enabled: false, mode: 'auto', rules: [{ match: 'alpha' }, { match: 'beta' }, { match: 'gamma' }], keep: ['beta'] },
    { 'preset-a': ['alpha'], '*': ['gamma'] },
  )
  assert.equal(triStateOfDraft(draft, 'preset-a', 'alpha'), 'disabled') // rule stows it, disabled still wins
  assert.equal(triStateOfDraft(draft, 'preset-a', 'beta'), 'visible') // keep wins over rule
  assert.equal(triStateOfDraft(draft, 'preset-a', 'gamma'), 'disabled') // inherited from "*"
  assert.equal(triStateOfDraft(draft, 'preset-b', 'alpha'), 'stowed') // own bucket is not inherited by other presets
  assert.equal(triStateOfDraft(draft, 'preset-b', 'gamma'), 'disabled')
  assert.equal(triStateOfDraft(draft, '*', 'gamma'), 'disabled') // own "*" bucket
  assert.equal(triStateOfDraft(draft, '*', 'alpha'), 'stowed') // "*" ignores preset buckets
  assert.equal(isDisabledByDraft(draft, 'preset-a', 'alpha'), true)
  assert.equal(isDisabledByDraft(draft, 'preset-b', 'alpha'), false)

  const presetARows = deriveTriStateRows(draft, 'preset-a', disableState().presets[0].tools)
  assert.deepEqual(presetARows.counts, { visible: 1, stowed: 0, disabled: 2 })
  assert.equal(presetARows.counts.visible + presetARows.counts.stowed + presetARows.counts.disabled, presetARows.total)
  const presetBRows = deriveTriStateRows(draft, 'preset-b', [tool('alpha'), tool('beta'), tool('gamma'), tool('delta')])
  assert.deepEqual(presetBRows.counts, { visible: 2, stowed: 1, disabled: 1 })
  assert.equal(presetBRows.counts.visible + presetBRows.counts.stowed + presetBRows.counts.disabled, presetBRows.total)
  // master off does not change the config-intent display
  const sameWithMasterOn = { ...draft, enabled: true }
  assert.deepEqual(deriveTriStateRows(sameWithMasterOn, 'preset-a', disableState().presets[0].tools).counts, presetARows.counts)
})

test('搜索只按当前作用域行的 name/summary/description 过滤；统计来自全部行', () => {
  const rows = deriveTriStateRows(draftWithBuckets(BASE_CONFIG, { 'preset-a': ['beta'], '*': [] }), 'preset-a', disableState().presets[0].tools)
  assert.equal(rows.total, 3)
  assert.deepEqual(filterTriStateRows(rows.rows, 'ALPHA').map((row) => row.tool.name), ['alpha'])
  assert.deepEqual(filterTriStateRows(rows.rows, 'auto summary').map((row) => row.tool.name), ['alpha'])
  assert.deepEqual(filterTriStateRows(rows.rows, 'raw description').map((row) => row.tool.name), ['alpha'])
  assert.deepEqual(filterTriStateRows(rows.rows, 'BETA DESCRIPTION').map((row) => row.tool.name), ['beta'])
  assert.deepEqual(filterTriStateRows(rows.rows, 'zzz'), [])
  assert.deepEqual(filterTriStateRows(rows.rows, '').map((row) => row.tool.name), ['alpha', 'beta', 'gamma'])
  assert.deepEqual(filterTriStateRows(rows.rows, '   ').map((row) => row.tool.name), ['alpha', 'beta', 'gamma'])
  assert.deepEqual(rows.counts, { visible: 2, stowed: 0, disabled: 1 })
})

test('作用域目录：默认第一个预设；"*" 合并 fallback 与全部 presets，按 name 去重并优先非空字段', () => {
  const normalized = normalizeDisableState(disableState())
  assert.equal(pickDisableScope('', normalized.presets), 'preset-a')
  assert.equal(pickDisableScope('missing', normalized.presets), 'preset-a')
  assert.equal(pickDisableScope('preset-b', normalized.presets), 'preset-b')
  assert.equal(pickDisableScope('*', normalized.presets), '*')
  assert.equal(pickDisableScope('', []), '*')

  assert.deepEqual(disableScopeTools(normalized.presets, normalized.fallback, 'preset-a').map((item) => item.name), ['alpha', 'beta', 'gamma'])
  const union = disableScopeTools(normalized.presets, normalized.fallback, '*')
  assert.deepEqual(union.map((item) => item.name), ['alpha', 'web_search', 'beta', 'gamma', 'delta'])
  const alpha = union.find((item) => item.name === 'alpha')
  assert.equal(alpha.summary, 'Alpha auto summary')
  assert.equal(alpha.description, 'Alpha raw description')
  assert.equal(alpha.chars, 1200)
  const beta = union.find((item) => item.name === 'beta')
  assert.equal(beta.description, 'Beta fallback description')
  assert.equal(beta.chars, 900)
  const gamma = union.find((item) => item.name === 'gamma')
  assert.deepEqual([gamma.summary, gamma.description, gamma.chars], ['', '', 0])
})

test('setToolTriState：设为禁用只改对应 bucket（"*" 写 "*"）；通过 "*" 继承时 preset 已满足；rules/keep 不动', () => {
  const config = { enabled: true, mode: 'auto', rules: [{ match: 'gamma' }], keep: ['web_search'] }
  const draft = draftWithBuckets(config, { 'preset-a': ['beta'], '*': [] })
  const toDisabled = setToolTriState(draft, 'preset-a', CATALOG, 'alpha', 'disabled')
  assert.equal(toDisabled.ok, true)
  assert.equal(toDisabled.changed, true)
  assert.equal(toDisabled.needsConfirm, false)
  assert.deepEqual(toDisabled.draft.disabled, { 'preset-a': ['beta', 'alpha'], '*': [] })
  assert.deepEqual(buildConfig(toDisabled.draft), config)
  assert.deepEqual(buildConfig(draft), config) // source untouched
  assert.deepEqual(draft.disabled, { 'preset-a': ['beta'], '*': [] })

  const inherited = draftWithBuckets(config, { 'preset-a': [], '*': ['alpha'] })
  const noop = setToolTriState(inherited, 'preset-a', CATALOG, 'alpha', 'disabled')
  assert.equal(noop.changed, false)
  assert.equal(noop.draft, inherited)

  const starDraft = draftWithBuckets(config, { 'preset-a': ['alpha'], '*': [] })
  const star = setToolTriState(starDraft, '*', CATALOG, 'alpha', 'disabled')
  assert.equal(star.changed, true)
  assert.deepEqual(star.draft.disabled, { 'preset-a': ['alpha'], '*': ['alpha'] })
  assert.deepEqual(buildConfig(star.draft), config)
})

test('setToolTriState：切到可见/收起先清禁用；只自身 bucket 禁用无需确认，并复用 stow 规则/keep 语义', () => {
  const base = draftWithBuckets({ enabled: true, mode: 'auto', rules: [], keep: [] }, { 'preset-a': ['alpha'], '*': [] })
  const toVisible = setToolTriState(base, 'preset-a', CATALOG, 'alpha', 'visible')
  assert.equal(toVisible.ok, true)
  assert.equal(toVisible.changed, true)
  assert.equal(toVisible.needsConfirm, false)
  assert.deepEqual(toVisible.draft.disabled, { 'preset-a': [], '*': [] })
  assert.deepEqual(buildConfig(toVisible.draft), BASE_CONFIG)

  const toStowed = setToolTriState(base, 'preset-a', CATALOG, 'alpha', 'stowed')
  assert.equal(toStowed.ok, true)
  assert.equal(toStowed.needsConfirm, false)
  assert.deepEqual(buildConfig(toStowed.draft), {
    enabled: true, mode: 'auto', rules: [{ match: 'alpha' }], keep: [],
  })
  assert.deepEqual(toStowed.draft.disabled, { 'preset-a': [], '*': [] })

  const stowedAndDisabled = draftWithBuckets(
    { enabled: true, mode: 'auto', rules: [{ match: 'alpha' }], keep: [] },
    { 'preset-a': ['alpha'], '*': [] },
  )
  const cleared = setToolTriState(stowedAndDisabled, 'preset-a', CATALOG, 'alpha', 'visible')
  assert.equal(cleared.ok, true)
  assert.equal(cleared.needsConfirm, false)
  assert.deepEqual(buildConfig(cleared.draft), BASE_CONFIG)
  assert.deepEqual(cleared.draft.disabled, { 'preset-a': [], '*': [] })

  // Advanced rule: target visible protects with keep; target stowed removes that keep and keeps the rule.
  const advancedConfig = { enabled: true, mode: 'auto', rules: [{ match: 'alpha', summary: 'custom', mode: 'proxy' }], keep: [] }
  const advancedDraft = draftWithBuckets(advancedConfig, { 'preset-a': ['alpha'], '*': [] })
  const advancedVisible = setToolTriState(advancedDraft, 'preset-a', CATALOG, 'alpha', 'visible')
  assert.equal(advancedVisible.ok, true)
  assert.equal(advancedVisible.needsConfirm, false)
  assert.deepEqual(buildConfig(advancedVisible.draft), { ...advancedConfig, keep: ['alpha'] })
  const advancedStowed = setToolTriState(advancedVisible.draft, 'preset-a', CATALOG, 'alpha', 'stowed')
  assert.equal(advancedStowed.ok, true)
  assert.equal(advancedStowed.needsConfirm, false)
  assert.deepEqual(buildConfig(advancedStowed.draft), advancedConfig)
})

test('setToolTriState：preset 通过 "*" 禁用时清除需确认并移除 own+"*"；scope "*" 只改 "*" 且无需确认', () => {
  const config = { enabled: true, mode: 'auto', rules: [], keep: [] }
  const inherited = draftWithBuckets(config, { 'preset-a': ['alpha'], '*': ['alpha', 'beta'] })
  const toVisible = setToolTriState(inherited, 'preset-a', CATALOG, 'alpha', 'visible')
  assert.equal(toVisible.ok, true)
  assert.equal(toVisible.changed, true)
  assert.equal(toVisible.needsConfirm, true)
  assert.deepEqual(toVisible.draft.disabled, { 'preset-a': [], '*': ['beta'] })
  assert.deepEqual(buildConfig(toVisible.draft), config)
  assert.deepEqual(inherited.disabled, { 'preset-a': ['alpha'], '*': ['alpha', 'beta'] })

  const noOwn = draftWithBuckets(config, { 'preset-a': [], '*': ['alpha'] })
  const toStowed = setToolTriState(noOwn, 'preset-a', CATALOG, 'alpha', 'stowed')
  assert.equal(toStowed.ok, true)
  assert.equal(toStowed.needsConfirm, true)
  assert.deepEqual(toStowed.draft.disabled, { 'preset-a': [], '*': [] })
  assert.deepEqual(buildConfig(toStowed.draft), { enabled: true, mode: 'auto', rules: [{ match: 'alpha' }], keep: [] })

  // "*" scope: only the global bucket changes, no confirm; preset buckets stay.
  const star = draftWithBuckets(config, { 'preset-a': ['alpha'], '*': ['alpha'] })
  const starVisible = setToolTriState(star, '*', CATALOG, 'alpha', 'visible')
  assert.equal(starVisible.ok, true)
  assert.equal(starVisible.needsConfirm, false)
  assert.deepEqual(starVisible.draft.disabled, { 'preset-a': ['alpha'], '*': [] })
})

test('setToolTriState：stow 上限失败时整个三态切换失败，disabled bucket 不被清除（原子）', () => {
  const rules = Array.from({ length: 100 }, (_, index) => ({ match: `other_${index}` }))
  const ruleConfig = { enabled: true, mode: 'auto', rules, keep: [] }
  const ruleDraft = draftWithBuckets(ruleConfig, { 'preset-a': ['alpha'], '*': [] })
  const ruleResult = setToolTriState(ruleDraft, 'preset-a', CATALOG, 'alpha', 'stowed')
  assert.equal(ruleResult.ok, false)
  assert.equal(ruleResult.changed, false)
  assert.equal(ruleResult.draft, ruleDraft)
  assert.equal(ruleResult.needsConfirm, false)
  assert.deepEqual(ruleResult.error, { key: 'limitRules', params: { n: 100 } })
  assert.deepEqual(ruleResult.draft.disabled, { 'preset-a': ['alpha'], '*': [] })

  const keep = Array.from({ length: 100 }, (_, index) => `keep_${index}`)
  const keepConfig = { enabled: true, mode: 'auto', rules: [{ match: 'alpha*' }], keep }
  const keepDraft = draftWithBuckets(keepConfig, { 'preset-a': ['alpha'], '*': [] })
  const keepResult = setToolTriState(keepDraft, 'preset-a', CATALOG, 'alpha', 'visible')
  assert.equal(keepResult.ok, false)
  assert.equal(keepResult.draft, keepDraft)
  assert.deepEqual(keepResult.error, { key: 'limitKeep', params: { n: 100 } })
  assert.deepEqual(keepResult.draft.disabled, { 'preset-a': ['alpha'], '*': [] })

  // Failure while clearing an inherited "*" disable must leave "*" intact as well.
  const inheritedDraft = draftWithBuckets(ruleConfig, { 'preset-a': [], '*': ['alpha'] })
  const inheritedResult = setToolTriState(inheritedDraft, 'preset-a', CATALOG, 'alpha', 'stowed')
  assert.equal(inheritedResult.ok, false)
  assert.equal(inheritedResult.draft, inheritedDraft)
  assert.equal(inheritedResult.needsConfirm, false)
  assert.deepEqual(inheritedResult.draft.disabled, { 'preset-a': [], '*': ['alpha'] })
})

// ---------------------------------------------------------------------------
// Reducer (unified draft)
// ---------------------------------------------------------------------------

test('reducer：统一 load 构建 stow+buckets 基线；scope 不改草稿；确认门控/上限错误/保存成功重置基线', () => {
  client.fakeWindow.localStorage.clear()
  const stowDoc = stowState({ config: { enabled: true, mode: 'auto', rules: [{ match: 'gamma' }], keep: [] } })
  const disableDoc = applyDisabledToState(disableState(), { 'preset-a': ['beta'], 'preset-b': [], '*': ['alpha'] })
  let state = reducer(createInitialState(), { type: 'load/success', state: stowDoc, disableState: disableDoc })
  assert.equal(state.scope, '')
  assert.deepEqual(state.draft.disabled, { 'preset-a': ['beta'], 'preset-b': [], '*': ['alpha'] })
  assert.deepEqual(buildConfig(state.draft), stowDoc.config)
  assert.equal(state.disableEnabled, true)
  assert.deepEqual(state.presets.map((preset) => preset.id), ['preset-a', 'preset-b'])
  assert.deepEqual(state.warnings, ['Host warning one'])

  const draftBeforeScope = state.draft
  state = reducer(state, { type: 'scope/set', key: '*' })
  assert.equal(state.scope, '*')
  assert.equal(state.draft, draftBeforeScope)
  assert.equal(state.saveStatus.kind, 'idle')

  // preset-a alpha is disabled only via "*": target visible needs confirm.
  state = reducer(state, { type: 'scope/set', key: 'preset-a' })
  const beforeConfirm = state
  const unconfirmed = reducer(state, { type: 'tool/tristate', name: 'alpha', target: 'visible', confirmed: false })
  assert.equal(unconfirmed, beforeConfirm)
  const confirmed = reducer(state, { type: 'tool/tristate', name: 'alpha', target: 'visible', confirmed: true })
  assert.notEqual(confirmed.draft, state.draft)
  assert.equal(triStateOfDraft(confirmed.draft, 'preset-a', 'alpha'), 'visible')
  assert.deepEqual(confirmed.draft.disabled, { 'preset-a': ['beta'], 'preset-b': [], '*': [] })
  assert.equal(confirmed.toggleError, null)

  // A stow limit error surfaces through toggleError and leaves the draft (and buckets) intact.
  const fullRules = Array.from({ length: 100 }, (_, index) => ({ match: `other_${index}` }))
  const fullDoc = stowState({ config: { enabled: true, mode: 'auto', rules: fullRules, keep: [] } })
  const limitedDisable = applyDisabledToState(disableState(), { 'preset-a': ['beta', 'alpha'], 'preset-b': [], '*': [] })
  const limited = reducer(createInitialState(), { type: 'load/success', state: fullDoc, disableState: limitedDisable })
  const failed = reducer(limited, { type: 'tool/tristate', name: 'alpha', target: 'stowed', confirmed: false })
  assert.deepEqual(failed.toggleError, { key: 'limitRules', params: { n: 100 } })
  assert.equal(failed.draft, limited.draft)
  assert.deepEqual(failed.draft.disabled, { 'preset-a': ['beta', 'alpha'], 'preset-b': [], '*': [] })

  // save/success resets both baselines from the response; the new draft is clean.
  const savedBuckets = { 'preset-a': ['beta'], '*': [] }
  const saved = reducer(confirmed, {
    type: 'save/success',
    config: { enabled: true, mode: 'auto', rules: [{ match: 'gamma' }], keep: [] },
    disabled: savedBuckets,
  })
  assert.deepEqual(saved.baseline, { enabled: true, mode: 'auto', rules: [{ match: 'gamma' }], keep: [] })
  assert.deepEqual(saved.baselineDisabled, savedBuckets)
  assert.deepEqual(saved.draft.disabled, savedBuckets)
  assert.equal(saved.saveStatus.kind, 'saved')
  assert.equal(saved.saving, false)
})

// ---------------------------------------------------------------------------
// View components
// ---------------------------------------------------------------------------

test('ToolRow：一个 radiogroup + 三个 role=radio 按钮，状态/aria/文案/描述回退正确，无旧开关或编辑框', () => {
  const tools = normalizeDisableState(disableState()).presets[0].tools
  const calls = []
  const onSetTriState = (name, target) => calls.push([name, target])
  const states = ['visible', 'stowed', 'disabled']
  for (const state of states) {
    const tree = ToolRow({ t: tZh, row: { tool: tools[0], state }, disabled: false, onSetTriState })
    assert.equal(tree.type, 'div')
    assert.ok(classNameHas(tree, 'tbx-tool'))
    const groups = collect(tree, (node) => node.props?.role === 'radiogroup')
    assert.equal(groups.length, 1)
    assert.equal(groups[0].props['aria-label'], '切换 alpha 的状态')
    const buttons = collect(groups[0], (node) => node.type === 'button' && node.props.role === 'radio')
    assert.deepEqual(buttons.map((node) => textOf(node)), [zh.triVisible, zh.triStowed, zh.triDisabled])
    assert.deepEqual(buttons.map((node) => node.props['aria-checked']), states.map((item) => item === state))
    assert.ok(buttons.every((node) => node.props.type === 'button'))
    assert.ok(buttons.every((node) => node.props.disabled === false))
    assert.equal(buttons.filter((node) => classNameHas(node, 'tbx-tristate-on')).length, 1)
    assert.equal(classNameHas(buttons[states.indexOf(state)], 'tbx-tristate-on'), true)
    for (const [index, target] of states.entries()) {
      buttons[index].props.onClick()
      assert.deepEqual(calls[calls.length - 1], ['alpha', target])
    }
  }
  // Description: summary wins over raw description; both empty → noSummary; two-line class kept.
  const visibleTree = ToolRow({ t: tZh, row: { tool: tools[0], state: 'visible' }, disabled: false, onSetTriState })
  assert.ok(textOf(visibleTree).includes('Alpha auto summary'))
  assert.equal(textOf(visibleTree).includes('Alpha raw description'), false)
  const descriptionOnly = ToolRow({
    t: tZh, row: { tool: { name: 'beta', summary: '', description: 'Beta raw description', chars: 0 }, state: 'stowed' }, disabled: false, onSetTriState,
  })
  assert.ok(textOf(descriptionOnly).includes('Beta raw description'))
  const bare = ToolRow({
    t: tEn, row: { tool: { name: 'bare', summary: '', description: '', chars: 0 }, state: 'disabled' }, disabled: false, onSetTriState,
  })
  assert.ok(textOf(bare).includes(en.noSummary))
  assert.equal(triChecked(bare, 'bare', tEn), en.triDisabled)
  // No switch, no editable input, no extra status text or second toggle.
  assert.equal(collect(visibleTree, (node) => node.props?.role === 'switch').length, 0)
  assert.equal(collect(visibleTree, (node) => ['input', 'select', 'textarea'].includes(node.type)).length, 0)
  assert.equal(collect(visibleTree, (node) => classNameHas(node, 'tbx-switch')).length, 0)
  assert.equal(collect(visibleTree, (node) => node.type === 'button').length, 3)
  assert.equal(textOf(visibleTree).includes(zh.noSummary), false)

  // Busy panel disables all three radio buttons.
  const busyTree = ToolRow({ t: tZh, row: { tool: tools[0], state: 'visible' }, disabled: true, onSetTriState })
  assert.ok(radioButtons(busyTree).every((node) => node.props.disabled === true))
})

test('ToolRow：规则自定义 summary 不会进入列表描述，描述只来自当前作用域工具本身', () => {
  const draft = draftOf({
    enabled: true, mode: 'auto', keep: [],
    rules: [{ match: 'alpha', summary: 'CUSTOM RULE SUMMARY', mode: 'proxy' }],
  })
  const row = deriveTriStateRows(draft, 'preset-a', [{ name: 'alpha', summary: '', description: 'raw description from host', chars: 0 }]).rows[0]
  const tree = ToolRow({ t: tZh, row, disabled: false, onSetTriState() {} })
  assert.ok(textOf(tree).includes('raw description from host'))
  assert.equal(textOf(tree).includes('CUSTOM RULE SUMMARY'), false)
  assert.equal(triChecked(tree, 'alpha'), zh.triStowed) // rule stows it
})

test('ToolRow：字符数显示在工具名右侧（本地化格式 + title 提示）；0/负数/NaN/字符串等不渲染', () => {
  // Pure formatting helper: only finite positive numbers, rounded to an integer with fixed en-US grouping.
  assert.equal(formatToolChars(1200), '1,200')
  assert.equal(formatToolChars(999), '999')
  assert.equal(formatToolChars(1234.6), '1,235')
  assert.equal(formatToolChars(12.5), '13')
  assert.equal(formatToolChars(1234567), '1,234,567')
  for (const bad of [0, -1, -5, NaN, Infinity, -Infinity, '1200', null, undefined, 0.4]) {
    assert.equal(formatToolChars(bad), '', `formatToolChars(${String(bad)}) must be empty`)
  }

  const zhTree = ToolRow({
    t: tZh,
    row: { tool: { name: 'apply_patch', summary: 'Patch files', description: 'raw patch description', chars: 1200 }, state: 'visible' },
    disabled: false,
    onSetTriState() {},
  })
  const nameRow = collect(zhTree, (node) => classNameHas(node, 'tbx-tool-name-row'))[0]
  assert.ok(nameRow !== undefined)
  const kids = (Array.isArray(nameRow.props.children) ? nameRow.props.children : [nameRow.props.children])
    .filter((child) => child !== null && child !== undefined)
  assert.deepEqual(kids.map((child) => textOf(child)), ['apply_patch', '1,200 字符'])
  assert.ok(classNameHas(kids[0], 'tbx-tool-name'))
  assert.ok(classNameHas(kids[1], 'tbx-tool-chars'))
  assert.equal(kids[1].props.title, zh.charsHint + ' · 1,200 字符')
  // The badge is in the name row, not in the description or the tri-state control.
  const summaryNode = collect(zhTree, (node) => classNameHas(node, 'tbx-tool-summary'))[0]
  assert.equal(textOf(summaryNode), 'Patch files')
  assert.equal(textOf(summaryNode).includes('字符'), false)
  const group = collect(zhTree, (node) => node.props?.role === 'radiogroup')[0]
  assert.equal(textOf(group).includes('字符'), false)
  assert.equal(textOf(zhTree).includes('1,200 字符'), true)

  // English unit/title.
  const enTree = ToolRow({
    t: tEn,
    row: { tool: { name: 'apply_patch', summary: '', description: 'raw patch description', chars: 1200 }, state: 'stowed' },
    disabled: false,
    onSetTriState() {},
  })
  const enChars = collect(enTree, (node) => classNameHas(node, 'tbx-tool-chars'))[0]
  assert.equal(textOf(enChars), '1,200 chars')
  assert.equal(enChars.props.title, en.charsHint + ' · 1,200 chars')
  assert.equal(textOf(collect(enTree, (node) => classNameHas(node, 'tbx-tool-summary'))[0]), 'raw patch description')

  // Uncounted / invalid values are hidden entirely — never "0 chars".
  for (const bad of [0, -5, NaN, Infinity, -Infinity, '1200', null, undefined, 0.4]) {
    const tree = ToolRow({
      t: tZh,
      row: { tool: { name: 'uncounted', summary: '', description: '', chars: bad }, state: 'visible' },
      disabled: false,
      onSetTriState() {},
    })
    assert.equal(collect(tree, (node) => classNameHas(node, 'tbx-tool-chars')).length, 0, `chars=${String(bad)} must not render a badge`)
    assert.equal(textOf(tree).includes('字符'), false, `chars=${String(bad)} must not show a unit`)
    const row = collect(tree, (node) => classNameHas(node, 'tbx-tool-name-row'))[0]
    const present = (Array.isArray(row.props.children) ? row.props.children : [row.props.children]).filter(Boolean)
    assert.deepEqual(present.map((child) => textOf(child)), ['uncounted'])
  }
})

test('CatalogCard：统计不随搜索变化；搜索按 name/summary/description；作用域选择与停用态正确', () => {
  const draft = draftWithBuckets(BASE_CONFIG, { 'preset-a': ['beta'], '*': [] })
  const tools = normalizeDisableState(disableState()).presets[0].tools
  const derived = deriveTriStateRows(draft, 'preset-a', tools)
  const scopeOptions = [{ value: 'preset-a', label: 'Preset A' }, { value: 'preset-b', label: 'Preset B' }, { value: '*', label: zh.scopeFallback }]
  const baseProps = {
    t: tZh, rows: derived.rows, counts: derived.counts, query: '', disabled: false,
    scope: 'preset-a', scopeOptions, onScope() {}, onQuery() {}, onRefresh() {}, onSetTriState() {},
  }

  const all = CatalogCard(baseProps)
  assert.ok(textOf(all).includes('共 3 个 · 可见 2 · 收起 0 · 禁用 1'))
  assert.equal(radioGroups(all).length, 3)
  assert.equal(radioButtons(all).length, 9)
  const select = collect(all, (node) => node.type === 'select')[0]
  assert.equal(select.props.value, 'preset-a')
  assert.equal(select.props['aria-label'], zh.scopeLabel)
  assert.deepEqual(collect(select, (node) => node.type === 'option').map((node) => [node.props.value, textOf(node)]),
    [['preset-a', 'Preset A'], ['preset-b', 'Preset B'], ['*', zh.scopeFallback]])
  assert.ok(textOf(all).includes(zh.scopeLabel))
  const search = collect(all, (node) => node.type === 'input' && node.props.type === 'search')[0]
  assert.equal(search.props.placeholder, zh.searchPlaceholder)

  const bySummary = CatalogCard({ ...baseProps, query: 'auto summary' })
  assert.equal(radioGroups(bySummary).length, 1)
  assert.equal(radioGroups(bySummary)[0].props['aria-label'], '切换 alpha 的状态')
  assert.ok(textOf(bySummary).includes('共 3 个 · 可见 2 · 收起 0 · 禁用 1'))
  const byDescription = CatalogCard({ ...baseProps, query: 'beta description' })
  assert.equal(radioGroups(byDescription).length, 1)
  assert.ok(textOf(byDescription).includes('共 3 个 · 可见 2 · 收起 0 · 禁用 1'))
  const byName = CatalogCard({ ...baseProps, query: 'GAM' })
  assert.equal(radioGroups(byName).length, 1)
  const noHit = CatalogCard({ ...baseProps, query: 'zzz-missing' })
  assert.equal(radioGroups(noHit).length, 0)
  assert.ok(textOf(noHit).includes(zh.noSearchResult))
  assert.ok(textOf(noHit).includes('共 3 个 · 可见 2 · 收起 0 · 禁用 1'))

  // onScope receives the selected key.
  const scopeCalls = []
  const interactive = CatalogCard({ ...baseProps, onScope: (value) => scopeCalls.push(value) })
  collect(interactive, (node) => node.type === 'select')[0].props.onChange({ target: { value: '*' } })
  assert.deepEqual(scopeCalls, ['*'])

  // Busy disables the scope selector and all radios; empty catalog shows catalogEmpty.
  const busy = CatalogCard({ ...baseProps, disabled: true })
  assert.equal(collect(busy, (node) => node.type === 'select')[0].props.disabled, true)
  assert.ok(radioButtons(busy).every((node) => node.props.disabled === true))
  const empty = CatalogCard({ ...baseProps, rows: [], counts: { visible: 0, stowed: 0, disabled: 0 }, query: '' })
  assert.ok(textOf(empty).includes(zh.catalogEmpty))
  // English labels from the paired dictionary.
  const english = CatalogCard({ ...baseProps, t: tEn, scopeOptions: [{ value: 'preset-a', label: 'Preset A' }, { value: '*', label: en.scopeFallback }] })
  assert.ok(textOf(english).includes('3 total · 2 visible · 0 stowed · 1 disabled'))
  assert.ok(textOf(english).includes(en.scopeLabel))
  assert.equal(textOf(english).includes('禁用'), false)
})

// ---------------------------------------------------------------------------
// Full panel (hook runtime + stubbed fetch)
// ---------------------------------------------------------------------------

test('整面板：并行 GET 两个 state，默认第一个预设作用域；作用域/搜索/警告/统计正确且不产生请求或脏状态', async () => {
  runtime.reset()
  client.fakeWindow.localStorage.clear()
  client.fakeWindow.confirm = () => true
  const server = createPanelServer({
    stow: stowState({ config: { enabled: true, mode: 'auto', rules: [{ match: 'gamma' }], keep: [] } }),
    disable: disableState(),
  })
  runtime.fetchHandler = server.handler
  const loadingTree = runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
  assert.ok(textOf(loadingTree).includes(zh.loading))
  await runtime.settle()
  const tree = runtime.tree
  const text = textOf(tree)
  assert.equal(collect(tree, (node) => node.props?.role === 'tablist').length, 0) // no tab shell any more
  assert.equal(collect(tree, (node) => node.props?.role === 'tab').length, 0)
  assert.ok(text.includes(zh.basicTitle))
  assert.ok(text.includes(zh.catalogTitle))
  assert.ok(text.includes('Host warning one'))
  assert.equal(server.calls.filter((call) => call.method === 'GET').length, 2)
  assert.deepEqual(server.calls.filter((call) => call.method === 'GET').map((call) => call.path).sort(),
    [DISABLE_STATE_URL, STOW_STATE_URL].sort())
  assert.equal(server.calls.filter((call) => call.method === 'POST').length, 0)
  // Default scope preset-a: alpha visible, beta disabled (own bucket), gamma stowed (rule).
  assert.equal(radioGroups(tree).length, 3)
  assert.equal(triChecked(tree, 'alpha'), zh.triVisible)
  assert.equal(triChecked(tree, 'beta'), zh.triDisabled)
  assert.equal(triChecked(tree, 'gamma'), zh.triStowed)
  assert.ok(text.includes('共 3 个 · 可见 1 · 收起 1 · 禁用 1'))
  let scopeSelect = scopeSelectFor(tree)
  assert.equal(scopeSelect.props.value, 'preset-a')
  assert.deepEqual(collect(scopeSelect, (node) => node.type === 'option').map((opt) => [opt.props.value, textOf(opt)]),
    [['preset-a', 'Preset A'], ['preset-b', 'Preset B'], ['*', zh.scopeFallback]])

  // Switch to the global fallback: union rows, remembered, no request, not dirty.
  runtime.act(() => scopeSelect.props.onChange({ target: { value: '*' } }))
  assert.equal(client.fakeWindow.localStorage.getItem(PRESET_STORAGE_KEY), '*')
  assert.equal(radioGroups(runtime.tree).length, 5)
  assert.ok(textOf(runtime.tree).includes('共 5 个 · 可见 4 · 收起 1 · 禁用 0'))
  assert.ok(textOf(runtime.tree).includes('Alpha auto summary'))
  assert.ok(textOf(runtime.tree).includes('web_search'))
  assert.equal(textOf(runtime.tree).includes(zh.dirty), false)
  assert.equal(server.calls.filter((call) => call.method === 'POST').length, 0)

  // Search only the current scope rows; stats still use the full union.
  let search = collect(runtime.tree, (node) => node.type === 'input' && node.props.type === 'search')[0]
  runtime.act(() => search.props.onChange({ target: { value: 'AUTO SUMMARY' } }))
  assert.equal(radioGroups(runtime.tree).length, 1)
  assert.ok(triGroupFor(runtime.tree, 'alpha') !== undefined)
  assert.ok(textOf(runtime.tree).includes('共 5 个 · 可见 4 · 收起 1 · 禁用 0'))
  runtime.act(() => search.props.onChange({ target: { value: 'no-such-tool' } }))
  assert.equal(radioGroups(runtime.tree).length, 0)
  assert.ok(textOf(runtime.tree).includes(zh.noSearchResult))
  assert.ok(textOf(runtime.tree).includes('共 5 个 · 可见 4 · 收起 1 · 禁用 0'))
  runtime.act(() => search.props.onChange({ target: { value: '' } }))
  assert.equal(radioGroups(runtime.tree).length, 5)

  // Switch to preset-b and back: selection is remembered; still no request and no dirty state.
  scopeSelect = scopeSelectFor(runtime.tree)
  runtime.act(() => scopeSelect.props.onChange({ target: { value: 'preset-b' } }))
  assert.equal(client.fakeWindow.localStorage.getItem(PRESET_STORAGE_KEY), 'preset-b')
  assert.equal(radioGroups(runtime.tree).length, 2)
  assert.equal(textOf(runtime.tree).includes(zh.dirty), false)
  assert.equal(server.calls.filter((call) => call.method !== 'GET').length, 0)
  // A fresh mount reads the stored scope again (valid value, or "*" is also accepted).
  runtime.act(() => scopeSelectFor(runtime.tree).props.onChange({ target: { value: '*' } }))
  runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
  await runtime.settle()
  assert.equal(scopeSelectFor(runtime.tree).props.value, '*')
})

test('整面板：三态修改都只进草稿；统一点保存才 POST /config（stow+disabled），成功后重置基线并重新 GET 两者', async () => {
  runtime.reset()
  client.fakeWindow.localStorage.clear()
  client.fakeWindow.confirm = () => true
  const server = createPanelServer({
    stow: stowState({ config: { enabled: true, mode: 'auto', rules: [{ match: 'gamma' }], keep: [] } }),
    disable: applyDisabledToState(disableState(), {
      'preset-a': ['beta'], 'preset-b': [], '*': [], 'legacy-preset': ['old_tool'],
    }),
  })
  runtime.fetchHandler = server.handler
  runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
  await runtime.settle()
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triVisible)
  assert.equal(triChecked(runtime.tree, 'beta'), zh.triDisabled)
  assert.equal(triChecked(runtime.tree, 'gamma'), zh.triStowed)

  // alpha → 禁用, gamma → 可见: both are draft-only edits.
  runtime.act(() => triButtonFor(runtime.tree, 'alpha', zh.triDisabled).props.onClick())
  assert.ok(textOf(runtime.tree).includes(zh.dirty))
  assert.equal(server.calls.filter((call) => call.method === 'POST').length, 0)
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)
  assert.ok(textOf(runtime.tree).includes('共 3 个 · 可见 0 · 收起 1 · 禁用 2'))
  assert.ok(saveButtons(runtime.tree).every((node) => node.props.disabled === false))

  runtime.act(() => triButtonFor(runtime.tree, 'gamma', zh.triVisible).props.onClick())
  assert.equal(triChecked(runtime.tree, 'gamma'), zh.triVisible)
  assert.ok(textOf(runtime.tree).includes('共 3 个 · 可见 1 · 收起 0 · 禁用 2'))
  assert.equal(server.calls.filter((call) => call.method === 'POST').length, 0)

  // Save: one unified POST /config; disable state endpoint is never POSTed.
  runtime.act(() => saveButtons(runtime.tree)[0].props.onClick())
  let posts = server.calls.filter((call) => call.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].path, CONFIG_URL)
  assert.deepEqual(posts[0].body, {
    enabled: true,
    mode: 'auto',
    rules: [],
    keep: [],
    disabled: {
      'preset-a': ['beta', 'alpha'],
      'legacy-preset': ['old_tool'],
    },
  })
  assert.equal(posts[0].headers['content-type'], 'application/json')
  assert.equal(posts[0].headers.accept, 'application/json')
  assert.ok(textOf(runtime.tree).includes(zh.saving))
  assert.ok(saveButtons(runtime.tree).every((node) => node.props.disabled === true))

  await runtime.settle()
  posts = server.calls.filter((call) => call.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(server.calls.filter((call) => call.path === DISABLE_STATE_URL && call.method === 'POST').length, 0)
  assert.equal(server.calls.filter((call) => call.method === 'GET').length, 4) // 2 initial + 2 after save
  assert.ok(textOf(runtime.tree).includes(zh.saved))
  assert.equal(textOf(runtime.tree).includes(zh.dirty), false)
  assert.ok(saveButtons(runtime.tree).every((node) => node.props.disabled === true))
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)
  assert.equal(triChecked(runtime.tree, 'beta'), zh.triDisabled)
  assert.equal(triChecked(runtime.tree, 'gamma'), zh.triVisible)
  assert.ok(textOf(runtime.tree).includes('Host warning one'))

  // The saved draft remains clean while switching scope/search (no new dirty state or requests).
  const requestsBefore = server.calls.length
  const scopeSelect = scopeSelectFor(runtime.tree)
  runtime.act(() => scopeSelect.props.onChange({ target: { value: '*' } }))
  assert.equal(textOf(runtime.tree).includes(zh.dirty), false)
  assert.equal(server.calls.length, requestsBefore)
})

test('整面板：master 关闭（enabled=false / disableEnabled=false）时提示保留并仍可编辑三态；保存载荷仍带 enabled=false', async () => {
  runtime.reset()
  client.fakeWindow.localStorage.clear()
  client.fakeWindow.confirm = () => true
  const server = createPanelServer({
    stow: stowState({ config: { enabled: false, mode: 'lazy', rules: [{ match: 'gamma' }], keep: [] } }),
    disable: applyDisabledToState({ ...disableState(), enabled: false }, { 'preset-a': ['beta'], 'preset-b': [], '*': [] }),
  })
  runtime.fetchHandler = server.handler
  runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
  await runtime.settle()
  let text = textOf(runtime.tree)
  assert.ok(text.includes(zh.disabledBanner))
  assert.ok(text.includes(zh.disableOffBanner))
  // One UI master switch only (Enable toolbox); disableEnabled has no editing control.
  const switches = collect(runtime.tree, (node) => node.type === 'button' && node.props.role === 'switch')
  assert.equal(switches.length, 1)
  assert.equal(switches[0].props['aria-checked'], false)
  // Config intent is still displayed even though both masters are off.
  assert.equal(triChecked(runtime.tree, 'gamma'), zh.triStowed)
  assert.equal(triChecked(runtime.tree, 'beta'), zh.triDisabled)
  assert.ok(text.includes('共 3 个 · 可见 1 · 收起 1 · 禁用 1'))

  // Both kinds of tri-state edits are allowed while masters are off.
  runtime.act(() => triButtonFor(runtime.tree, 'alpha', zh.triStowed).props.onClick())
  assert.ok(textOf(runtime.tree).includes(zh.dirty))
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triStowed)
  runtime.act(() => triButtonFor(runtime.tree, 'alpha', zh.triDisabled).props.onClick())
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)
  runtime.act(() => saveButtons(runtime.tree)[0].props.onClick())
  const posts = server.calls.filter((call) => call.method === 'POST')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, {
    enabled: false,
    mode: 'lazy',
    rules: [{ match: 'gamma' }, { match: 'alpha' }],
    keep: [],
    disabled: { 'preset-a': ['beta', 'alpha'] },
  })
  await runtime.settle()
  text = textOf(runtime.tree)
  assert.ok(text.includes(zh.saved))
  assert.ok(text.includes(zh.disabledBanner))
  assert.ok(text.includes(zh.disableOffBanner))
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)
})

test('整面板：通过 "*" 继承禁用的行清除时先确认；取消不改草稿，确认后移除 own+"*" 并统一保存', async () => {
  runtime.reset()
  client.fakeWindow.localStorage.clear()
  const server = createPanelServer({
    disable: applyDisabledToState(disableState(), { 'preset-a': ['beta'], 'preset-b': [], '*': ['alpha'] }),
  })
  runtime.fetchHandler = server.handler
  const confirmCalls = []
  let confirmAnswer = false
  client.fakeWindow.confirm = (message) => { confirmCalls.push(message); return confirmAnswer }
  runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
  await runtime.settle()
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)

  // Cancel: no draft change, no save button enabled, no request.
  runtime.act(() => triButtonFor(runtime.tree, 'alpha', zh.triVisible).props.onClick())
  assert.equal(confirmCalls.length, 1)
  assert.ok(confirmCalls[0].includes('alpha'))
  assert.ok(confirmCalls[0].includes('全局兜底'))
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)
  assert.equal(textOf(runtime.tree).includes(zh.dirty), false)
  assert.ok(saveButtons(runtime.tree).every((node) => node.props.disabled === true))
  assert.equal(server.calls.filter((call) => call.method === 'POST').length, 0)

  // Confirm: alpha becomes visible (removed from "*" and from own bucket); still draft-only.
  confirmAnswer = true
  runtime.act(() => triButtonFor(runtime.tree, 'alpha', zh.triVisible).props.onClick())
  assert.equal(confirmCalls.length, 2)
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triVisible)
  assert.ok(textOf(runtime.tree).includes(zh.dirty))
  assert.equal(server.calls.filter((call) => call.method === 'POST').length, 0)
  // preset-a own bucket still has beta; "*" is empty now.
  assert.equal(triChecked(runtime.tree, 'beta'), zh.triDisabled)

  runtime.act(() => saveButtons(runtime.tree)[0].props.onClick())
  const posts = server.calls.filter((call) => call.method === 'POST')
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0].body, {
    enabled: true, mode: 'auto', rules: [], keep: [],
    disabled: { 'preset-a': ['beta'] },
  })
  await runtime.settle()
  assert.ok(textOf(runtime.tree).includes(zh.saved))
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triVisible)
  client.fakeWindow.confirm = () => true
})

test('整面板：任一 GET 失败都显示加载失败+重试；重试成功后进入编辑', async () => {
  for (const failingPath of [STOW_STATE_URL, DISABLE_STATE_URL]) {
    runtime.reset()
    client.fakeWindow.localStorage.clear()
    client.fakeWindow.confirm = () => true
    const counts = new Map()
    runtime.fetchHandler = async (path, init) => {
      assert.equal(init.method, 'GET')
      if (path !== STOW_STATE_URL && path !== DISABLE_STATE_URL) throw new Error(`unexpected GET ${path}`)
      const count = (counts.get(path) || 0) + 1
      counts.set(path, count)
      if (path === failingPath && count === 1) return jsonResponse({ ok: false, error: 'host down' }, 503)
      return jsonResponse(path === STOW_STATE_URL ? stowState() : disableState())
    }
    runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
    await runtime.settle()
    let text = textOf(runtime.tree)
    assert.ok(text.includes('加载失败：host down'), `expected ${failingPath} failure to surface`)
    assert.equal(radioGroups(runtime.tree).length, 0)
    const retry = collect(runtime.tree, (node) => node.type === 'button' && textOf(node) === zh.retry)
    assert.equal(retry.length, 1)
    runtime.act(() => retry[0].props.onClick())
    await runtime.settle()
    text = textOf(runtime.tree)
    assert.equal(radioGroups(runtime.tree).length, 3)
    assert.equal(text.includes('加载失败：host down'), false)
    assert.ok(text.includes('共 3 个 · 可见 2 · 收起 0 · 禁用 1'))
  }
})

test('整面板：有未保存修改时刷新/重新加载先确认；取消保留草稿，确认后丢弃草稿并重新 GET 两者', async () => {
  runtime.reset()
  client.fakeWindow.localStorage.clear()
  const server = createPanelServer({})
  runtime.fetchHandler = server.handler
  const confirmCalls = []
  let confirmAnswer = false
  client.fakeWindow.confirm = (message) => { confirmCalls.push(message); return confirmAnswer }
  runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
  await runtime.settle()
  assert.equal(radioGroups(runtime.tree).length, 3)
  const getCount = () => server.calls.filter((call) => call.method === 'GET').length
  assert.equal(getCount(), 2)

  runtime.act(() => triButtonFor(runtime.tree, 'alpha', zh.triDisabled).props.onClick())
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)
  assert.ok(textOf(runtime.tree).includes(zh.dirty))

  // Refresh with confirmation cancelled: request count unchanged, draft kept.
  runtime.act(() => refreshButtons(runtime.tree)[0].props.onClick())
  assert.equal(confirmCalls.length, 1)
  assert.equal(confirmCalls[0], zh.discardConfirm)
  assert.equal(getCount(), 2)
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)
  assert.ok(textOf(runtime.tree).includes(zh.dirty))

  // Confirm discard: both GETs run again and the unsaved draft is replaced by server state.
  confirmAnswer = true
  runtime.act(() => refreshButtons(runtime.tree)[0].props.onClick())
  await runtime.settle()
  assert.equal(confirmCalls.length, 2)
  assert.equal(getCount(), 4)
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triVisible)
  assert.equal(textOf(runtime.tree).includes(zh.dirty), false)
  assert.equal(server.calls.filter((call) => call.method === 'POST').length, 0)
  client.fakeWindow.confirm = () => true
})

test('整面板：保存失败保留草稿、按钮恢复可用并显示错误；重新保存可成功', async () => {
  runtime.reset()
  client.fakeWindow.localStorage.clear()
  client.fakeWindow.confirm = () => true
  let failOnce = true
  const server = createPanelServer({
    onConfig: () => {
      if (failOnce === true) {
        return jsonResponse({ ok: false, error: 'disk full' }, 500)
      }
      return undefined
    },
  })
  runtime.fetchHandler = server.handler
  runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
  await runtime.settle()
  runtime.act(() => triButtonFor(runtime.tree, 'alpha', zh.triDisabled).props.onClick())
  runtime.act(() => saveButtons(runtime.tree)[0].props.onClick())
  await runtime.settle()
  let text = textOf(runtime.tree)
  assert.ok(text.includes('保存失败：disk full'))
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled) // draft kept
  assert.ok(saveButtons(runtime.tree).every((node) => node.props.disabled === false))
  assert.equal(text.includes(zh.saving), false)
  assert.equal(server.calls.filter((call) => call.method === 'GET').length, 2) // no refresh after failure

  // Retry saving succeeds with the same draft and resets the baseline.
  failOnce = false
  runtime.act(() => saveButtons(runtime.tree)[0].props.onClick())
  await runtime.settle()
  text = textOf(runtime.tree)
  assert.ok(text.includes(zh.saved))
  assert.equal(text.includes(zh.dirty), false)
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)
  const posts = server.calls.filter((call) => call.method === 'POST')
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[1].body.disabled, { 'preset-a': ['beta', 'alpha'] })
})

// ---------------------------------------------------------------------------
// Dictionary / locale / cleanup checks
// ---------------------------------------------------------------------------

test('整面板：三态切换触及 stow 上限时显示已有上限错误，草稿（包括禁用 bucket）保持原样', async () => {
  runtime.reset()
  client.fakeWindow.localStorage.clear()
  client.fakeWindow.confirm = () => true
  const rules = Array.from({ length: 100 }, (_, index) => ({ match: `other_${index}` }))
  const server = createPanelServer({
    stow: stowState({ config: { enabled: true, mode: 'auto', rules, keep: [] } }),
    disable: applyDisabledToState(disableState(), { 'preset-a': ['beta', 'alpha'], 'preset-b': [], '*': [] }),
  })
  runtime.fetchHandler = server.handler
  runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
  await runtime.settle()
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled)
  assert.equal(textOf(runtime.tree).includes(zh.dirty), false)

  runtime.act(() => triButtonFor(runtime.tree, 'alpha', zh.triStowed).props.onClick())
  const text = textOf(runtime.tree)
  assert.ok(text.includes('规则数已达上限 100，未做修改。'))
  assert.equal(triChecked(runtime.tree, 'alpha'), zh.triDisabled) // buckets were not cleared
  assert.equal(text.includes(zh.dirty), false)
  assert.ok(saveButtons(runtime.tree).every((node) => node.props.disabled === true))
  assert.equal(server.calls.filter((call) => call.method === 'POST').length, 0)
})

test('locale 订阅：语言切换后基本设置/作用域/三态控件（含 memo 的 ToolRow）全部换为英文', async () => {
  let language = 'zh'
  const listeners = []
  const registered = []
  const locale = {
    bind() { return (key) => (language === 'en' ? en[key] : zh[key]) },
    register(namespace, dictionaries) {
      assert.equal(namespace, 'dsh-toolbox')
      assert.ok(dictionaries.zh && dictionaries.en)
      return () => {}
    },
    subscribe(listener) {
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index !== -1) listeners.splice(index, 1)
      }
    },
  }
  const slots = {
    inject(name, callback) { return callback() },
    register(options, component) { registered.push({ options, component }); return () => {} },
  }
  client.apply({
    get(name) {
      if (name === 'slots') return slots
      if (name === 'locale') return locale
      return undefined
    },
    effect(fn) { return fn() },
  })
  assert.ok(registered.length >= 1)
  runtime.reset()
  client.fakeWindow.localStorage.clear()
  client.fakeWindow.confirm = () => true
  const server = createPanelServer({})
  runtime.fetchHandler = server.handler
  runtime.mount(runtime.react.createElement(ToolboxSettingsPanel))
  await runtime.settle()
  let text = textOf(runtime.tree)
  assert.ok(text.includes(zh.basicTitle))
  assert.ok(text.includes(zh.scopeLabel))
  assert.ok(text.includes(zh.triVisible))
  assert.equal(text.includes(en.basicTitle), false)
  assert.equal(listeners.length, 1)

  language = 'en'
  runtime.act(() => { for (const listener of listeners.slice()) listener() })
  text = textOf(runtime.tree)
  assert.ok(text.includes(en.basicTitle))
  assert.ok(text.includes(en.scopeLabel))
  assert.ok(text.includes(en.catalogTitle))
  assert.ok(text.includes(en.triVisible))
  assert.ok(text.includes(en.triStowed))
  assert.ok(text.includes(en.triDisabled))
  assert.equal(text.includes(zh.basicTitle), false)
  assert.equal(text.includes(zh.triVisible), false)
  assert.equal(scopeSelectFor(runtime.tree, tEn).props['aria-label'], en.scopeLabel)
  assert.equal(triChecked(runtime.tree, 'alpha', tEn), en.triVisible)
  assert.ok(text.includes('Host warning one')) // raw Host warnings are not translated

  // Restore the fallback translator for any later test.
  language = 'zh'
  client.apply({ get() { return undefined }, effect(fn) { return fn() } })
})

test('zh/en 字典键完全一致，源码中所有 t(...) 使用的键在两种语言里都存在且非空', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of Object.keys(zh)) {
    assert.equal(typeof zh[key], 'string', `zh.${key} must be a string`)
    assert.equal(typeof en[key], 'string', `en.${key} must be a string`)
    assert.ok(zh[key].length > 0, `zh.${key} must not be empty`)
    assert.ok(en[key].length > 0, `en.${key} must not be empty`)
  }
  const used = new Set([...client.source.matchAll(/\bt\(\s*"([A-Za-z0-9_]+)"/g)].map((match) => match[1]))
  // Keys selected dynamically by mode/status/tristate lookups or error objects.
  for (const key of [
    'modeDescAuto', 'modeDescLazy', 'modeDescProxy', 'modeInvalid',
    'triVisible', 'triStowed', 'triDisabled', 'limitRules', 'limitKeep',
  ]) used.add(key)
  for (const key of used) {
    assert.ok(Object.hasOwn(zh, key), `missing zh dictionary key: ${key}`)
    assert.ok(Object.hasOwn(en, key), `missing en dictionary key: ${key}`)
  }
  // Tri-state / scope / warning copy.
  assert.equal(zh.scopeLabel, '禁用作用域')
  assert.equal(en.scopeLabel, 'Disable scope')
  assert.equal(zh.scopeFallback, '全局兜底（所有预设）')
  assert.equal(en.scopeFallback, 'Global fallback (all presets)')
  assert.equal(zh.triVisible, '可见')
  assert.equal(zh.triStowed, '收起')
  assert.equal(zh.triDisabled, '禁用')
  assert.equal(en.triVisible, 'Visible')
  assert.equal(en.triStowed, 'Stowed')
  assert.equal(en.triDisabled, 'Disabled')
  assert.equal(zh.catalogStats, '共 {n} 个 · 可见 {v} · 收起 {s} · 禁用 {d}')
  assert.equal(en.catalogStats, '{n} total · {v} visible · {s} stowed · {d} disabled')
  assert.equal(interpolate(zh.catalogStats, { n: 5, v: 2, s: 1, d: 2 }), '共 5 个 · 可见 2 · 收起 1 · 禁用 2')
  assert.equal(zh.searchPlaceholder, '按名称或描述搜索')
  assert.equal(en.searchPlaceholder, 'Search by name or description')
  assert.equal(zh.noSummary, '（无描述）')
  assert.equal(en.noSummary, '(no description)')
  assert.equal(zh.charsCount, '{n} 字符')
  assert.equal(en.charsCount, '{n} chars')
  assert.equal(interpolate(zh.charsCount, { n: '1,200' }), '1,200 字符')
  assert.equal(interpolate(en.charsCount, { n: '1,200' }), '1,200 chars')
  assert.ok(zh.charsHint.includes('模型可见定义'))
  assert.ok(zh.charsHint.includes('4 字符/token'))
  assert.ok(en.charsHint.includes('Model-visible definition'))
  assert.ok(en.charsHint.includes('4 chars/token'))
  assert.equal(interpolate(zh.triGroupLabel, { name: 'alpha' }), '切换 alpha 的状态')
  assert.ok(zh.triClearGlobalConfirm.includes('{name}'))
  assert.ok(zh.disableOffBanner.includes('暂不生效'))
  assert.ok(en.disableOffBanner.includes('not active right now'))
  assert.ok(zh.disabledBanner.includes('仍保留'))
  assert.ok(en.disabledBanner.includes('still shown'))
  assert.ok(zh.enableDesc.includes('暂停收起'))
  assert.ok(en.enableDesc.includes('paused'))
})

test('locale/*.json 可解析，meta.description 只陈述三态与 toolbox_open 功能', () => {
  const zhDoc = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'))
  const enDoc = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'))
  assert.equal(zhDoc.meta.title, '工具箱')
  assert.equal(enDoc.meta.title, 'Toolbox')
  for (const doc of [zhDoc, enDoc]) {
    assert.equal(typeof doc.meta.description, 'string')
    assert.ok(doc.meta.description.length > 40)
  }
  for (const phrase of ['可见', '收起', '禁用', 'toolbox_open', '预设']) {
    assert.ok(zhDoc.meta.description.includes(phrase), `zh description should mention ${phrase}`)
  }
  for (const phrase of ['visible', 'stowed', 'disabled', 'toolbox_open', 'preset']) {
    assert.ok(enDoc.meta.description.includes(phrase), `en description should mention ${phrase}`)
  }
  for (const phrase of ['KV 缓存', 'disableEnabled', 'PTC', '提示词前缀', 'toolUpdate', '实测', '已验证']) {
    assert.equal(zhDoc.meta.description.includes(phrase), false, `zh description should not mention implementation detail: ${phrase}`)
  }
  for (const phrase of ['KV cache', 'disableEnabled', 'PTC', 'prompt prefix', 'toolUpdate', 'measured', 'verified']) {
    assert.equal(enDoc.meta.description.includes(phrase), false, `en description should not mention implementation detail: ${phrase}`)
  }
  for (const phrase of ['两个标签', '收起工具」「禁用工具', '即时生效并保存', '自动保存', '收起规则', '添加规则', '可编辑摘要']) {
    assert.equal(zhDoc.meta.description.includes(phrase), false, `zh description still mentions old UI: ${phrase}`)
  }
  for (const phrase of ['two tabs', 'Stow tools and Disable tools', 'save immediately', 'auto-save', 'stow rules', 'one-click rules']) {
    assert.equal(enDoc.meta.description.includes(phrase), false, `en description still mentions old UI: ${phrase}`)
  }
})

test('客户端源码与字典已清理旧规则/旧双标签/旧禁用自动保存代码，保留三态新实现', () => {
  const removedSourceTokens = [
    'RuleCard', 'RulesCard', 'KeepCard', 'keepText', 'focusRuleId',
    'rule/add', 'rule/update', 'rule/remove', 'rule/move', 'draft/keep',
    'badgeKeep', 'badgeStowed', 'badgeVisible', 'reservedTitle',
    'addRule', 'rulesTitle', 'keepTitle', 'invalidSummary', 'tooManyRules', 'tooManyKeep',
    'tbx-rule', 'tbx-badge', 'tbx-textarea', 'tbx-list',
    '按名称或摘要搜索', 'Search by name or summary',
    // Old dsh-tool-disable port and the short-lived two-tab shell.
    'td-root', 'td-card', 'td-switch', 'td-grid', 'td-warn-box', 'td-btn',
    'injectStyle', 'tool-disable-api', 'dsh-tool-disable/settings', 'ToolDisablePanel', 'SIZE_HINT',
    'tbx-dis-', 'tbx-tab', 'tbx-tabs', 'tabStow', 'tabDisable', 'tabsLabel',
    'DisablePanel', 'DisableToolCard', 'StowPanel', 'disablePresetKey', 'DISABLE_FALLBACK_KEY',
    'effectiveDisabled', 'toggleDisabledName', 'formatDisableChars', 'disableSizeSummary',
    'disAutoSaveHint', 'disFeatureOff', 'disSaved', 'disSaving', 'disFallbackTitle', 'disPresetLabel',
    'toolSwitchLabel', 'statusVisible', 'statusStowed', 'statusReserved', 'catalogStatsDisabled',
  ]
  for (const token of removedSourceTokens) {
    assert.equal(client.source.includes(token), false, `client/index.js still contains ${token}`)
  }
  const removedKeys = [
    'invalidSummary', 'rulesTitle', 'rulesCount', 'savedMatched', 'addRule', 'ruleTitle',
    'ruleMatchCount', 'ruleNoMatch', 'moveUp', 'moveDown', 'remove', 'matchLabel',
    'matchPlaceholder', 'matchRequired', 'matchTooLong', 'summaryLabel', 'summaryPlaceholder',
    'summaryTooLong', 'ruleModeLabel', 'ruleModeInherit', 'rulesEmpty', 'orderHint',
    'tooManyRules', 'keepTitle', 'keepDesc', 'keepLabel', 'keepPlaceholder', 'keepStats',
    'keepLineTooLong', 'tooManyKeep', 'badgeKeep', 'badgeStowed', 'badgeVisible', 'reservedTitle',
    'tabStow', 'tabDisable', 'tabsLabel', 'catalogStatsDisabled', 'toolSwitchLabel',
    'statusVisible', 'statusStowed', 'statusReserved',
    'disAutoSaveHint', 'disFeatureOff', 'disLoadFailed', 'disLoadFailedGeneric', 'disBadState',
    'disSaveFailed', 'disSaving', 'disSaved', 'disPresetLabel', 'disPresetSelectAria',
    'disPresetEmptyOption', 'disSearchLabel', 'disSearchPlaceholder', 'disRefreshing',
    'disDisabledCount', 'disPresetSectionTitle', 'disNoPresets', 'disPickPreset', 'disPresetNoTools',
    'disNoSearchResult', 'disFallbackTitle', 'disFallbackHint', 'disFallbackNoTools', 'disCharsUnit',
    'disSizeHint', 'disSizeSummary', 'disSizeSummaryHidden', 'disCardTitle', 'disCardTitleWithSize',
    'disToolEnabledLabel', 'disToolDisabledLabel',
  ]
  for (const key of removedKeys) {
    assert.equal(Object.hasOwn(zh, key), false, `zh still has old key ${key}`)
    assert.equal(Object.hasOwn(en, key), false, `en still has old key ${key}`)
  }
  // Positive shape of the new single-list implementation.
  assert.ok(client.source.includes('.tbx-switch{'))
  assert.ok(client.source.includes('.tbx-tristate{'))
  assert.ok(client.source.includes('.tbx-tristate-option:focus-visible'))
  assert.ok(client.source.includes('role: "radiogroup"'))
  assert.ok(client.source.includes('role: "radio"'))
  assert.ok(client.source.includes('t("noSummary")'))
  assert.ok(client.source.includes('.tbx-tool-main{'))
  assert.ok(client.source.includes('.tbx-tool-summary{'))
  assert.ok(client.source.includes('function setToolTriState('))
  assert.ok(client.source.includes('function buildUnifiedPayload('))
  assert.ok(client.source.includes('/toolbox-api/disable/state'))
  assert.ok(client.source.includes('dsh-tool-disable:selected-preset'))
  assert.equal(client.source.match(/document\.createElement\("style"\)/g)?.length, 1)
  assert.equal(client.source.includes('POST","disabled') || client.source.includes('disable/state", "POST"'), false)
  // No textarea or custom-description/summary/rule editor came back.
  assert.equal(client.source.includes('"textarea"'), false)
  assert.equal(client.source.includes('summaryPlaceholder'), false)
  assert.equal(client.source.includes('keepPlaceholder'), false)
})
