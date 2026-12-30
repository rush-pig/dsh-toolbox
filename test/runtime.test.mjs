import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from '../src/runtime.js'
import { createToolboxTools, OPEN_TOOL_NAME, CALL_TOOL_NAME } from '../src/tools.js'
import { normalizeConfig } from '../src/rules.js'
const tool = (name, description = `${name} tool`) => ({ name, description, parameters: { type: 'object', properties: {} } })
const DOCKER = [tool('docker_ps', 'List containers. More text'), tool('docker_run', 'Run a container.'), tool('read_file', 'Read a file.')]; const cfg = (over = {}) => normalizeConfig(over)
// 假宿主：全局注册（registered）+ 每个 Agent 自己层注册（layers）+ Agent 作用域限制
// （restrictions，own 层不受限制）。原生根用 nativeAllow 模拟 allow 白名单；
// setPresentation() 模拟预设切换后宿主换到 PTC 根（getAll 只暴露 run_code）。
function makeHarness(config = {}, { tools: initial = [], llm, records, nativeAllow } = {}) {
  const registered = [...initial]; const layers = new WeakMap(); const restrictions = new WeakMap(); const presentations = new WeakMap()
  const executeCalls = []; const warnings = []; const agentMap = new Map(); const changeListeners = new Set()
  let executeImpl
  const layerOf = (agent) => layers.get(agent) ?? []
  const restrictionsOf = (agent) => restrictions.get(agent) ?? []
  const allowed = (name) => nativeAllow === undefined || nativeAllow.includes(name)
  const admits = (agent, name) => restrictionsOf(agent).every((r) => (r.allow === undefined || r.allow.has(name)) && (r.deny === undefined || !r.deny.has(name)))
  const effectiveMap = (agent) => {
    const map = new Map()
    for (const t of registered) if (allowed(t.name) && admits(agent, t.name)) map.set(t.name, t)
    for (const t of layerOf(agent)) map.set(t.name, t)
    return map
  }
  const isPtc = (agent) => presentations.get(agent) === 'ptc'
  const runCode = tool('run_code')
  const emitToolsChange = () => { for (const listener of [...changeListeners]) { try { listener() } catch { /* ignore */ } } }
  const toolsService = {
    getAll: (scope) => {
      if (scope === undefined) return [...registered]
      if (isPtc(scope)) return [runCode]
      return [...effectiveMap(scope).values()].filter((t) => allowed(t.name))
    },
    get: (name, scope) => {
      if (scope === undefined) return registered.find((t) => t.name === name)
      if (isPtc(scope)) return name === 'run_code' ? runCode : undefined
      if (!allowed(name)) return undefined
      return effectiveMap(scope).get(name)
    },
    visible: (scope) => (scope === undefined ? new Map(registered.map((t) => [t.name, t])) : effectiveMap(scope)),
    names: (scope) => {
      const restrictable = new Set(registered.map((t) => t.name))
      return { restrictable, known: new Set([...restrictable, ...(scope === undefined ? [] : layerOf(scope).map((t) => t.name))]) }
    },
    getRegistration: (name, scope) => {
      if (scope === undefined) return registered.find((t) => t.name === name)
      const own = layerOf(scope).find((t) => t.name === name)
      if (own !== undefined) return own
      if (!admits(scope, name)) return undefined
      return registered.find((t) => t.name === name)
    },
    async execute(input) { executeCalls.push(input); if (!executeImpl) throw new Error('fake execute not configured'); return executeImpl(input) },
  }
  const agentsService = { get: (id) => agentMap.get(id), list: () => [...agentMap.values()] }
  const ctx = { tools: toolsService, agents: agentsService, get: (name) => (name === 'tools' ? toolsService : name === 'agents' ? agentsService : name === 'llm' ? llm : undefined) }
  const store = records ?? new WeakMap(); const runtime = createRuntime({ ctx, config: cfg(config), warn: (m) => warnings.push(m), records: store })
  function makeRestriction(agent, filter) {
    if (filter === null || typeof filter !== 'object') throw new Error('tools.restrict() expects a filter object')
    if (filter.allow === undefined && filter.deny === undefined) throw new Error('tools.restrict({}) is a no-op')
    const names = [...(filter.allow ?? []), ...(filter.deny ?? [])]
    if (names.includes('run_code')) throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"')
    const inherited = new Set(registered.map((t) => t.name))
    const unknown = (filter.allow ?? []).filter((name) => !inherited.has(name))
    if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tool "${unknown[0]}"`)
    const compiled = {
      ...(filter.allow !== undefined ? { allow: new Set(filter.allow) } : {}),
      ...(filter.deny !== undefined ? { deny: new Set(filter.deny) } : {}),
    }
    restrictions.get(agent).push(compiled)
    emitToolsChange()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = restrictions.get(agent).indexOf(compiled)
      if (index !== -1) restrictions.get(agent).splice(index, 1)
      emitToolsChange()
    }
  }
  function makeAgent(id, { current, header, options, presentation } = {}) {
    const agent = {
      id,
      options: options ?? { provider: 'test-provider', model: 'test-model' },
      model: { current: () => current },
      session: { id, requestHeader: () => header },
      ctx: {},
    }
    layers.set(agent, [])
    restrictions.set(agent, [])
    if (presentation !== undefined) presentations.set(agent, presentation)
    agent.ctx.tools = {
      register(t) {
        const layer = layers.get(agent)
        if (layer.some((x) => x.name === t.name)) throw new Error(`tool "${t.name}" is already registered in this scope`)
        layer.push(t)
        emitToolsChange()
        let disposed = false
        return () => {
          if (disposed) return
          disposed = true
          const i = layer.indexOf(t)
          if (i !== -1) layer.splice(i, 1)
          emitToolsChange()
        }
      },
      restrict: (filter) => makeRestriction(agent, filter),
      getAll: (scope) => toolsService.getAll(scope ?? agent),
      get: (name, scope) => toolsService.get(name, scope ?? agent),
      getRegistration: (name, scope) => toolsService.getRegistration(name, scope ?? agent),
      visible: (scope) => toolsService.visible(scope ?? agent),
      names: (scope) => toolsService.names(scope ?? agent),
    }
    agentMap.set(id, agent)
    return agent
  }
  return {
    runtime, store, registered, executeCalls, warnings, makeAgent,
    setExecute: (fn) => { executeImpl = fn },
    layer: (agent) => layerOf(agent).map((t) => t.name),
    visible: (agent) => agent.ctx.tools.getAll(agent).map((t) => t.name),
    programTools: (agent) => [...effectiveMap(agent).keys()].sort(),
    denied: (agent) => {
      const out = new Set()
      for (const r of restrictionsOf(agent)) for (const name of r.deny ?? []) out.add(name)
      return [...out].sort()
    },
    restrictionCount: (agent) => restrictionsOf(agent).length,
    setPresentation: (agent, kind) => { presentations.set(agent, kind); emitToolsChange() },
    onToolsChange: (fn) => { changeListeners.add(fn); return () => changeListeners.delete(fn) },
  }
}

test('isHidden: rules hide, reserved names and keep patterns never hide', () => {
  const h = makeHarness({ rules: [{ match: 'docker_*' }, { match: 'toolbox_*' }, { match: 'run_code' }], keep: ['docker_start', 'git_*'] }); assert.equal(h.runtime.isHidden('docker_ps'), true)
  assert.equal(h.runtime.isHidden('docker_run'), true)
  for (const name of ['docker_start', 'git_status', 'toolbox_open', 'toolbox_call', 'run_code', 'read_file', '', undefined]) {
    assert.equal(h.runtime.isHidden(name), false, String(name))
  }
})

test('installs a scoped stow restriction and hides matched tools', () => {
  const h = makeHarness({ rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const agent = h.makeAgent('a1'); const record = h.runtime.installAgent(agent); assert.ok(record)
  assert.equal(record.agent, agent); assert.equal(record.owner, h.runtime); assert.equal(record.bypass, false); assert.ok(record.active instanceof Set); assert.ok(record.cache instanceof Map); assert.equal(record.kind, undefined)
  assert.equal(h.store.get(agent), record); assert.equal(h.restrictionCount(agent), 1); assert.deepEqual(h.denied(agent), ['docker_ps', 'docker_run'])
  assert.equal(h.runtime.installAgent(agent), record) // 幂等
  assert.equal(h.restrictionCount(agent), 1); assert.deepEqual(h.visible(agent), ['read_file']); assert.equal(h.warnings.length, 0)
})

test('detects PTC roots without installing a stow restriction, and turns native probe/restrict failures into warnings only', () => {
  const h = makeHarness({ rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const ptc = h.makeAgent('ptc', { presentation: 'ptc' }); const ptcRecord = h.runtime.installAgent(ptc)
  assert.ok(ptcRecord); assert.equal(ptcRecord.kind, 'ptc'); assert.deepEqual(h.visible(ptc), ['run_code']); assert.equal(h.restrictionCount(ptc), 0); assert.ok(h.programTools(ptc).includes('docker_ps')); assert.equal(h.warnings.length, 0)
  assert.equal(h.store.get(ptc), ptcRecord); assert.equal(h.runtime.installAgent(null), undefined); assert.equal(h.runtime.installAgent({ id: 'no-ctx' }), undefined); assert.equal(h.warnings.length, 0)
  const h2 = makeHarness({ rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const probe = h2.makeAgent('probe')
  h2.runtime.ctx.tools.getAll = () => { throw new Error('no root installed') }
  assert.equal(h2.runtime.installAgent(probe), undefined); assert.match(h2.warnings.at(-1), /no root installed/)
  // restrict 抛错只告警：记录仍安装，但工具不被隐藏
  const h3 = makeHarness({ rules: [{ match: 'docker_*' }] }, { tools: DOCKER })
  const bad = h3.makeAgent('bad')
  bad.ctx.tools.restrict = () => { throw new Error('restrict boom') }
  const badRecord = h3.runtime.installAgent(bad)
  assert.ok(badRecord); assert.match(h3.warnings.at(-1), /restrict boom/); assert.ok(h3.visible(bad).includes('docker_ps'))
  const h4 = makeHarness({ rules: [{ match: 'docker_*' }] }, { tools: DOCKER })
  const rt = createRuntime({ ctx: h4.runtime.ctx, config: cfg({ rules: [{ match: 'docker_*' }] }), warn: () => { throw new Error('warn exploded') }, records: new WeakMap() })
  const a = h4.makeAgent('a')
  a.ctx.tools.restrict = () => { throw new Error('boom') }
  assert.doesNotThrow(() => rt.installAgent(a))
})

test('lazy open activates a stowed tool for the next step', async () => {
  const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const agent = h.makeAgent('a')
  h.runtime.installAgent(agent)
  assert.deepEqual(h.visible(agent), ['read_file']); const docs = await h.runtime.open(agent, 'docker_ps'); assert.match(docs, /^Tool: docker_ps/m); assert.match(docs, /Summary: List containers\./)
  assert.match(docs, /"properties"/); assert.match(docs, /next step/i); assert.match(docs, /same batch/); assert.deepEqual(h.visible(agent).sort(), ['docker_ps', 'read_file'])
  assert.equal(h.store.get(agent).active.has('docker_ps'), true); const again = await h.runtime.open(agent, 'docker_ps'); assert.match(again, /already active/i)
  assert.doesNotMatch(again, /next step/i); assert.equal(h.store.get(agent).active.has('docker_run'), false)
})

test('proxy open returns docs without activating the tool', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const agent = h.makeAgent('a')
  h.runtime.installAgent(agent)
  const docs = await h.runtime.open(agent, 'docker_ps'); assert.match(docs, /toolbox_call/); assert.match(docs, /"tool":"docker_ps"/); assert.equal(h.store.get(agent).active.size, 0)
  assert.deepEqual(h.visible(agent), ['read_file']); assert.equal(await h.runtime.open(agent, 'docker_ps'), docs)
})

test('auto mode resolves toolUpdate, caches it per controller, and picks lazy or proxy', async () => {
  const calls = []; const llm = { async resolveModelInfo(provider, model) { calls.push(`${provider}/${model}`); return { toolUpdate: 'addition-only' } } }
  const h = makeHarness({ mode: 'auto', rules: [{ match: 'docker_*' }] }, { tools: DOCKER, llm }); const a = h.makeAgent('a', { current: { provider: 'deepseek', model: 'chat' } })
  h.runtime.installAgent(a)
  const record = h.store.get(a); assert.match(await h.runtime.open(a, 'docker_ps'), /next step/i); const cached = record.cache.get('deepseek\u0000chat'); assert.ok(cached instanceof Promise)
  assert.equal(await cached, true)
  await h.runtime.open(a, 'docker_run')
  assert.equal(calls.length, 1); assert.equal(record.active.has('docker_run'), true); const b = h.makeAgent('b', { current: { provider: 'deepseek', model: 'chat' } })
  h.runtime.installAgent(b)
  await h.runtime.open(b, 'docker_ps')
  assert.equal(calls.length, 2) // 每个 controller 独立缓存
  assert.equal(h.store.get(b).cache.size, 1)
  const h2 = makeHarness({ mode: 'auto', rules: [{ match: 'docker_*' }] }, { tools: DOCKER, llm: { async resolveModelInfo() { return { toolUpdate: 'in-history' } } } })
  const c = h2.makeAgent('c', { current: { provider: 'p', model: 'm' } })
  h2.runtime.installAgent(c)
  assert.match(await h2.runtime.open(c, 'docker_ps'), /next step/i)
})

test('auto falls back to proxy when route support is missing, unsupported, or errors', async () => {
  for (const [impl, warnText] of [
    [async () => ({}), undefined],
    [async () => ({ toolUpdate: 'unknown-mode' }), undefined],
    [async () => { throw new Error('llm down') }, 'llm down'],
  ]) {
    const h = makeHarness({ mode: 'auto', rules: [{ match: 'docker_*' }] }, { tools: DOCKER, llm: { resolveModelInfo: impl } }); const a = h.makeAgent('a', { current: { provider: 'p', model: 'm' } })
    h.runtime.installAgent(a)
    assert.match(await h.runtime.open(a, 'docker_ps'), /toolbox_call/); assert.equal(h.store.get(a).active.size, 0)
    if (warnText) { assert.equal(h.warnings.length, 1); assert.match(h.warnings[0], /llm down/) }
    else assert.equal(h.warnings.length, 0)
  }
})

test('route resolution falls back to header config and options; incomplete routes are unsupported', async () => {
  const seen = []; const llm = { async resolveModelInfo(provider, model) { seen.push(`${provider}/${model}`); return { toolUpdate: 'in-history' } } }
  let h = makeHarness({ mode: 'auto', rules: [{ match: 'docker_*' }] }, { tools: DOCKER, llm }); let a = h.makeAgent('a', { header: { config: { provider: 'h', model: 'hm' }, tools: [] } })
  h.runtime.installAgent(a)
  assert.match(await h.runtime.open(a, 'docker_ps'), /next step/i)
  h = makeHarness({ mode: 'auto', rules: [{ match: 'docker_*' }] }, { tools: DOCKER, llm })
  a = h.makeAgent('b', { options: { provider: 'o', model: 'om' } })
  h.runtime.installAgent(a)
  assert.match(await h.runtime.open(a, 'docker_ps'), /next step/i); assert.deepEqual(seen, ['h/hm', 'o/om'])
  h = makeHarness({ mode: 'auto', rules: [{ match: 'docker_*' }] }, { tools: DOCKER })
  a = h.makeAgent('c', { options: {} })
  h.runtime.installAgent(a)
  assert.equal(await h.runtime.supportsToolUpdate(a), false)
  a = h.makeAgent('d', { current: { provider: 'p', model: 'm' } })
  h.runtime.installAgent(a)
  assert.equal(await h.runtime.supportsToolUpdate(a), false) // 无 llm
  assert.match(await h.runtime.open(a, 'docker_ps'), /toolbox_call/)
})

test('explicit rule and global modes override auto detection without calling llm', async () => {
  let calls = 0; const llm = { async resolveModelInfo() { calls += 1; return { toolUpdate: 'addition-only' } } }
  let h = makeHarness({ mode: 'auto', rules: [{ match: 'docker_*', mode: 'proxy' }] }, { tools: DOCKER, llm }); let a = h.makeAgent('a', { current: { provider: 'p', model: 'm' } })
  h.runtime.installAgent(a)
  assert.match(await h.runtime.open(a, 'docker_ps'), /toolbox_call/)
  h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*', mode: 'lazy' }] }, { tools: DOCKER, llm })
  a = h.makeAgent('b', { current: { provider: 'p', model: 'm' } })
  h.runtime.installAgent(a)
  assert.match(await h.runtime.open(a, 'docker_ps'), /next step/i); assert.equal(calls, 0)
  h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*', mode: 'auto' }, { match: 'docker_ps', mode: 'proxy' }] }, { tools: DOCKER, llm: { async resolveModelInfo() { calls += 1; return {} } } })
  a = h.makeAgent('c', { current: { provider: 'p2', model: 'm2' } })
  h.runtime.installAgent(a)
  assert.match(await h.runtime.open(a, 'docker_run'), /toolbox_call/); assert.equal(calls, 1); assert.match(await h.runtime.open(a, 'docker_ps'), /toolbox_call/); assert.equal(calls, 1)
  assert.equal(await h.runtime.modeFor(a, { mode: 'lazy' }), 'lazy')
})

test('open rejects unknown, visible, control, empty names and unwrapped agents', async () => {
  const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const agent = h.makeAgent('a')
  h.runtime.installAgent(agent)
  await assert.rejects(h.runtime.open(agent, 'nope'), /Unknown tool "nope".*catalog/i); await assert.rejects(h.runtime.open(agent, 'read_file'), /already directly available/i)
  await assert.rejects(h.runtime.open(agent, 'toolbox_open'), /control tool/i); await assert.rejects(h.runtime.open(agent, 'toolbox_call'), /control tool/i)
  await assert.rejects(h.runtime.open(agent, 'run_code'), /control tool/i); await assert.rejects(h.runtime.open(agent, ''), /non-empty/); await assert.rejects(h.runtime.open(agent, 42), /non-empty/)
  await assert.rejects(h.runtime.open(h.makeAgent('unwrapped'), 'docker_ps'), /unavailable/i)
})

test('proxy call dispatches one nested call with exec.callId, JSON arguments, agent and signal only', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const agent = h.makeAgent('a')
  h.runtime.installAgent(agent)
  h.setExecute(async (input) => ({ results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }], additionalContexts: [], concluded: false }))
  const signal = new AbortController().signal; const exec = { agent, signal, callId: 'call-1' }; const out = await h.runtime.call(agent, 'docker_ps', { all: true }, exec)
  assert.deepEqual(out, { content: [{ type: 'text', text: 'ok' }] }); assert.equal(h.executeCalls.length, 1); const input = h.executeCalls[0]
  assert.deepEqual(Object.keys(input).sort(), ['agent', 'calls', 'signal']); assert.equal(input.agent, agent); assert.equal(input.signal, signal)
  assert.ok(!('toolStep' in input) && !('log' in input)); assert.equal(input.calls.length, 1)
  assert.deepEqual(input.calls[0], { type: 'tool-call', id: 'call-1', name: 'docker_ps', arguments: '{"all":true}' })
  await h.runtime.call(agent, 'docker_run', {}, { agent, signal, callId: 'call-2' })
  assert.equal(h.executeCalls[1].calls[0].id, 'call-2'); assert.equal(h.executeCalls[1].calls[0].arguments, '{}'); assert.equal(h.executeCalls[1].signal, signal)
})

test('proxy call lifts the stow deny only during the nested call and refcounts concurrent calls', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const agent = h.makeAgent('a')
  h.runtime.installAgent(agent)
  let during = null
  let release
  const gate = new Promise((resolve) => { release = resolve })
  h.setExecute(async (input) => {
    during = { visible: h.visible(agent).includes(input.calls[0].name), denied: h.denied(agent).slice() }
    await gate
    return { results: [{ result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }], additionalContexts: [], concluded: false }
  })
  const first = h.runtime.call(agent, 'docker_ps', {}, { agent, callId: 'c1' })
  const second = h.runtime.call(agent, 'docker_ps', {}, { agent, callId: 'c2' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(during.visible, true)
  assert.ok(!during.denied.includes('docker_ps'))
  assert.ok(during.denied.includes('docker_run')) // 其它收起工具仍隐藏
  release()
  await Promise.all([first, second])
  assert.ok(!h.visible(agent).includes('docker_ps'))
  assert.ok(h.denied(agent).includes('docker_ps'))
  // 嵌套执行抛错也恢复
  let threw = null
  h.setExecute(async () => { threw = h.visible(agent).includes('docker_run'); throw new Error('execute boom') })
  await assert.rejects(h.runtime.call(agent, 'docker_run', {}, { agent, callId: 'c3' }), /execute boom/)
  assert.equal(threw, true)
  assert.ok(!h.visible(agent).includes('docker_run'))
})

test('proxy call forwards additionalContexts and concludeTurn, and reports empty output', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const agent = h.makeAgent('a')
  h.runtime.installAgent(agent)
  const contexts = [{ role: 'user', content: 'ctx-1' }, { role: 'user', content: 'ctx-2' }]
  h.setExecute(async () => ({ results: [{ result: { isError: false, content: [{ type: 'text', text: 'done' }] } }], additionalContexts: contexts, concluded: true }))
  const deferred = []; let concluded = 0; const exec = { agent, signal: new AbortController().signal, callId: 'c1', deferContext: (c) => deferred.push(c), concludeTurn: () => { concluded += 1 } }
  assert.deepEqual(await h.runtime.call(agent, 'docker_ps', {}, exec), { content: [{ type: 'text', text: 'done' }] }); assert.deepEqual(deferred, contexts); assert.equal(concluded, 1)
  h.setExecute(async () => ({ results: [{ result: { isError: false, content: [] } }], additionalContexts: contexts, concluded: true }))
  assert.deepEqual(await h.runtime.call(agent, 'docker_ps', {}, { agent, signal: exec.signal, callId: 'c2' }), { content: [{ type: 'text', text: 'Tool completed with no output.' }] }); let touched = 0
  h.setExecute(async () => ({ results: [{ result: { isError: false, content: [{ type: 'text', text: 'x' }] } }], additionalContexts: [], concluded: false }))
  await h.runtime.call(agent, 'docker_ps', {}, { agent, callId: 'c3', deferContext: () => { touched += 1 }, concludeTurn: () => { touched += 1 } })
  assert.equal(touched, 0)
})

test('proxy call preserves successful content blocks and normalizes failed results', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const agent = h.makeAgent('a')
  h.runtime.installAgent(agent)
  const signal = new AbortController().signal; const image = [{ type: 'text', text: 'caption' }, { type: 'image', data: 'abc', mimeType: 'image/png' }]
  const fail = (result) => h.setExecute(async () => ({ results: [{ result }], additionalContexts: [], concluded: false }))
  fail({ isError: false, content: image })
  const ok = await h.runtime.call(agent, 'docker_ps', {}, { agent, signal, callId: 'c' })
  assert.equal(ok.content, image) // 原样返回同一数组（含 image block）
  fail({ isError: true, content: [{ type: 'text', text: 'Error: first' }, { type: 'image', data: 'x' }, { type: 'text', text: 'second' }], error: { message: 'ignored' } })
  await assert.rejects(h.runtime.call(agent, 'docker_ps', {}, { agent, signal }), (error) => error instanceof Error && error.message === 'first\nsecond')
  fail({ isError: true, content: [], error: { message: 'Error: denied' } })
  await assert.rejects(h.runtime.call(agent, 'docker_ps', {}, { agent, signal }), (error) => error.message === 'denied')
  fail({ isError: true, content: [] })
  await assert.rejects(h.runtime.call(agent, 'docker_ps', {}, { agent, signal }), (error) => error.message === 'tool call failed')
  fail({ isError: false, content: [] })
  await h.runtime.call(agent, 'docker_ps', {}, { agent, signal })
  h.setExecute(async () => ({ results: [], additionalContexts: [], concluded: false }))
  await assert.rejects(h.runtime.call(agent, 'docker_ps', {}, { agent, signal }), /returned no result/)
})

test('proxy call rejects lazy, visible, control, unknown and unwrapped targets and non-object arguments', async () => {
  const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const a = h.makeAgent('a')
  h.runtime.installAgent(a)
  await assert.rejects(h.runtime.call(a, 'docker_ps', {}, { agent: a }), (error) => /lazy mode/.test(error.message) && /toolbox_open/.test(error.message) && /next step/.test(error.message))
  await h.runtime.open(a, 'docker_ps')
  await assert.rejects(h.runtime.call(a, 'docker_ps', {}, { agent: a }), /lazy mode/); assert.equal(h.executeCalls.length, 0)
  const p = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const b = p.makeAgent('b')
  p.runtime.installAgent(b)
  await assert.rejects(p.runtime.call(b, 'toolbox_open', {}, { agent: b }), /control tool/); await assert.rejects(p.runtime.call(b, 'run_code', {}, { agent: b }), /control tool/)
  await assert.rejects(p.runtime.call(b, 'read_file', {}, { agent: b }), /directly available/); await assert.rejects(p.runtime.call(b, 'missing', {}, { agent: b }), /Unknown tool/)
  for (const bad of [null, [], 'x', 3, true]) await assert.rejects(p.runtime.call(b, 'docker_run', bad, { agent: b }), /arguments/)
  await assert.rejects(p.runtime.call(p.makeAgent('unwrapped'), 'docker_run', {}, { agent: b }), /unavailable/i); assert.equal(p.executeCalls.length, 0)
})

test('a legacy header without both control tools activates nothing; a toolbox header restores only hidden names', async () => {
  const tools = [tool('docker_a'), tool('docker_b'), tool('docker_c'), tool('read_file')]; const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools })
  // 旧 header：全部工具可见时写入，没有工具箱两个控制工具 → 不得激活任何隐藏工具
  const legacy = h.makeAgent('legacy', { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'docker_a' }, { name: 'docker_b' }, { name: 'read_file' }] } })
  const legacyRecord = h.runtime.installAgent(legacy); assert.equal(legacyRecord.active.size, 0); assert.deepEqual(h.visible(legacy), ['read_file'])
  // 只含其中一个控制工具也不恢复
  const half = h.makeAgent('half', { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'docker_a' }, { name: 'toolbox_open' }] } })
  assert.equal(h.runtime.installAgent(half).active.size, 0)
  // 同时含 toolbox_open 与 toolbox_call 的 header 才恢复：只加当前被收起的名字
  const a = h.makeAgent('a', { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'docker_a' }, { name: 'read_file' }, { name: 'toolbox_open' }, { name: 'toolbox_call' }, { name: 'unknown_tool' }] } })
  h.runtime.installAgent(a)
  const record = h.store.get(a); assert.deepEqual([...record.active].sort(), ['docker_a']); assert.ok(h.visible(a).includes('docker_a')); assert.ok(!h.visible(a).includes('docker_b'))
  assert.match(await h.runtime.open(a, 'docker_a'), /already active/i)
})

test('unload lifts the stow restriction, and a reloaded runtime reuses the record', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER })
  const a = h.makeAgent('a', { header: { config: { provider: 'p', model: 'm' }, tools: [{ name: 'docker_ps' }, { name: 'toolbox_open' }, { name: 'toolbox_call' }] } }); const first = h.runtime.installAgent(a)
  assert.ok(!h.visible(a).includes('docker_run'))
  assert.ok(h.visible(a).includes('docker_ps')) // 从工具箱 header 恢复的 active 立即可见
  assert.ok(first.active.has('docker_ps'))
  first.cache.set('p\u0000m', Promise.resolve(true))
  // 卸载前把 header 改成空的：重载后 active 必须保留，不能靠 header 重建
  a.session.requestHeader = () => ({ tools: [] })
  h.runtime.disposeAll()
  // 限制撤销；store 保留 record；active 不清
  assert.equal(h.restrictionCount(a), 0); assert.equal(h.store.get(a), first); assert.equal(first.owner, null); assert.equal(first.bypass, true)
  assert.deepEqual([...first.active], ['docker_ps']); assert.equal(first.cache.size, 0); assert.equal(h.runtime.live.size, 0); assert.deepEqual(h.visible(a).sort(), ['docker_ps', 'docker_run', 'read_file'])
  assert.equal(h.runtime.controllerFor(a), undefined)
  // 重载：复用 record，恢复隐藏与 active，缓存为空
  const rt2 = createRuntime({ ctx: h.runtime.ctx, config: cfg({ mode: 'proxy', rules: [{ match: 'docker_*' }] }), warn: (m) => h.warnings.push(m), records: h.store })
  const second = rt2.installAgent(a); assert.equal(second, first)
  assert.equal(second.owner, rt2); assert.equal(second.bypass, false)
  assert.deepEqual([...second.active], ['docker_ps']); assert.equal(second.cache.size, 0); assert.ok(!h.visible(a).includes('docker_run')); assert.ok(h.visible(a).includes('docker_ps'))
  assert.ok(h.visible(a).includes('read_file')); assert.equal(rt2.live.size, 1); assert.equal(h.restrictionCount(a), 1)
  await assert.rejects(h.runtime.open(a, 'docker_ps'), /unavailable/i) // 旧 runtime 不再拥有
  assert.match(await rt2.open(a, 'docker_run'), /toolbox_call/)
  assert.ok(!h.visible(a).includes('docker_run')) // proxy 不激活
  assert.match(rt2.catalogFor({ scope: a }), /docker_ps/)
})

test('reloading keeps lazily opened tools active and prunes names no longer hidden', async () => {
  const store = new WeakMap(); const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER, records: store })
  const a = h.makeAgent('a'); const first = h.runtime.installAgent(a); assert.equal(first.active.size, 0) // 旧/空 header 不激活
  await h.runtime.open(a, 'docker_ps'); assert.deepEqual([...first.active], ['docker_ps'])
  h.runtime.disposeAll(); assert.deepEqual([...first.active], ['docker_ps']) // disposeAll 不清 active
  // 重载：active 保留
  const rt2 = createRuntime({ ctx: h.runtime.ctx, config: cfg({ mode: 'lazy', rules: [{ match: 'docker_*' }] }), warn: (m) => h.warnings.push(m), records: store }); const second = rt2.installAgent(a)
  assert.equal(second, first); assert.deepEqual([...second.active], ['docker_ps']); assert.deepEqual(h.visible(a).sort(), ['docker_ps', 'read_file'])
  // 配置变化：docker_ps 不再隐藏 → 从 active 剔除；docker_run 仍隐藏但不因重载被误激活
  rt2.disposeAll()
  const rt3 = createRuntime({ ctx: h.runtime.ctx, config: cfg({ mode: 'lazy', rules: [{ match: 'docker_run' }] }), warn: (m) => h.warnings.push(m), records: store }); const third = rt3.installAgent(a)
  assert.equal(third, first); assert.equal(third.active.size, 0); assert.deepEqual(h.visible(a).sort(), ['docker_ps', 'read_file'])
  await rt3.open(a, 'docker_run'); assert.deepEqual(h.visible(a).sort(), ['docker_ps', 'docker_run', 'read_file'])
  rt3.disposeAll()
  // 再换回全量规则：docker_run 的 active 保留，docker_ps 不被重新激活
  const rt4 = createRuntime({ ctx: h.runtime.ctx, config: cfg({ mode: 'lazy', rules: [{ match: 'docker_*' }] }), warn: (m) => h.warnings.push(m), records: store }); const fourth = rt4.installAgent(a)
  assert.equal(fourth, first); assert.deepEqual([...fourth.active], ['docker_run']); assert.deepEqual(h.visible(a).sort(), ['docker_run', 'read_file'])
})

test('forgetAgent removes the record and store entry and lifts the stow restriction', () => {
  const h = makeHarness({ rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const a = h.makeAgent('a'); const record = h.runtime.installAgent(a); assert.equal(h.runtime.live.size, 1)
  h.runtime.forgetAgent(a)
  assert.equal(h.runtime.controllers.get(a), undefined); assert.equal(h.runtime.live.size, 0); assert.equal(h.store.get(a), undefined); assert.equal(h.restrictionCount(a), 0)
  assert.equal(record.owner, null); assert.equal(record.bypass, true); assert.deepEqual(h.visible(a).sort(), ['docker_ps', 'docker_run', 'read_file'])
  assert.doesNotThrow(() => h.runtime.forgetAgent(a)); assert.doesNotThrow(() => h.runtime.forgetAgent(null))
})

test('catalog lists every stowed tool sorted and stable, by scope agent or session id', async () => {
  const tools = [tool('docker_b', 'B tool. Extra.'), tool('docker_a', 'A tool.'), tool('read_file', 'Read.')]
  const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*', summary: 'Docker management' }] }, { tools }); const a = h.makeAgent('a')
  h.runtime.installAgent(a)
  const first = h.runtime.catalogFor({ scope: a }); assert.match(first, /# Stowed tools/); const names = [...first.matchAll(/^- `([^`]+)`:/gm)].map((m) => m[1])
  assert.deepEqual(names, ['docker_a', 'docker_b']); assert.match(first, /Docker management/); assert.doesNotMatch(first, /read_file/)
  assert.equal(h.runtime.catalogFor({ session: { id: 'a' } }), first); assert.equal(h.runtime.catalogFor({ session: { id: 'missing' } }), ''); assert.equal(h.runtime.catalogFor(undefined), '')
  await h.runtime.open(a, 'docker_a')
  assert.equal(h.runtime.catalogFor({ scope: a }), first) // 激活后目录不变
  const plain = makeHarness({ rules: [{ match: 'nothing_*' }] }, { tools }); const c = plain.makeAgent('c')
  plain.runtime.installAgent(c)
  assert.equal(plain.runtime.catalogFor({ scope: c }), ''); assert.equal(plain.runtime.catalogFor({ scope: plain.makeAgent('d') }), '')
})

