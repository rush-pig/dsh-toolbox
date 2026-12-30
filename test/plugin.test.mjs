import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/plugin.js'
import { getAgentRoots } from '../src/runtime.js'

const tool = (name, description = `${name} tool`) => ({ name, description, parameters: { type: 'object', properties: {} } })

// 假宿主：记录 effect disposer、on 监听、systemPrompt 段；全局注册（registered）与每个 Agent
// 自己层（layers）分开，Agent 作用域支持 tools.restrict（own 层不受限制）。控制工具只能
// 注册到 Agent 自己的层（agent.ctx.tools.register）；全局 toolsService.register 一旦被调用
// 就让测试失败。setPresentation 模拟预设切换后宿主换到 PTC 根。
function createWorld({ tools = [], logger } = {}) {
  const registered = [...tools]
  const layers = new WeakMap()
  const restrictions = new WeakMap()
  const presentations = new WeakMap()
  const registerCalls = []
  let globalRegisterCalls = 0
  const sections = []
  const listeners = new Map()
  const effects = []
  const warnings = []
  const routes = []
  const agents = []
  const layerOf = (agent) => layers.get(agent) ?? []
  const restrictionsOf = (agent) => restrictions.get(agent) ?? []
  const isPtc = (agent) => presentations.get(agent) === 'ptc'
  const runCode = tool('run_code')
  const admits = (agent, name) => restrictionsOf(agent).every((r) => (r.allow === undefined || r.allow.has(name)) && (r.deny === undefined || !r.deny.has(name)))
  const effectiveMap = (agent) => {
    const map = new Map()
    for (const t of registered) if (admits(agent, t.name)) map.set(t.name, t)
    for (const t of layerOf(agent)) map.set(t.name, t)
    return map
  }
  const emitEvent = (event, ...args) => { for (const handler of [...(listeners.get(event) ?? [])]) handler(...args) }
  const emitToolsChange = () => emitEvent('tools/change')
  const agentsService = { get: (id) => agents.find((a) => a.id === id), list: () => [...agents] }
  const systemPrompt = {
    section(definition) {
      sections.push(definition)
      return () => { const i = sections.indexOf(definition); if (i !== -1) sections.splice(i, 1) }
    },
    getSectionOrder(name) {
      if (name !== 'MCP_SERVERS') throw new Error(`unexpected section name: ${name}`)
      return 3100
    },
  }
  const toolsService = {
    register(t) { globalRegisterCalls += 1; throw new Error(`unexpected global tool registration: ${t.name}`) },
    getAll: (scope) => {
      if (scope === undefined) return [...registered]
      if (isPtc(scope)) return [runCode]
      return [...effectiveMap(scope).values()]
    },
    get: (name, scope) => {
      if (scope === undefined) return registered.find((t) => t.name === name)
      if (isPtc(scope)) return name === 'run_code' ? runCode : undefined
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
    async execute() { throw new Error('not used in plugin tests') },
  }
  const webServer = {
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index !== -1) routes.splice(index, 1)
      }
    },
  }
  const services = { tools: toolsService, systemPrompt, agents: agentsService, webServer }
  const ctx = {
    get: (name) => services[name],
    tools: toolsService, systemPrompt, agents: agentsService,
    logger: logger ?? { warn: (line) => warnings.push(line) },
    inject(_names, run) { return run() },
    effect(fn, label) {
      const result = fn()
      const entry = { label, dispose: typeof result === 'function' ? result : () => {} }
      effects.push(entry)
      return entry.dispose
    },
    on(event, handler) {
      const set = listeners.get(event) ?? new Set()
      listeners.set(event, set)
      set.add(handler)
      return () => set.delete(handler)
    },
  }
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
  function addAgent(id, { current, header, options, presentation } = {}) {
    const agent = { id, options: options ?? { provider: 'p', model: 'm' }, model: { current: () => current }, session: { id, requestHeader: () => header }, ctx: {} }
    layers.set(agent, [])
    restrictions.set(agent, [])
    if (presentation !== undefined) presentations.set(agent, presentation)
    agent.ctx.tools = {
      register(t) {
        const layer = layers.get(agent)
        if (layer.some((x) => x.name === t.name)) throw new Error(`tool "${t.name}" is already registered in this scope`)
        layer.push(t)
        registerCalls.push({ agent, tool: t })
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
    agents.push(agent)
    return agent
  }
  return {
    ctx, registered, registerCalls, sections, listeners, effects, warnings, routes, agents, addAgent, services,
    get globalRegisterCalls() { return globalRegisterCalls },
    layerNames(agent) { return layerOf(agent).map((t) => t.name) },
    emit: emitEvent,
    unload() { for (const entry of [...effects].reverse()) entry.dispose(); effects.length = 0 },
    visible(agent) { return agent.ctx.tools.getAll(agent).map((t) => t.name) },
    programTools(agent) { return [...effectiveMap(agent).keys()].sort() },
    denied(agent) {
      const out = new Set()
      for (const r of restrictionsOf(agent)) for (const name of r.deny ?? []) out.add(name)
      return [...out].sort()
    },
    restrictionCount(agent) { return restrictionsOf(agent).length },
    setPresentation(agent, kind) { presentations.set(agent, kind); emitToolsChange() },
  }
}

test('disabled config or empty rules registers only the panel API and the disable listeners, and wraps nothing', () => {
  for (const config of [{ enabled: false, rules: [{ match: 'docker_*' }] }, { enabled: true, rules: [] }, { enabled: true }]) {
    const w = createWorld({ tools: [tool('docker_ps')] })
    w.addAgent('a1')
    apply(w.ctx, config)
    assert.equal(w.registered.length, 1)
    assert.equal(w.sections.length, 0)
    // The disable-by-preset half is independent of the stow `enabled`/`rules`:
    // since disableEnabled defaults to true it registers its listeners here.
    assert.deepEqual([...w.listeners.keys()].sort(), ['agent/created', 'agent/disposed', 'tools/change'])
    assert.equal(w.effects.length, 5) // panel API route + 3 disable listeners + disable unload effect
    assert.equal(w.routes.length, 1)
    assert.equal(w.routes[0].kind, 'prefix')
    assert.equal(w.routes[0].path, '/toolbox-api')
    assert.equal(w.routes[0].auth, 'required')
    assert.equal(typeof w.routes[0].handler, 'function')
    assert.equal(w.restrictionCount(w.agents[0]), 0)
    assert.equal(w.registerCalls.length, 0)
    w.unload()
    assert.equal(w.routes.length, 0) // unloading disposes the route
    for (const set of w.listeners.values()) assert.equal(set.size, 0)
    assert.equal(w.effects.length, 0)
  }
})

test('registers one prompt section and two listeners, and wraps existing agents with per-agent control tools', () => {
  const w = createWorld({ tools: [tool('docker_ps'), tool('docker_run'), tool('read_file')] })
  const existing = w.addAgent('existing')
  apply(w.ctx, { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }] })
  assert.deepEqual(w.registered.map((t) => t.name), ['docker_ps', 'docker_run', 'read_file']) // 控制工具从未全局注册
  assert.equal(w.globalRegisterCalls, 0)
  assert.equal(w.sections.length, 1)
  assert.equal(w.sections[0].name, 'toolbox:catalog')
  assert.equal(w.sections[0].order, 3100)
  assert.equal(w.sections[0].interpolate, false)
  assert.equal(typeof w.sections[0].text, 'function')
  // 2 stow listeners + 3 from the disable-by-preset half (agent/created, agent/disposed, tools/change)
  assert.deepEqual([...w.listeners.keys()].sort(), ['agent/created', 'agent/disposed', 'session/event', 'system-prompt/assemble', 'tools/change'])
  assert.equal(w.effects.length, 12) // route + 4 disable effects + section + SDK filter + 4 stow listeners + release
  assert.equal(w.routes.length, 1)
  assert.equal(w.routes[0].path, '/toolbox-api')
  assert.equal(w.restrictionCount(existing), 1)
  assert.deepEqual(w.denied(existing), ['docker_ps', 'docker_run'])
  // 控制工具只注册到已包裹 Agent 自己的 tools 层
  assert.deepEqual(w.layerNames(existing).sort(), ['toolbox_call', 'toolbox_open'])
  assert.deepEqual(w.registerCalls.map((c) => `${c.agent.id}:${c.tool.name}`), ['existing:toolbox_open', 'existing:toolbox_call'])
  assert.deepEqual(w.visible(existing).sort(), ['read_file', 'toolbox_call', 'toolbox_open'])
  const text = w.sections[0].text({ scope: existing })
  assert.match(text, /docker_ps/)
  assert.match(text, /docker_run/)
  assert.doesNotMatch(text, /read_file/)
  for (const registeredTool of w.registerCalls.map((c) => c.tool)) {
    assert.equal(registeredTool.host, 'independent')
    assert.equal('timeoutMs' in registeredTool, false)
    assert.equal('isConcurrencySafe' in registeredTool, false)
  }
  // 已包裹的 Agent 再次收到 created 不会重复注册控制工具或叠加限制
  w.emit('agent/created', { agent: existing })
  assert.equal(w.restrictionCount(existing), 1)
  assert.equal(w.registerCalls.length, 2)
})

