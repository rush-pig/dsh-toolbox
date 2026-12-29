/**
 * Test-only fake DSH host for the toolbox host tests (disable half + stow
 * coexistence). Not a test file itself (`*.test.mjs` runs it only via import).
 *
 * Boundaries of the fake, compared with the real host
 * ---------------------------------------------------
 * Modelled faithfully enough for the integration assertions:
 *  - tools live in layers: global registrations + ONE preset layer per preset
 *    (the agents' inherited surface) + each Agent's OWN layer;
 *  - `agent.ctx.inject(['tools'], cb)` runs cb synchronously with a scoped tools
 *    view whose `restrict({ deny })` validates like DSH: no empty filter, no
 *    `run_code`, no unknown / scope-local names; registering it appends a
 *    restriction to the Agent scope; disposing the injection fiber lifts it;
 *  - restrictions filter only what the Agent INHERITS; the Agent's own layer is
 *    never filtered;
 *  - mutating restrictions emits `tools/change` synchronously (the re-entrancy
 *    hazard the restrictor guards against); lifting via fiber.dispose() emits
 *    it on a microtask, like Cordis' async disposal;
 *  - `tools.getAll(agent)` / `tools.get(name, agent)` see the scope root
 *    installed by the toolbox (`setRoot`), whose `include` source is the live,
 *    restriction-filtered inherited view + own layer. This is why a disabled
 *    tool disappears from the Stow catalog and cannot be opened: the real DSH
 *    registration source behaves the same way;
 *  - `agentPresets.acquireScope(id)` hands out a lease that must be released
 *    with `[Symbol.asyncDispose]`;
 *  - `configEditor.edit(entry, change)` applies the read-modify-write callback
 *    to the stored config and updates the entry options; it can be made to
 *    throw to test persistence-failure handling.
 *
 * NOT modelled: preset activation, PTC run_code transport, tool execution,
 * plugin restarts after an ordinary-field edit (tests simulate a remount by
 * unload() + apply()), real Cordis scheduling.
 */
import { Readable } from 'node:stream'

export const tool = (name, description = `${name} tool`) => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
})

const asTool = (value) => (typeof value === 'string' ? tool(value) : value)

const DEFAULT_PRESETS = [
  { id: 'standard', name: 'Standard', description: 'Standard tools', tools: ['docker_ps', 'docker_run'] },
  { id: 'minimal', name: 'Minimal', description: 'Minimal tools', tools: ['docker_ps'] },
]