test('control tool definitions expose required schemas, host, render and execute glue', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const agent = h.makeAgent('a')
  h.runtime.installAgent(agent)
  const { openTool, callTool } = createToolboxTools(h.runtime)
  assert.equal(OPEN_TOOL_NAME, 'toolbox_open'); assert.equal(CALL_TOOL_NAME, 'toolbox_call'); assert.equal(openTool.name, 'toolbox_open'); assert.equal(callTool.name, 'toolbox_call')
  for (const definition of [openTool, callTool]) {
    assert.equal(definition.host, 'independent'); assert.equal('timeoutMs' in definition, false); assert.equal('isConcurrencySafe' in definition, false)
    assert.equal(typeof definition.execute, 'function')
  }
  assert.deepEqual(openTool.parameters, { type: 'object', additionalProperties: false, properties: { name: { type: 'string', description: 'Exact tool name from the stowed tools catalog.' } }, required: ['name'] })
  assert.deepEqual(openTool.output.schema, { type: 'string' }); assert.deepEqual(callTool.output.schema, {}); assert.deepEqual(callTool.parameters.required, ['tool'])
  assert.equal(callTool.parameters.properties.tool.type, 'string'); assert.equal(callTool.parameters.properties.arguments.type, 'object')
  assert.equal(callTool.parameters.properties.arguments.additionalProperties, true); await assert.rejects(openTool.execute({ name: 'docker_ps' }, {}), /agent/i)
  await assert.rejects(callTool.execute({ tool: 'docker_ps' }, {}), /agent/i); const docs = await openTool.execute({ name: 'docker_ps' }, { agent }); assert.match(docs, /Tool: docker_ps/)
  assert.deepEqual(openTool.output.render({ name: 'docker_ps' }, docs), [{ type: 'text', text: docs }])
  h.setExecute(async (input) => ({ results: [{ callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }], additionalContexts: [], concluded: false }))
  const out = await callTool.execute({ tool: 'docker_run' }, { agent, signal: new AbortController().signal, callId: 'c1' }); assert.deepEqual(out, { content: [{ type: 'text', text: 'ok' }] })
  assert.equal(h.executeCalls.at(-1).calls[0].arguments, '{}'); assert.equal(h.executeCalls.at(-1).calls[0].id, 'c1')
  assert.deepEqual(callTool.output.render({ tool: 'docker_run' }, out), out.content); assert.deepEqual(callTool.output.render({}, {}), [{ type: 'text', text: 'Tool completed with no output.' }])
  assert.deepEqual(callTool.output.render({}, { content: [] }), [])
})