test('section order falls back to 3100 when getSectionOrder throws or is unavailable', () => {
  let w = createWorld({ tools: [tool('docker_ps')] })
  w.ctx.systemPrompt.getSectionOrder = () => { throw new Error('order boom') }
  apply(w.ctx, { rules: [{ match: 'docker_*' }] })
  assert.equal(w.sections[0].order, 3100)
  assert.match(w.warnings.at(-1), /order boom/)
  w = createWorld({ tools: [tool('docker_ps')] })
  w.ctx.systemPrompt.getSectionOrder = undefined
  apply(w.ctx, { rules: [{ match: 'docker_*' }] })
  assert.equal(w.sections[0].order, 3100)
})

test('agent/created wraps new agents and listener failures never reach the host', () => {
  const w = createWorld({ tools: [tool('docker_ps'), tool('read_file')] })
  apply(w.ctx, { rules: [{ match: 'docker_*' }] })
  const fresh = w.addAgent('fresh')
  assert.doesNotThrow(() => w.emit('agent/created', { agent: fresh }))
  assert.equal(w.restrictionCount(fresh), 1)
  assert.deepEqual(w.layerNames(fresh).sort(), ['toolbox_call', 'toolbox_open'])
  assert.deepEqual(w.visible(fresh).sort(), ['read_file', 'toolbox_call', 'toolbox_open'])
  const before = w.warnings.length
  const hostile = { get agent() { throw new Error('agent getter boom') } }
  assert.doesNotThrow(() => w.emit('agent/created', hostile))
  assert.equal(w.warnings.length, before + 2) // both agent/created listeners contain their failure
  for (const line of w.warnings.slice(before)) {
    assert.match(line, /^toolbox: .*agent\/created/)
    assert.match(line, /agent getter boom/)
  }
  // restrict 抛错：记录仍安装并注册控制工具，但工具不被隐藏，事件也不抛
  const bad = w.addAgent('bad')
  bad.ctx.tools.restrict = () => { throw new Error('restrict boom') }
  assert.doesNotThrow(() => w.emit('agent/created', { agent: bad }))
  assert.equal(w.registerCalls.filter((c) => c.agent === bad).length, 2)
  assert.ok(w.visible(bad).includes('toolbox_open'))
  assert.ok(w.visible(bad).includes('docker_ps'))
  assert.match(w.warnings.at(-1), /restrict boom/)
})

