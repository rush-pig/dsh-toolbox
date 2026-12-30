/**
 * Test-only fake DSH 0.4.1 host for the PTC stow tests.
 *
 * Models: global + preset tool registrations, per-agent dynamic tools
 * (AgentToolRegistry-style `set` without tools/change), agent-scope
 * restrictions (`tools.restrict` with sync disposers and tools/change), the
 * `visible` / `names` / `getRegistration` scope readers, native vs PTC roots
 * (`getAll(agent)` is `[run_code]` under a PTC root), systemPrompt section
 * rendering plus the `system-prompt/assemble` waterfall, agentPresets leases,
 * and the plugin lifecycle (effects/on).
 */
export const TOOL = (name, description = `${name} tool`) => ({ name, description, parameters: { type: 'object', properties: {} } })

const RUN_CODE = TOOL('run_code', 'Program entry')
const DEFAULT_GLOBALS = ['read_file', 'memory_status']
const DEFAULT_PRESETS = [
  { id: 'ptc', name: 'Agent', description: 'PTC mode', root: 'ptc', tools: ['docker_ps', 'docker_run'], dynamicTools: ['web_search'] },
  { id: 'standard', name: 'Traditional', description: 'Native mode', root: 'native', tools: ['docker_ps', 'docker_run'] },
]