test('zero-match rules warn once per agent; matching rules do not emit that warning', () => {
  const h = makeHarness({ rules: [{ match: 'nothing_*' }] }, { tools: DOCKER }); const a = h.makeAgent('a'); const record = h.runtime.installAgent(a)
  assert.ok(record); assert.equal(h.warnings.length, 1); assert.match(h.warnings[0], /the configured rules do not match any currently registered tool for agent "a"; check rule match patterns/)
  assert.equal(h.runtime.installAgent(a), record); assert.equal(h.warnings.length, 1)
  const b = h.makeAgent('b'); h.runtime.installAgent(b); h.runtime.installAgent(b); assert.equal(h.warnings.filter((line) => /do not match any currently registered tool/.test(line)).length, 2)
  const good = makeHarness({ rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); good.runtime.installAgent(good.makeAgent('c')); assert.equal(good.warnings.length, 0)
})

test('control tools follow the root presentation and are released/re-registered across unload and reload', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const { openTool, callTool } = createToolboxTools(h.runtime); h.runtime.attachControlTools({ openTool, callTool })
  const a = h.makeAgent('a'); const record = h.runtime.installAgent(a); assert.ok(record); assert.deepEqual(record.controlDisposers.length, 2)
  assert.deepEqual(h.layer(a).sort(), ['toolbox_call', 'toolbox_open']); assert.deepEqual(h.visible(a).sort(), ['read_file', 'toolbox_call', 'toolbox_open'])
  // PTC 根：只注册 toolbox_open，不替换根
  const ptc = h.makeAgent('ptc', { presentation: 'ptc' }); const ptcRecord = h.runtime.installAgent(ptc); assert.ok(ptcRecord)
  assert.deepEqual(h.layer(ptc), ['toolbox_open']); assert.deepEqual(h.visible(ptc), ['run_code'])
  assert.ok(h.programTools(ptc).includes('toolbox_open')); assert.ok(!h.programTools(ptc).includes('toolbox_call')); assert.ok(h.programTools(ptc).includes('read_file')); assert.ok(h.programTools(ptc).includes('docker_ps')); assert.equal(h.restrictionCount(ptc), 0)
  // 同一会话根切换：原生 -> PTC -> 原生
  h.setPresentation(a, 'ptc'); h.runtime.refreshAll()
  assert.equal(record.kind, 'ptc'); assert.deepEqual(h.layer(a), ['toolbox_open']); assert.deepEqual(h.visible(a), ['run_code']); assert.ok(h.programTools(a).includes('toolbox_open')); assert.ok(h.programTools(a).includes('docker_ps')); assert.equal(h.restrictionCount(a), 0)
  h.setPresentation(a, 'native'); h.runtime.refreshAll()
  assert.equal(record.kind, undefined); assert.deepEqual(h.layer(a).sort(), ['toolbox_call', 'toolbox_open']); assert.ok(!h.visible(a).includes('docker_ps')); assert.ok(h.visible(a).includes('read_file'))
  // 卸载：释放控制工具并撤销限制；store 保留 record
  h.runtime.disposeAll(); assert.equal(record.controlDisposers.length, 0); assert.deepEqual(h.layer(a), []); assert.equal(h.restrictionCount(a), 0)
  assert.deepEqual(h.visible(a).sort(), ['docker_ps', 'docker_run', 'read_file']); assert.equal(record.owner, null); assert.equal(record.bypass, true)
  // 重载（同一共享 store，新 runtime 重新 attach）：复用 record，控制工具重新注册
  const rt2 = createRuntime({ ctx: h.runtime.ctx, config: cfg({ mode: 'proxy', rules: [{ match: 'docker_*' }] }), warn: (m) => h.warnings.push(m), records: h.store }); rt2.attachControlTools(createToolboxTools(rt2))
  const second = rt2.installAgent(a); assert.equal(second, record)
  assert.deepEqual(h.layer(a).sort(), ['toolbox_call', 'toolbox_open']); assert.equal(record.controlDisposers.length, 2); assert.deepEqual(h.visible(a).sort(), ['read_file', 'toolbox_call', 'toolbox_open'])
  assert.match(await rt2.open(a, 'docker_ps'), /toolbox_call/)
  // Agent 销毁：释放控制工具并删除 record
  rt2.forgetAgent(a); assert.equal(record.controlDisposers.length, 0); assert.deepEqual(h.layer(a), []); assert.equal(h.store.get(a), undefined); assert.equal(h.restrictionCount(a), 0)
})