test('agent/disposed removes the controller and store entry, releases control tools, and lifts the restriction', () => {
  const store = getAgentRoots()
  const w = createWorld({ tools: [tool('docker_ps'), tool('docker_run'), tool('read_file')] })
  const a = w.addAgent('a')
  apply(w.ctx, { rules: [{ match: 'docker_*' }] })
  const record = store.get(a)
  assert.ok(record)
  assert.ok(!w.visible(a).includes('docker_ps'))
  assert.doesNotThrow(() => w.emit('agent/disposed', { agent: a }))
  assert.equal(store.get(a), undefined) // Agent 销毁才删除 store 项
  assert.equal(record.owner, null)
  assert.equal(record.bypass, true)
  assert.equal(record.controlDisposers.length, 0)
  assert.deepEqual(w.layerNames(a), [])
  assert.equal(w.restrictionCount(a), 0) // 限制随 Agent 销毁撤销
  assert.deepEqual(w.visible(a).sort(), ['docker_ps', 'docker_run', 'read_file']) // 控制工具已释放
  assert.doesNotThrow(() => w.emit('agent/disposed', { agent: a }))
  assert.doesNotThrow(() => w.emit('agent/disposed', null))
  // 清理一个 Agent 不影响其他 Agent 的控制器
  const b = w.addAgent('b')
  w.emit('agent/created', { agent: b })
  assert.ok(!w.visible(b).includes('docker_ps'))
  assert.ok(!w.visible(b).includes('docker_run'))
  assert.deepEqual(w.layerNames(b).sort(), ['toolbox_call', 'toolbox_open'])
})