/** Invoke one route handler with a streaming request and collect the JSON response. */
export async function requestRoute(handler, options = {}) {
  const { method = 'GET', path = '/state', body, headers: givenHeaders = {}, base = '/toolbox-api' } = options
  const headers = { ...givenHeaders }
  const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')
  if (method === 'POST' && body !== undefined && !hasContentType) headers['content-type'] = 'application/json'
  let payload = []
  if (body !== undefined) {
    payload = [Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  }
  const peer = Object.hasOwn(options, 'peer') ? options.peer : { id: 'peer-1' }
  const req = Readable.from(payload)
  req.method = method
  req.url = `${base}${path}`
  req.headers = headers
  const res = {
    status: 0,
    headers: {},
    text: '',
    writeHead(status, responseHeaders) {
      this.status = status
      Object.assign(this.headers, responseHeaders)
    },
    end(text) {
      this.text = text
    },
  }
  await handler(req, res, peer)
  const parsedBody = res.text.length > 0 ? JSON.parse(res.text) : undefined
  return { status: res.status, headers: res.headers, body: parsedBody }
}

/**
 * @param options
 *   - `tools`: global tool names/definitions (default `['read_file']`).
 *   - `presets`: `[{ id, name, description, tools: [name|definition] }]`.
 *   - `config`: initial persisted config (also used as the raw Loader entry
 *     config for the volatile-field fallback).
 *   - `withEditor` / `withPresets` / `withWebServer`: set false to omit a service.
 * @returns the fake host.
 */
export function createDisableHost(options = {}) {
  const globalTools = (options.tools ?? ['read_file']).map(asTool)
  const presetRows = options.presets ?? DEFAULT_PRESETS
  const presetTools = new Map(presetRows.map((preset) => [preset.id, (preset.tools ?? []).map(asTool)]))

  let storedConfig = options.config !== null && typeof options.config === 'object' ? { ...options.config } : {}
  const edits = []
  let editorError
  const warnings = []
  const infos = []
  const routes = []
  const sections = []
  const listeners = new Map()
  const effects = []
  const agentsList = []
  const agentMap = new Map()
  const meta = new WeakMap()
  const states = new WeakMap()
  const ctxToPreset = new WeakMap()
  const restrictCalls = []
  const restrictAttempts = []
  const leases = []
  let globalRegisterCalls = 0

  // ---- events -------------------------------------------------------------
  function on(event, handler) {
    const set = listeners.get(event) ?? new Set()
    listeners.set(event, set)
    set.add(handler)
    return () => set.delete(handler)
  }
  /** Emit without catching: a throwing listener must surface as a test failure. */
  function emit(event, payload) {
    for (const handler of [...(listeners.get(event) ?? [])]) handler(payload)
  }

  // ---- agent-plane tool layers ---------------------------------------------
  const inheritedFor = (presetId) => {
    const byName = new Map()
    for (const definition of globalTools) byName.set(definition.name, definition)
    for (const definition of presetTools.get(presetId) ?? []) byName.set(definition.name, definition)
    return [...byName.values()]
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
    const visible = new Map()
    for (const definition of inheritedFor(info.presetId)) {
      if (admits(info, definition.name)) visible.set(definition.name, definition)
    }
    // Own-layer registrations shadow inherited ones and are never restricted.
    for (const definition of info.own) visible.set(definition.name, definition)
    return visible
  }

  const restrictionError = (agent, filter) => {
    if (filter === null || typeof filter !== 'object') return 'tools.restrict() expects a filter object'
    const allow = filter.allow
    const deny = filter.deny
    if (allow === undefined && deny === undefined) {
      return 'tools.restrict({}) is a no-op: pass `allow` and/or `deny`'
    }
    if (deny !== undefined && !Array.isArray(deny)) return 'tools.restrict() deny must be an array'
    const names = [...(allow ?? []), ...(deny ?? [])]
    if (names.includes('run_code')) {
      return 'tools.restrict() cannot name reserved PTC mode presentation transport "run_code"'
    }
    const restrictable = new Set(inheritedFor(meta.get(agent).presetId).map((definition) => definition.name))
    const unknown = names.filter((name) => !restrictable.has(name))
    if (unknown.length > 0) {
      return `tools.restrict() names unknown global tool${unknown.length > 1 ? 's' : ''} ${unknown.map((n) => `"${n}"`).join(', ')}`
    }
    return undefined
  }

  // ---- per-agent tools / injections ----------------------------------------
  const agentToolsService = (agent) => ({
    setRoot(root) {
      const state = states.get(agent) ?? {}
      if (state.root) throw new Error('Only one root tool registry may be installed in each scope')
      states.set(agent, state)
      state.root = root
      const source = {
        get: (name) => effectiveMap(agent).get(name),
        getAll: () => [...effectiveMap(agent).values()],
      }
      const remove = root.include(source)
      // The real host's setRoot disposer is never called by the toolbox; kept
      // for completeness.
      return () => {
        if (state.root !== root) return
        state.root = undefined
        if (typeof remove === 'function') remove()
      }
    },
    register(definition) {
      const info = meta.get(agent)
      const name = definition?.name
      if (info.own.some((entry) => entry.name === name)) {
        throw new Error(`tool "${name}" is already registered in this scope`)
      }
      info.own.push(definition)
      emit('tools/change')
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        const index = info.own.indexOf(definition)
        if (index !== -1) info.own.splice(index, 1)
        queueMicrotask(() => { try { emit('tools/change') } catch { /* listener failures are the plugin's job */ } })
      }
    },
    getAll: (scope) => agentToolsService(agent).getAllScoped(scope),
    get: (name, scope) => {
      const state = states.get(agent)
      if (state?.root) return state.root.get(name, scope ?? agent)
      return effectiveMap(agent).get(name)
    },
    getAllScoped(scope) {
      const state = states.get(agent)
      if (state?.root) return state.root.getAll(scope ?? agent)
      return [...effectiveMap(agent).values()]
    },
  })

  function applyAgentRestriction(agent, filter, injection) {
    const via = injection === undefined ? 'direct' : 'inject'
    if (via === 'inject') restrictAttempts.push({ agent, deny: Array.isArray(filter?.deny) ? [...filter.deny] : filter?.deny })
    const error = restrictionError(agent, filter)
    if (error !== undefined) throw new Error(error)
    const info = meta.get(agent)
    const restriction = {
      ...(filter.allow !== undefined ? { allow: new Set(filter.allow) } : {}),
      ...(filter.deny !== undefined ? { deny: new Set(filter.deny) } : {}),
      via,
    }
    info.restrictions.push(restriction)
    if (injection !== undefined) injection.restrictions.push(restriction)
    if (via === 'inject') restrictCalls.push({ agent, deny: [...(filter.deny ?? [])] })
    emit('tools/change')
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const index = info.restrictions.indexOf(restriction)
      if (index !== -1) info.restrictions.splice(index, 1)
      if (injection !== undefined) {
        const nested = injection.restrictions.indexOf(restriction)
        if (nested !== -1) injection.restrictions.splice(nested, 1)
      }
      emit('tools/change')
    }
  }

  function addAgent(id, { presetId = 'standard' } = {}) {
    if (!presetTools.has(presetId)) throw new Error(`unknown preset in fake host: ${presetId}`)
    const info = { presetId, own: [], restrictions: [], injections: new Set() }
    const agent = {
      id,
      options: { provider: 'test-provider', model: 'test-model' },
      model: { current: () => undefined },
      session: { id, requestHeader: () => undefined },
      ctx: {},
    }
    const toolsView = agentToolsService(agent)
    agent.ctx.tools = {
      setRoot: toolsView.setRoot,
      register: toolsView.register,
      restrict: (filter) => applyAgentRestriction(agent, filter),
      getAll: (scope) => toolsView.getAllScoped(scope),
      get: (name, scope) => toolsView.get(name, scope),
      getRegistration: (name, scope) => toolsService.getRegistration(name, scope ?? agent),
      visible: (scope) => toolsService.visible(scope ?? agent),
      names: (scope) => toolsService.names(scope ?? agent),
    }
    agent.ctx.inject = (names, callback) => {
      const injection = { restrictions: [], disposed: false }
      info.injections.add(injection)
      const tctx = {
        tools: {
          restrict(filter) {
            return applyAgentRestriction(agent, filter, injection)
          },
          getAll: (scope) => toolsView.getAllScoped(scope),
          get: (name, scope) => toolsView.get(name, scope),
        },
      }
      try {
        callback(tctx)
      } catch (error) {
        // A failing inject callback tears its own fiber down, as Cordis would.
        injection.disposed = true
        for (const restriction of injection.restrictions.splice(0)) {
          const index = info.restrictions.indexOf(restriction)
          if (index !== -1) info.restrictions.splice(index, 1)
        }
        info.injections.delete(injection)
        throw error
      }
      const fiber = {
        dispose() {
          if (injection.disposed) return Promise.resolve()
          injection.disposed = true
          for (const restriction of injection.restrictions.splice(0)) {
            const index = info.restrictions.indexOf(restriction)
            if (index !== -1) info.restrictions.splice(index, 1)
          }
          info.injections.delete(injection)
          // Cordis disposes effects in a microtask: report the echo later.
          queueMicrotask(() => { try { emit('tools/change') } catch { /* listener failures are the plugin's job */ } })
          return Promise.resolve()
        },
      }
      return fiber
    }
    meta.set(agent, info)
    states.set(agent, { root: undefined })
    ctxToPreset.set(agent.ctx, presetId)
    agentsList.push(agent)
    agentMap.set(id, agent)
    return agent
  }

  /** Simulate a tool becoming available in a preset later (e.g. after a preset reload). */
  function addPresetTool(presetId, definition) {
    if (!presetTools.has(presetId)) throw new Error(`unknown preset in fake host: ${presetId}`)
    presetTools.get(presetId).push(asTool(definition))
    emit('tools/change')
  }

  function removeAgent(agent) {
    const info = meta.get(agent)
    if (info) {
      for (const injection of [...info.injections]) {
        injection.disposed = true
        for (const restriction of injection.restrictions.splice(0)) {
          const index = info.restrictions.indexOf(restriction)
          if (index !== -1) info.restrictions.splice(index, 1)
        }
        info.injections.delete(injection)
      }
    }
    const listIndex = agentsList.indexOf(agent)
    if (listIndex !== -1) agentsList.splice(listIndex, 1)
    if (agentMap.get(agent.id) === agent) agentMap.delete(agent.id)
  }
  function disposeAgent(agent) {
    // Real DSH removes the agent from the registry BEFORE emitting agent/disposed.
    removeAgent(agent)
    emit('agent/disposed', { agent })
  }

  // ---- services -------------------------------------------------------------
  const toolsService = {
    register(definition) {
      globalRegisterCalls += 1
      throw new Error(`unexpected global tool registration: ${definition?.name}`)
    },
    getAll(scope) {
      if (scope === undefined) return [...globalTools]
      if (typeof scope === 'string') {
        if (!scope.startsWith('preset:')) return []
        return inheritedFor(scope.slice('preset:'.length))
      }
      const state = states.get(scope)
      if (state?.root) return state.root.getAll(scope)
      return [...effectiveMap(scope).values()]
    },
    get(name, scope) {
      if (scope === undefined || typeof scope === 'string') {
        return toolsService.getAll(scope).find((definition) => definition.name === name)
      }
      const state = states.get(scope)
      if (state?.root) return state.root.get(name, scope)
      return effectiveMap(scope).get(name)
    },
    visible(scope) {
      if (scope === undefined) return new Map(globalTools.map((definition) => [definition.name, definition]))
      if (typeof scope === 'string') {
        if (!scope.startsWith('preset:')) return new Map()
        return new Map(inheritedFor(scope.slice('preset:'.length)).map((definition) => [definition.name, definition]))
      }
      return effectiveMap(scope)
    },
    names(scope) {
      if (scope === undefined) {
        const restrictable = new Set(globalTools.map((definition) => definition.name))
        return { restrictable, known: new Set(restrictable) }
      }
      if (typeof scope === 'string') {
        const restrictable = new Set(globalTools.map((definition) => definition.name))
        if (scope.startsWith('preset:')) {
          for (const definition of inheritedFor(scope.slice('preset:'.length))) restrictable.add(definition.name)
        }
        return { restrictable, known: new Set(restrictable) }
      }
      const info = meta.get(scope)
      const restrictable = new Set(inheritedFor(info.presetId).map((definition) => definition.name))
      const known = new Set([...restrictable, ...info.own.map((definition) => definition.name)])
      return { restrictable, known }
    },
    getRegistration(name, scope) {
      if (scope === undefined || typeof scope === 'string') {
        return toolsService.getAll(scope).find((definition) => definition.name === name)
      }
      const info = meta.get(scope)
      const own = info.own.find((definition) => definition.name === name)
      if (own !== undefined) return own
      if (!admits(info, name)) return undefined
      return inheritedFor(info.presetId).find((definition) => definition.name === name)
    },
    async execute() {
      throw new Error('not used in the disable/toolbox host tests')
    },
  }

  const presetsService = {
    async list() {
      return presetRows.map((preset) => ({
        id: preset.id,
        name: preset.name,
        description: preset.description ?? '',
      }))
    },
    composedPreset(agentCtx) {
      return ctxToPreset.get(agentCtx)
    },
    async acquireScope(id) {
      if (!presetTools.has(id)) throw new Error(`unknown preset id: ${id}`)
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

  const agentsService = {
    list: () => [...agentsList],
    get: (id) => agentMap.get(id),
  }

  const systemPromptService = {
    section(definition) {
      sections.push(definition)
      return () => {
        const index = sections.indexOf(definition)
        if (index !== -1) sections.splice(index, 1)
      }
    },
    getSectionOrder(name) {
      if (name !== 'MCP_SERVERS') throw new Error(`unexpected section name: ${name}`)
      return 3100
    },
  }

  const webServerService = {
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index !== -1) routes.splice(index, 1)
      }
    },
  }

  let storedRef = storedConfig
  const configEditorService = {
    async edit(entry, change) {
      if (editorError !== undefined) {
        throw typeof editorError === 'function' ? editorError() : editorError
      }
      const current = { ...storedRef }
      const next = change(current)
      edits.push({ entry, current, next })
      storedRef = next
      try { if (entry && entry.options) entry.options.config = next } catch { /* ignore */ }
    },
  }

  const services = { agents: agentsService }
  if (options.withTools !== false) services.tools = toolsService
  if (options.withPresets !== false) services.agentPresets = presetsService
  if (options.withSystemPrompt !== false) services.systemPrompt = systemPromptService
  if (options.withWebServer !== false) services.webServer = webServerService
  if (options.withEditor !== false) services.configEditor = configEditorService

  const logger = options.logger ?? {
    warn: (line) => warnings.push(line),
    info: (line) => infos.push(line),
  }

  const ctx = {
    get: (name) => services[name],
    logger,
    fiber: { entry: { options: { config: storedRef } } },
    effect(fn, label) {
      const result = fn()
      const entry = { label, dispose: typeof result === 'function' ? result : () => {} }
      effects.push(entry)
      return entry.dispose
    },
    on,
    inject(_names, run) {
      return run()
    },
    tools: services.tools,
    agents: agentsService,
    agentPresets: services.agentPresets,
    systemPrompt: services.systemPrompt,
    webServer: services.webServer,
    configEditor: services.configEditor,
  }

  function unload() {
    for (const entry of [...effects].reverse()) entry.dispose()
    effects.length = 0
  }

  return {
    ctx,
    services,
    agents: agentsList,
    routes,
    sections,
    listeners,
    effects,
    warnings,
    infos,
    edits,
    restrictCalls,
    restrictAttempts,
    leases,
    addAgent,
    addPresetTool,
    removeAgent,
    disposeAgent,
    emit,
    unload,
    stored: () => storedRef,
    setStored(next) {
      storedRef = next !== null && typeof next === 'object' ? { ...next } : {}
      ctx.fiber.entry.options.config = storedRef
    },
    setEditorError(error) {
      editorError = error
    },
    get globalRegisterCalls() { return globalRegisterCalls },
    /** Union of names denied by the disable subsystem's injected restrictions. */
    denied(agent) {
      const info = meta.get(agent)
      const out = new Set()
      for (const restriction of info?.restrictions ?? []) {
        if (restriction.via !== 'inject') continue
        for (const name of restriction.deny ?? []) out.add(name)
      }
      return [...out].sort()
    },
    /** Union of names denied by every active restriction (disable + stow). */
    allDenied(agent) {
      const info = meta.get(agent)
      const out = new Set()
      for (const restriction of info?.restrictions ?? []) {
        for (const name of restriction.deny ?? []) out.add(name)
      }
      return [...out].sort()
    },
    restrictionCount(agent) {
      return meta.get(agent)?.restrictions.length ?? 0
    },
    /** Names the Agent sees in its inherited layer after restrictions (no own layer, no stow filtering). */
    inheritedVisible(agent) {
      const info = meta.get(agent)
      return inheritedFor(info.presetId).filter((definition) => admits(info, definition.name)).map((definition) => definition.name)
    },
    /** Model-facing names through the host tools service (root-aware, so stow-hidden tools are excluded). */
    visible(agent) {
      return toolsService.getAll(agent).map((definition) => definition.name)
    },
    /** Own-layer tool definitions the Agent currently has (e.g. toolbox_open / toolbox_call). */
    ownTools(agent) {
      return [...(meta.get(agent).own ?? [])]
    },
    /** The presets' tool names as the catalog sees them (no Agent restriction applied). */
    presetToolNames(id) {
      return inheritedFor(id).map((definition) => definition.name)
    },
    /** Composite view of stow's in-memory state for assertions. */
    rootOf(agent) {
      return states.get(agent)?.root
    },
    runMicrotasks: () => new Promise((resolve) => setTimeout(resolve, 0)),
  }
}