test('a control-tool registration failure rolls back and demotes the record for retry', () => {
  const h = makeHarness({ rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); h.runtime.attachControlTools(createToolboxTools(h.runtime))
  const a = h.makeAgent('a'); const originalRegister = a.ctx.tools.register
  a.ctx.tools.register = (t) => { if (t.name === 'toolbox_call') throw new Error('register boom'); return originalRegister(t) }
  assert.equal(h.runtime.installAgent(a), undefined)
  const stored = h.store.get(a); assert.ok(stored); assert.equal(stored.owner, null); assert.equal(stored.bypass, true)
  assert.equal(stored.controlDisposers.length, 0); assert.deepEqual(h.layer(a), []); assert.equal(h.runtime.live.size, 0); assert.equal(h.runtime.controllers.get(a), undefined)
  assert.match(h.warnings.join('\n'), /register boom/); assert.ok(h.visible(a).includes('docker_ps')); assert.ok(h.visible(a).includes('read_file')); assert.ok(!h.visible(a).includes('toolbox_open'))
  // 冲突解除后重试：复用已存入的 record，控制工具注册成功并重新隐藏
  a.ctx.tools.register = originalRegister; const retry = h.runtime.installAgent(a); assert.equal(retry, stored); assert.equal(retry.owner, h.runtime)
  assert.deepEqual(h.layer(a).sort(), ['toolbox_call', 'toolbox_open']); assert.ok(!h.visible(a).includes('docker_ps')); assert.ok(h.visible(a).includes('toolbox_open'))
})

test('tools excluded by the native root allowlist stay hidden after unload and reuse, and are not catalogued or openable', async () => {
  const secret = tool('secret_tool', 'Secret tool'); const allow = ['docker_ps', 'docker_run', 'read_file']
  const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools: [...DOCKER, secret], nativeAllow: allow })
  const a = h.makeAgent('a'); const record = h.runtime.installAgent(a); assert.ok(record)
  assert.deepEqual(h.visible(a).sort(), ['read_file']); assert.ok(!h.visible(a).includes('secret_tool'))
  const text = h.runtime.catalogFor({ scope: a }); assert.match(text, /docker_ps/); assert.doesNotMatch(text, /secret_tool/)
  await assert.rejects(h.runtime.open(a, 'secret_tool'), /Unknown tool "secret_tool"/)
  await assert.rejects(h.runtime.call(a, 'secret_tool', {}, { agent: a }), /Unknown tool "secret_tool"/)
  await h.runtime.open(a, 'docker_ps'); assert.ok(!h.visible(a).includes('secret_tool')) // lazy 激活其他工具也不会暴露白名单外工具
  h.runtime.disposeAll(); assert.ok(!h.visible(a).includes('secret_tool')); assert.deepEqual(h.visible(a).sort(), ['docker_ps', 'docker_run', 'read_file']) // 撤销限制后仍受根白名单限制
  // 重载恢复隐藏与 active
  const rt2 = createRuntime({ ctx: h.runtime.ctx, config: cfg({ mode: 'lazy', rules: [{ match: 'docker_*' }] }), warn: (m) => h.warnings.push(m), records: h.store }); const second = rt2.installAgent(a)
  assert.equal(second, record); assert.ok(!h.visible(a).includes('secret_tool')); assert.deepEqual(h.visible(a).sort(), ['docker_ps', 'read_file'])
  await assert.rejects(rt2.open(a, 'secret_tool'), /Unknown tool "secret_tool"/)
})