test('unload releases listeners/section and per-agent control tools and lifts the restriction; re-apply reuses the record', () => {
  const store = getAgentRoots()
  const w = createWorld({ tools: [tool('docker_ps'), tool('docker_run'), tool('read_file')] })
  const a = w.addAgent('a')
  apply(w.ctx, { mode: 'proxy', rules: [{ match: 'docker_*' }] })
  const record = store.get(a)
  assert.ok(record)
  assert.ok(!w.visible(a).includes('docker_ps'))
  assert.deepEqual(w.layerNames(a).sort(), ['toolbox_call', 'toolbox_open'])
  assert.equal(w.restrictionCount(a), 1)
  w.unload()
  assert.equal(w.routes.length, 0)
  assert.equal(w.registered.length, 3) // 控制工具从未全局注册，宿主工具仍在
  assert.equal(w.globalRegisterCalls, 0)
  assert.equal(w.sections.length, 0)
  for (const set of w.listeners.values()) assert.equal(set.size, 0)
  assert.equal(record.owner, null)
  assert.equal(record.bypass, true)
  assert.equal(store.get(a), record) // 卸载保留 store 项
  assert.equal(record.controlDisposers.length, 0)
  assert.deepEqual(w.layerNames(a), []) // 控制工具 disposer 已被调用
  assert.deepEqual(w.visible(a).sort(), ['docker_ps', 'docker_run', 'read_file']) // 限制撤销后全部宿主工具恢复
  assert.equal(w.restrictionCount(a), 0)
  // Unload 后监听已移除：新 Agent 不会被包裹
  const b = w.addAgent('b')
  w.emit('agent/created', { agent: b })
  assert.equal(store.get(b), undefined)
  // 重新 apply：a 复用同一 record，控制工具重新注册，重新隐藏
  apply(w.ctx, { mode: 'proxy', rules: [{ match: 'docker_*' }] })
  assert.equal(w.routes.length, 1) // 重新 apply 重新注册面板路由
  assert.equal(store.get(a), record)
  assert.equal(record.owner !== null, true)
  assert.equal(record.bypass, false)
  assert.ok(!w.visible(a).includes('docker_ps'))
  assert.ok(w.visible(a).includes('read_file'))
  assert.ok(w.visible(a).includes('toolbox_open'))
  assert.deepEqual(w.layerNames(a).sort(), ['toolbox_call', 'toolbox_open'])
  assert.equal(w.restrictionCount(a), 1)
  // 卸载期间漏掉的新 Agent 由 apply 的预热补装，同样得到自己的控制工具
  assert.ok(store.get(b))
  assert.deepEqual(w.layerNames(b).sort(), ['toolbox_call', 'toolbox_open'])
})