export function createPtcHost(options = {}) {
  const globals = (options.globals ?? DEFAULT_GLOBALS).map((entry) => (typeof entry === 'string' ? TOOL(entry) : entry))
  const presetRows = (options.presets ?? DEFAULT_PRESETS).map((preset) => ({
    id: preset.id,
    name: preset.name ?? preset.id,
    description: preset.description ?? '',
    root: preset.root ?? 'ptc',
    tools: (preset.tools ?? []).map((entry) => (typeof entry === 'string' ? TOOL(entry) : entry)),
    dynamicTools: (preset.dynamicTools ?? []).map((entry) => (typeof entry === 'string' ? TOOL(entry) : entry)),
  }))
  const presetById = new Map(presetRows.map((preset) => [preset.id, preset]))
  const agentsList = []
  const agentMap = new Map()
  const meta = new WeakMap()
  const states = new WeakMap()
  const ctxToPreset = new WeakMap()
  const listeners = new Map()
  const effects = []
  const sections = []
  const routes = []
  const warnings = []
  const setRootCalls = []
  const restrictCalls = []
  const leases = []
  let globalRegisterCalls = 0
  let sdkOverride

  function emit(event, payload) {
    for (const handler of [...(listeners.get(event) ?? [])]) handler(payload)
  }
  function on(event, handler) {
    const set = listeners.get(event) ?? new Set()
    listeners.set(event, set)
    set.add(handler)
    return () => set.delete(handler)
  }

  const SDK_PREAMBLE = [
    '```ts',
    'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
    '',
    'declare function inspect(...values: unknown[]): void;',
    '```',
  ].join('\n')

  function sdkBlock(definition) {
    const name = definition.name
    const access = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? `tools.${name}` : `tools[${JSON.stringify(name)}]`
    const description = typeof definition.description === 'string' ? definition.description : ''
    const signature = `\`\`\`ts\n${access}: (args: ${JSON.stringify(definition.parameters ?? {})}) => Promise<unknown>\n\`\`\``
    const heading = `Available \`run_code\` tool \`${String(name).replaceAll('`', '\\`')}\`:`
    return description.length > 0 ? `${heading}\n\n${description}\n${signature}` : `${heading}\n${signature}`
  }

  /** Core-rendered tools:sdk text before any system-prompt/assemble hook runs. */
  function rawSdkText(agent) {
    if (presetById.get(meta.get(agent).presetId)?.root !== 'ptc') return undefined
    const blocks = [...effectiveMap(agent).values()]
      .filter((definition) => definition.name !== 'run_code')
      .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
      .map(sdkBlock)
    const text = ['## Writing code for run_code', '', 'Program-only SDK bindings:', '', [SDK_PREAMBLE, ...blocks].join('\n\n')].join('\n')
    return typeof sdkOverride === 'function' ? sdkOverride(agent, text) : text
  }

  /** Assemble the prompt (catalog section + tools:sdk) and run the waterfall. */
  async function assemble(agent) {
    const context = { scope: agent, session: agent.session }
    const ordered = [...sections].sort((left, right) => (left.order - right.order) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    const assembledSections = []
    for (const definition of ordered) {
      const value = typeof definition.text === 'function' ? definition.text(context) : definition.text
      const text = typeof value === 'string' ? value : ''
      if (text.length === 0) continue
      assembledSections.push({ name: definition.name, order: definition.order, text, ...(definition.interpolate === false ? { interpolate: false } : {}) })
    }
    const sdk = rawSdkText(agent)
    if (sdk !== undefined) assembledSections.push({ name: 'tools:sdk', order: 5000, text: sdk, interpolate: false })
    assembledSections.sort((left, right) => (left.order - right.order) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    const base = { sections: assembledSections, contexts: [], variables: {} }
    const handlers = [...(listeners.get('system-prompt/assemble') ?? [])]
    let index = 0
    const run = async () => {
      if (index >= handlers.length) return base
      const handler = handlers[index++]
      return handler(base, context, run)
    }
    return run()
  }

  const allRegisteredFor = (presetId) => {
    const preset = presetById.get(presetId)
    return [...globals, ...(preset?.tools ?? []), ...(preset?.dynamicTools ?? [])]
  }
  const visibleInheritedFor = (agent) => {
    const info = meta.get(agent)
    const preset = presetById.get(info.presetId)
    const pool = [
      ...globals,
      ...(preset?.tools ?? []),
      ...(preset?.dynamicTools ?? []).filter((definition) => info.added.has(definition.name)),
    ]
    const byName = new Map(pool.map((definition) => [definition.name, definition]))
    return [...byName.values()].filter((definition) => admits(info, definition.name))
  }
  const admits = (info, name) => {
    for (const restriction of info.restrictions) {
      if (restriction.allow !== undefined && !restriction.allow.has(name)) return false
      if (restriction.deny !== undefined && restriction.deny.has(name)) return false
    }
    return true
  }
  const effectiveMap = (agent) => {
    const info = meta.get(agent)
    const map = new Map()
    for (const definition of visibleInheritedFor(agent)) map.set(definition.name, definition)
    for (const definition of info.own) map.set(definition.name, definition)
    return map
  }
  const presetVisibleMap = (presetId) => {
    const preset = presetById.get(presetId)
    if (preset === undefined) return new Map()
    const pool = [...globals, ...preset.tools]
    return new Map(pool.map((definition) => [definition.name, definition]))
  }
  const globalVisibleMap = () => new Map(globals.map((definition) => [definition.name, definition]))
  const scopeMap = (scope) => {
    if (scope === undefined) return globalVisibleMap()
    if (typeof scope === 'string') {
      if (!scope.startsWith('preset:')) return new Map()
      return presetVisibleMap(scope.slice('preset:'.length))
    }
    return effectiveMap(scope)
  }

  function makeRestriction(agent, filter) {
    if (filter === null || typeof filter !== 'object') throw new Error('tools.restrict() expects a filter object')
    const allow = filter.allow
    const deny = filter.deny
    if (allow === undefined && deny === undefined) throw new Error('tools.restrict({}) is a no-op: pass allow and/or deny')
    const names = [...(allow ?? []), ...(deny ?? [])]
    if (names.includes('run_code')) throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"')
    const info = meta.get(agent)
    const restrictable = new Set(allRegisteredFor(info.presetId).map((definition) => definition.name))
    const unknown = (allow ?? []).filter((name) => !restrictable.has(name))
    if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tool ${unknown.map((n) => `"${n}"`).join(', ')}`)
    const restriction = {
      ...(allow !== undefined ? { allow: new Set(allow) } : {}),
      ...(deny !== undefined ? { deny: new Set(deny) } : {}),
    }
    info.restrictions.push(restriction)
    restrictCalls.push({ agent, deny: [...(deny ?? [])] })
    emit('tools/change')
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = info.restrictions.indexOf(restriction)
      if (index !== -1) info.restrictions.splice(index, 1)
      emit('tools/change')
    }
  }

  const toolsService = {
    register(definition) {
      globalRegisterCalls += 1
      throw new Error(`unexpected global tool registration: ${definition?.name}`)
    },
    getAll(scope) {
      if (scope === undefined) return [...globals]
      if (typeof scope === 'string') {
        if (!scope.startsWith('preset:')) return []
        const presetId = scope.slice('preset:'.length)
        if (presetById.get(presetId)?.root === 'ptc') return [RUN_CODE]
        return [...presetVisibleMap(presetId).values()]
      }
      const state = states.get(scope)
      if (state?.root) return state.root.getAll(scope)
      if (presetById.get(meta.get(scope).presetId)?.root === 'ptc') return [RUN_CODE]
      return [...effectiveMap(scope).values()]
    },
    get(name, scope) {
      if (scope === undefined || typeof scope === 'string') {
        if (typeof scope === 'string' && scope.startsWith('preset:')) {
          const presetId = scope.slice('preset:'.length)
          if (presetById.get(presetId)?.root === 'ptc') return name === 'run_code' ? RUN_CODE : undefined
          return presetVisibleMap(presetId).get(name)
        }
        return globalVisibleMap().get(name)
      }
      const state = states.get(scope)
      if (state?.root) return state.root.get(name, scope)
      if (presetById.get(meta.get(scope).presetId)?.root === 'ptc') return name === 'run_code' ? RUN_CODE : undefined
      return effectiveMap(scope).get(name)
    },
    visible(scope) {
      return scopeMap(scope)
    },
    names(scope) {
      if (scope === undefined) {
        const names = new Set(globals.map((definition) => definition.name))
        return { restrictable: names, known: new Set(names) }
      }
      if (typeof scope === 'string') {
        const names = new Set(globals.map((definition) => definition.name))
        if (scope.startsWith('preset:')) {
          const presetId = scope.slice('preset:'.length)
          for (const definition of [...(presetById.get(presetId)?.tools ?? []), ...(presetById.get(presetId)?.dynamicTools ?? [])]) names.add(definition.name)
        }
        return { restrictable: names, known: new Set(names) }
      }
      const restrictable = new Set(allRegisteredFor(meta.get(scope).presetId).map((definition) => definition.name))
      const known = new Set([...restrictable, ...meta.get(scope).own.map((definition) => definition.name)])
      return { restrictable, known }
    },
    getRegistration(name, scope) {
      return scopeMap(scope).get(name)
    },
    async execute() {
      throw new Error('not used in PTC host tests')
    },
  }

  function addAgent(id, { presetId = 'ptc' } = {}) {
    if (!presetById.has(presetId)) throw new Error(`unknown preset in fake host: ${presetId}`)
    const info = { presetId, own: [], restrictions: [], added: new Set(), injections: new Set() }
    const agent = {
      id,
      options: { provider: 'test-provider', model: 'test-model' },
      model: { current: () => undefined },
      session: { id, requestHeader: () => undefined },
      ctx: {},
    }
    const scopedTools = {
      setRoot(root) {
        setRootCalls.push({ agent, root })
        const state = states.get(agent) ?? {}
        if (state.root) throw new Error('Only one root tool registry may be installed in each scope')
        states.set(agent, state)
        state.root = root
        const source = {
          get: (name) => effectiveMap(agent).get(name),
          getAll: () => [...effectiveMap(agent).values()],
        }
        const remove = root.include(source)
        return () => {
          if (state.root !== root) return
          state.root = undefined
          if (typeof remove === 'function') remove()
        }
      },
      register(definition) {
        const name = definition?.name
        if (info.own.some((entry) => entry.name === name)) throw new Error(`tool "${name}" is already registered in this scope`)
        info.own.push(definition)
        emit('tools/change')
        let disposed = false
        return () => {
          if (disposed) return
          disposed = true
          const index = info.own.indexOf(definition)
          if (index !== -1) info.own.splice(index, 1)
          emit('tools/change')
        }
      },
      restrict(filter) {
        return makeRestriction(agent, filter)
      },
      getAll: (scope) => toolsService.getAll(scope ?? agent),
      get: (name, scope) => toolsService.get(name, scope ?? agent),
      visible: (scope) => toolsService.visible(scope ?? agent),
      getRegistration: (name, scope) => toolsService.getRegistration(name, scope ?? agent),
      names: (scope) => toolsService.names(scope ?? agent),
      ownLayer() {
        return {
          names: () => info.own.map((definition) => definition.name),
          candidates: () => new Map(info.own.map((definition) => [definition.name, definition])),
        }
      },
    }
    agent.ctx.tools = scopedTools
    agent.ctx.inject = (_names, callback) => {
      const injection = { disposers: [], disposed: false }
      info.injections.add(injection)
      const tctx = {
        tools: {
          restrict(filter) {
            const dispose = makeRestriction(agent, filter)
            injection.disposers.push(dispose)
            return dispose
          },
          getAll: (scope) => toolsService.getAll(scope ?? agent),
          get: (name, scope) => toolsService.get(name, scope ?? agent),
        },
      }
      callback(tctx)
      return {
        dispose() {
          if (injection.disposed) return Promise.resolve()
          injection.disposed = true
          for (const dispose of injection.disposers.splice(0)) { try { dispose() } catch { /* ignore */ } }
          info.injections.delete(injection)
          return Promise.resolve()
        },
      }
    }
    meta.set(agent, info)
    states.set(agent, { root: undefined })
    ctxToPreset.set(agent.ctx, presetId)
    agentsList.push(agent)
    agentMap.set(id, agent)
    return agent
  }

  function addPresetTool(presetId, definition, { emitChange = true } = {}) {
    const preset = presetById.get(presetId)
    if (preset === undefined) throw new Error(`unknown preset: ${presetId}`)
    preset.tools.push(typeof definition === 'string' ? TOOL(definition) : definition)
    if (emitChange) emit('tools/change')
  }
  function setAgentTools(agent, names) {
    meta.get(agent).added = new Set(names)
  }
  function disposeAgent(agent) {
    const info = meta.get(agent)
    for (const restriction of info?.restrictions.splice(0) ?? []) void restriction
    const index = agentsList.indexOf(agent)
    if (index !== -1) agentsList.splice(index, 1)
    if (agentMap.get(agent.id) === agent) agentMap.delete(agent.id)
    emit('agent/disposed', { agent })
  }

  const presetsService = {
    async list() {
      return presetRows.map((preset) => ({ id: preset.id, name: preset.name, description: preset.description }))
    },
    composedPreset(agentCtx) { return ctxToPreset.get(agentCtx) },
    async acquireScope(id) {
      if (!presetById.has(id)) throw new Error(`unknown preset id: ${id}`)
      const lease = {
        key: `preset:${id}`,
        [Symbol.asyncDispose]: async () => {
          const index = leases.indexOf(lease)
          if (index !== -1) leases.splice(index, 1)
        },
      }
      leases.push(lease)
      return lease
    },
  }
  const agentsService = { list: () => [...agentsList], get: (id) => agentMap.get(id) }
  const systemPrompt = {
    section(definition) {
      sections.push(definition)
      return () => {
        const index = sections.indexOf(definition)
        if (index !== -1) sections.splice(index, 1)
      }
    },
    getSectionOrder(name) {
      if (name === 'MCP_SERVERS') return 3100
      if (name === 'TOOLS_SDK') return 5000
      if (name === 'PTC_ONLY') return 800
      throw new Error(`unexpected section name: ${name}`)
    },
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
  const configEditor = {
    async edit() { /* not used by these tests */ },
  }
  const services = { tools: toolsService, agents: agentsService, agentPresets: presetsService, systemPrompt, webServer, configEditor }
  const logger = { warn: (line) => warnings.push(line), info: () => {} }
  const ctx = {
    get: (name) => services[name],
    logger,
    fiber: { entry: { options: { config: options.config ?? {} } } },
    effect(fn, label) {
      const result = fn()
      const entry = { label, dispose: typeof result === 'function' ? result : () => {} }
      effects.push(entry)
      return entry.dispose
    },
    on,
    inject(_names, run) { return run() },
    tools: services.tools,
    agents: agentsService,
    agentPresets: presetsService,
    systemPrompt,
    webServer,
    configEditor,
  }
  function unload() {
    for (const entry of [...effects].reverse()) entry.dispose()
    effects.length = 0
  }

  return {
    ctx,
    services,
    agents: agentsList,
    warnings,
    sections,
    routes,
    listeners,
    effects,
    leases,
    setRootCalls,
    restrictCalls,
    assemble,
    rawSdkText,
    setSdkOverride(fn) { sdkOverride = fn },
    addAgent,
    addPresetTool,
    setAgentTools,
    disposeAgent,
    emit,
    unload,
    get globalRegisterCalls() { return globalRegisterCalls },
    /** Directly callable model tools (root entries). */
    directTools(agent) { return toolsService.getAll(agent).map((definition) => definition.name) },
    /** PTC program bindings = visible registrations after restrictions (own layer included). */
    programTools(agent) { return [...effectiveMap(agent).values()].map((definition) => definition.name).sort() },
    ownTools(agent) { return meta.get(agent).own.map((definition) => definition.name) },
    ownTool(agent, name) { return meta.get(agent).own.find((definition) => definition.name === name) },
    denied(agent) {
      const out = new Set()
      for (const restriction of meta.get(agent).restrictions) {
        for (const name of restriction.deny ?? []) out.add(name)
      }
      return [...out].sort()
    },
    restrictionCount(agent) { return meta.get(agent).restrictions.length },
    catalogSection() { return sections.find((section) => section.name === 'toolbox:catalog') },
    catalogText(agent) {
      const section = this.catalogSection()
      if (section === undefined) return ''
      const text = section.text
      return typeof text === 'function' ? text({ scope: agent, session: agent.session }) : text
    },
  }
}