test('tools registered later are hidden on refresh and can be opened normally', async () => {
  const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER }); const a = h.makeAgent('a'); const record = h.runtime.installAgent(a)
  assert.equal(record.kind, undefined)
  h.registered.push(tool('docker_new', 'New tool. Extra.')); h.runtime.refreshAll(); assert.ok(!h.visible(a).includes('docker_new'))
  assert.match(h.runtime.catalogFor({ scope: a }), /docker_new/); assert.match(await h.runtime.open(a, 'docker_new'), /next step/i); assert.ok(h.visible(a).includes('docker_new'))
  // 晚注册且不触发 tools/change：目录渲染时刷新也能隐藏
  h.registered.push(tool('docker_late', 'Late tool. Extra.'))
  assert.match(h.runtime.catalogFor({ scope: a }), /docker_late/); assert.ok(!h.visible(a).includes('docker_late'))
})

test('explicit open/call use the current definition after a same-name replacement; the catalog follows', async () => {
  const first = tool('docker_ps', 'First version')
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: [first, tool('read_file')] })
  const a = h.makeAgent('a'); const record = h.runtime.installAgent(a)
  assert.match(h.runtime.catalogFor({ scope: a }), /First version/)
  h.registered[0] = tool('docker_ps', 'Second version')
  const docs = await h.runtime.open(a, 'docker_ps')
  assert.match(docs, /Second version/)
  assert.match(record.stow.definitions.get('docker_ps').description, /Second version/)
  assert.match(h.runtime.catalogFor({ scope: a }), /Second version/)
  let current
  h.setExecute(async () => {
    current = h.runtime.readTools().get('docker_ps', a)?.description ?? h.runtime.readTools().getRegistration('docker_ps', a)?.description
    return { results: [{ result: { isError: false, content: [] } }], additionalContexts: [], concluded: false }
  })
  await h.runtime.call(a, 'docker_ps', {}, { agent: a, callId: 'c1' })
  assert.match(current, /Second version/)
})