test('a legacy header without both control tools hides tools instead of activating them; reload keeps active', () => {
  const store = getAgentRoots()
  const w = createWorld({ tools: [tool('docker_info'), tool('docker_containers'), tool('read_file')] })
  const rawTools = [{ name: 'docker_info' }, { name: 'docker_containers' }, { name: 'read_file' }]
  const legacy = w.addAgent('legacy', { header: { config: { provider: 'p', model: 'm' }, tools: rawTools } })
  apply(w.ctx, { mode: 'lazy', rules: [{ match: 'docker_*' }] })
  const legacyRecord = store.get(legacy)
  assert.ok(legacyRecord)
  assert.equal(legacyRecord.active.size, 0)
  // 实机回归：已有会话的旧 header 含 docker_* 全部工具，但安装后它们必须被收起，而不是被标成已激活
  assert.deepEqual(w.visible(legacy).sort(), ['read_file', 'toolbox_call', 'toolbox_open'])
  // 工具箱生效后写的 header（同时含两个控制工具）才恢复隐藏工具 active
  const a = w.addAgent('after-toolbox', { header: { config: { provider: 'p', model: 'm' }, tools: [...rawTools, { name: 'toolbox_open' }, { name: 'toolbox_call' }] } })
  w.emit('agent/created', { agent: a })
  const record = store.get(a)
  assert.notEqual(record, legacyRecord)
  assert.deepEqual([...record.active].sort(), ['docker_containers', 'docker_info'])
  assert.ok(w.visible(a).includes('docker_info'))
  assert.ok(w.visible(a).includes('docker_containers'))
  assert.ok(w.visible(a).includes('read_file'))
  // 卸载不清 active；重载（预热现有 agents）复用同一 record 并保留 active
  w.unload()
  assert.deepEqual([...record.active].sort(), ['docker_containers', 'docker_info'])
  apply(w.ctx, { mode: 'lazy', rules: [{ match: 'docker_*' }] })
  assert.equal(store.get(a), record)
  assert.deepEqual([...record.active].sort(), ['docker_containers', 'docker_info'])
  assert.ok(w.visible(a).includes('docker_info'))
  assert.equal(legacyRecord.active.size, 0)
})

test('PTC agents get only toolbox_open, and switching the root in one session updates the control tools', () => {
  const w = createWorld({ tools: [tool('docker_ps'), tool('read_file')] })
  const a = w.addAgent('a')
  apply(w.ctx, { rules: [{ match: 'docker_*' }] })
  assert.equal(w.registerCalls.filter((c) => c.agent === a).length, 2)
  // 同一会话切到 PTC 根：宿主换 getAll → run_code，并触发 tools/change
  w.setPresentation(a, 'ptc')
  assert.deepEqual(w.visible(a), ['run_code'])
  assert.deepEqual(w.layerNames(a), ['toolbox_open'])
  assert.equal(w.registerCalls.filter((c) => c.agent === a).length, 3)
  assert.ok(w.programTools(a).includes('toolbox_open'))
  assert.ok(!w.programTools(a).includes('toolbox_call'))
  assert.ok(w.programTools(a).includes('docker_ps')) // PTC 收起只过滤 SDK 声明，绑定仍在
  assert.equal(w.restrictionCount(a), 0) // 原生 stow 限制已撤销
  assert.ok(w.programTools(a).includes('read_file'))
  // 新创建的 PTC Agent 也只注册 toolbox_open
  const ptc = w.addAgent('ptc', { presentation: 'ptc' })
  assert.doesNotThrow(() => w.emit('agent/created', { agent: ptc }))
  assert.deepEqual(w.layerNames(ptc), ['toolbox_open'])
  assert.equal(w.registerCalls.filter((c) => c.agent === ptc).length, 1)
  assert.deepEqual(w.visible(ptc), ['run_code'])
  assert.equal(w.restrictionCount(ptc), 0)
  assert.ok(w.programTools(ptc).includes('docker_ps'))
  // 切回原生：两个控制工具重新注册，原生隐藏恢复
  w.setPresentation(a, 'native')
  assert.deepEqual(w.layerNames(a).sort(), ['toolbox_call', 'toolbox_open'])
  assert.ok(!w.visible(a).includes('docker_ps'))
  assert.ok(w.visible(a).includes('read_file'))
})

test('zero-match rules warn once per agent; matching rules do not emit that warning', () => {
  const w = createWorld({ tools: [tool('docker_ps'), tool('read_file')] })
  const existing = w.addAgent('existing')
  apply(w.ctx, { rules: [{ match: 'nothing_*' }] })
  const zeroWarnings = () => w.warnings.filter((line) => /do not match any currently registered tool for agent/.test(line))
  assert.equal(zeroWarnings().length, 1)
  assert.match(zeroWarnings()[0], /^toolbox: .*agent "existing"; check rule match patterns/)
  w.emit('agent/created', { agent: existing })
  assert.equal(zeroWarnings().length, 1) // 同一 Agent 不重复告警
  const fresh = w.addAgent('fresh')
  w.emit('agent/created', { agent: fresh })
  w.emit('agent/created', { agent: fresh })
  assert.equal(zeroWarnings().length, 2) // 新 Agent 各自告警一次
  assert.match(zeroWarnings()[1], /agent "fresh"; check rule match patterns/)
  const good = createWorld({ tools: [tool('docker_ps')] })
  good.addAgent('g')
  apply(good.ctx, { rules: [{ match: 'docker_*' }] })
  assert.equal(good.warnings.length, 0)
})

test('a per-agent control-tool conflict is reported (apply does not throw) and leaves no half-bound agent', () => {
  const store = getAgentRoots()
  const w = createWorld({ tools: [tool('docker_ps'), tool('read_file')] })
  const a = w.addAgent('a')
  const removeConflict = a.ctx.tools.register(tool('toolbox_open')) // 预占 Agent 自己层的名字
  assert.doesNotThrow(() => apply(w.ctx, { rules: [{ match: 'docker_*' }] }))
  const record = store.get(a)
  assert.ok(record)
  assert.equal(record.owner, null)
  assert.equal(record.bypass, true)
  assert.equal(record.controlDisposers.length, 0)
  assert.ok(w.warnings.some((line) => /^toolbox: .*cannot register the toolbox control tools.*already registered/.test(line)))
  assert.ok(w.visible(a).includes('docker_ps')) // owner=null → 根透传
  assert.ok(w.visible(a).includes('toolbox_open'))
  assert.ok(!w.visible(a).includes('toolbox_call')) // 冲突项未注册（toolbox_open 是预置的）
  // 冲突解除后，同一 Agent 再次 created：复用已存入的 record，控制工具注册成功
  removeConflict()
  w.emit('agent/created', { agent: a })
  assert.equal(store.get(a), record)
  assert.equal(record.owner !== null, true)
  assert.equal(record.bypass, false)
  assert.deepEqual(w.layerNames(a).sort(), ['toolbox_call', 'toolbox_open'])
  assert.ok(!w.visible(a).includes('docker_ps'))
})

test('a failing existing-agent listing or throwing logger never escapes apply or events', () => {
  const w = createWorld({ tools: [tool('docker_ps')] })
  w.ctx.agents.list = () => { throw new Error('list boom') }
  assert.doesNotThrow(() => apply(w.ctx, { rules: [{ match: 'docker_*' }] }))
  assert.equal(w.registered.length, 1) // 控制工具没有全局注册
  assert.match(w.warnings.at(-1), /list boom/)

  const quiet = createWorld({ tools: [tool('docker_ps')], logger: { warn() { throw new Error('logger boom') } } })
  apply(quiet.ctx, { rules: [{ match: 'docker_*' }] })
  const original = console.warn
  const lines = []
  console.warn = (line) => { lines.push(line) }
  try {
    assert.doesNotThrow(() => quiet.emit('agent/created', { get agent() { throw new Error('getter boom') } }))
  } finally { console.warn = original }
  assert.equal(lines.length, 2) // the disable listener and the stow listener both fall back to console.warn
  for (const line of lines) assert.match(line, /^toolbox: .*getter boom/)
})

test('turn/start and step/end refresh the stow mask before the next step captures tools', () => {
  const w = createWorld({ tools: [tool('docker_ps'), tool('read_file')] })
  const a = w.addAgent('a')
  apply(w.ctx, { rules: [{ match: 'docker_*' }] })
  assert.ok(!w.visible(a).includes('docker_ps'))
  // A dynamic tool appears without tools/change under a matched name.
  w.registered.push(tool('docker_late'))
  assert.ok(w.visible(a).includes('docker_late'))
  w.emit('session/event', { id: 'a' }, { type: 'turn/start' })
  assert.ok(!w.visible(a).includes('docker_late'))
  assert.ok(w.denied(a).includes('docker_late'))
  w.registered.push(tool('docker_mid'))
  assert.ok(w.visible(a).includes('docker_mid'))
  w.emit('session/event', { id: 'a' }, { type: 'step/end' })
  assert.ok(!w.visible(a).includes('docker_mid'))
})