test('a native root allow list that hides the control tools suspends stow until it exposes them', () => {
  const allow = ['docker_ps', 'docker_run', 'read_file']
  const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER, nativeAllow: allow })
  h.runtime.attachControlTools(createToolboxTools(h.runtime))
  const a = h.makeAgent('a'); const record = h.runtime.installAgent(a)
  assert.ok(record)
  assert.equal(record.stowSuspended, true)
  assert.equal(h.restrictionCount(a), 0)
  assert.ok(h.visible(a).includes('docker_ps'))
  assert.equal(h.visible(a).includes('toolbox_open'), false)
  assert.match(h.warnings.join('\n'), /does not expose the toolbox control tools/)
  assert.equal(h.runtime.catalogFor({ scope: a }), '')
  allow.push('toolbox_open', 'toolbox_call')
  h.runtime.refreshAll()
  assert.equal(record.stowSuspended, false)
  assert.equal(h.restrictionCount(a), 1)
  assert.ok(!h.visible(a).includes('docker_ps'))
  assert.ok(h.visible(a).includes('toolbox_open'))
  assert.match(h.runtime.catalogFor({ scope: a }), /docker_ps/)
})

test('a stowed tool excluded by the native root allow list is not reported openable', async () => {
  const allow = ['docker_run', 'read_file', 'toolbox_open', 'toolbox_call']
  const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER, nativeAllow: allow })
  h.runtime.attachControlTools(createToolboxTools(h.runtime))
  const a = h.makeAgent('a'); const record = h.runtime.installAgent(a)
  assert.equal(record.stowSuspended, false)
  assert.ok(!h.visible(a).includes('docker_ps'))
  assert.ok(!h.runtime.catalogFor({ scope: a }).includes('docker_ps'))
  await assert.rejects(h.runtime.open(a, 'docker_ps'), /Unknown tool/)
  await assert.rejects(h.runtime.call(a, 'docker_ps', {}, { agent: a }), /Unknown tool/)
})

test('an Agent-own tool shadowing a stow-matched name stays visible and is not treated as stowed', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER })
  const a = h.makeAgent('a')
  const own = tool('docker_ps', 'Agent own docker')
  a.ctx.tools.register(own)
  const record = h.runtime.installAgent(a)
  assert.equal(record.stow.shadowed.has('docker_ps'), true)
  assert.ok(h.visible(a).includes('docker_ps'))
  assert.ok(!h.visible(a).includes('docker_run'))
  const catalog = h.runtime.catalogFor({ scope: a })
  assert.match(catalog, /docker_run/)
  assert.doesNotMatch(catalog, /docker_ps/)
  assert.match(await h.runtime.open(a, 'docker_run'), /docker_run/)
  await assert.rejects(h.runtime.call(a, 'docker_ps', {}, { agent: a }), /already directly available/)
})

test('a pending temporary lift from a retired runtime does not corrupt the new runtime transient count', async () => {
  const h = makeHarness({ mode: 'proxy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER })
  const a = h.makeAgent('a'); const signal = new AbortController().signal
  h.runtime.installAgent(a)
  const pending = []
  h.setExecute((input) => new Promise((resolve) => {
    pending.push({ input, resolve: () => resolve({ results: [{ result: { isError: false, content: [{ type: 'text', text: 'ok' }] } }], additionalContexts: [], concluded: false }) })
  }))
  const p1 = h.runtime.call(a, 'docker_ps', {}, { agent: a, callId: 'c1', signal })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(pending.length, 1)
  h.runtime.disposeAll()
  const rt2 = createRuntime({ ctx: h.runtime.ctx, config: cfg({ mode: 'proxy', rules: [{ match: 'docker_*' }] }), warn: (m) => h.warnings.push(m), records: h.store })
  rt2.installAgent(a)
  const p2 = rt2.call(a, 'docker_ps', {}, { agent: a, callId: 'c2', signal })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(pending.length, 2)
  const record = h.store.get(a)
  assert.equal(record.stow.transient.get('docker_ps'), 1)
  pending[0].resolve()
  await p1
  assert.equal(record.stow.transient.get('docker_ps'), 1) // rt1 的 finally 不能扣掉 rt2 的计数
  assert.ok(!h.denied(a).includes('docker_ps'))
  pending[1].resolve()
  await p2
  assert.equal(record.stow.transient.get('docker_ps') ?? 0, 0)
  assert.ok(h.denied(a).includes('docker_ps'))
})

test('PTC stow keeps lazily opened native tools active across a root switch', async () => {
  const h = makeHarness({ mode: 'lazy', rules: [{ match: 'docker_*' }] }, { tools: DOCKER })
  const a = h.makeAgent('a')
  const record = h.runtime.installAgent(a)
  await h.runtime.open(a, 'docker_ps')
  assert.equal(record.active.has('docker_ps'), true)
  h.setPresentation(a, 'ptc')
  h.runtime.refreshAll()
  assert.equal(record.kind, 'ptc')
  assert.equal(record.active.has('docker_ps'), true)
  assert.equal(h.restrictionCount(a), 0)
  assert.ok(h.programTools(a).includes('docker_ps'))
  assert.ok(h.programTools(a).includes('docker_run'))
  h.setPresentation(a, 'native')
  h.runtime.refreshAll()
  assert.equal(record.kind, undefined)
  assert.ok(h.visible(a).includes('docker_ps'))
  assert.ok(!h.visible(a).includes('docker_run'))
})
