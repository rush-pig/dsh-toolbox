/**
 * toolbox_open / toolbox_call 的业务实现与模式判定（内部模块，由 runtime.js 委托）。
 * 通过传入的 runtime 访问 record（controller）、配置、警告与 tools 服务。
 */
import { renderToolDocs } from './catalog.js'
import { isPtcRecord, isStowShadowed, stowDefinitionFor, withTemporaryStow } from './stow.js'
import { isReservedName, resolveRule, summaryFor } from './rules.js'

/**
 * Current definition of a tool as the Agent's root would resolve it now.
 * Native roots use `tools.get` so a root-level allow list still applies; PTC
 * roots use `getRegistration` because their direct entry is only `run_code`
 * and the SDK bindings come from the registration view.
 */
function liveToolDefinition(runtime, record, name, agent) {
  let tools
  try { tools = runtime.readTools() } catch { return undefined }
  if (tools === null || tools === undefined || typeof tools !== 'object') return undefined
  try {
    if (isPtcRecord(record)) {
      return typeof tools.getRegistration === 'function' ? tools.getRegistration(name, agent) : undefined
    }
    if (typeof tools.get === 'function') return tools.get(name, agent)
    return typeof tools.getRegistration === 'function' ? tools.getRegistration(name, agent) : undefined
  } catch {
    return undefined
  }
}

/** 把任意抛出值转成一行可读文本。 */
function describe(error) {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
}

/** Whether the current PTC runtime supports sandbox confinement. */
function ptcConfines(runtime) {
  try {
    const ptcRuntime = typeof runtime.ctx?.get === 'function' ? runtime.ctx.get('ptcRuntime') : runtime.ctx?.ptcRuntime
    return ptcRuntime !== null && ptcRuntime !== undefined && ptcRuntime.sandboxMode !== undefined
  } catch {
    return false
  }
}

const ESCALATION_TARGETS = ['workspace-write', 'danger-full-access']
const ESCALATION_PAIRS = [
  {
    sandbox_permissions: {
      type: 'string',
      enum: ESCALATION_TARGETS,
      description: 'The narrowest wider sandbox mode for a one-shot retry of the exact command the sandbox just denied; the retry asks the user for approval.',
    },
    justification: {
      type: 'string',
      description: 'Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access. Use the language of the user’s current request.',
    },
  },
  {
    sandbox_permissions: {
      type: 'string',
      enum: ESCALATION_TARGETS,
      description: 'The narrowest wider sandbox mode for a one-shot retry of the exact operation the sandbox just denied; the retry asks the user for approval.',
    },
    justification: {
      type: 'string',
      description: 'Required with sandbox_permissions: one sentence for the user explaining why this exact file operation needs the wider access. Use the language of the user’s current request.',
    },
  },
  {
    sandbox_permissions: {
      type: 'string',
      enum: ESCALATION_TARGETS,
      description: 'Wider sandbox mode for this complete program execution; requires justification and approval.',
    },
    justification: {
      type: 'string',
      description: 'Reason this complete program needs wider access, shown to the user for approval. Use the language of the user’s current request.',
    },
  },
]

/** Structural equality of JSON-like values (object key order irrelevant). */
function sameJson(left, right) {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => sameJson(item, right[index]))
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
}

/**
 * Mirror DSH's PTC binding projection: when the runtime confines execution,
 * canonical per-call escalation fields are omitted from inner bindings so
 * escalation happens once on the outer run_code call. Only fields shaped like
 * the canonical pair are removed.
 */
function omitEscalationParameters(parameters) {
  if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) return parameters
  const properties = parameters.properties
  if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) return parameters
  const permissions = properties.sandbox_permissions
  const justification = properties.justification
  if (!ESCALATION_PAIRS.some((pair) => sameJson(permissions, pair.sandbox_permissions) && sameJson(justification, pair.justification))) return parameters
  const nextProperties = { ...properties }
  delete nextProperties.sandbox_permissions
  delete nextProperties.justification
  const next = { ...parameters, properties: nextProperties }
  if (Array.isArray(parameters.required)) {
    const required = parameters.required.filter((name) => name !== 'sandbox_permissions' && name !== 'justification')
    if (required.length > 0) next.required = required
    else delete next.required
  }
  return next
}

/** Agent 的可读标签，仅用于错误与警告。 */
function labelOf(agent) {
  try {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id === 'string' && id.length > 0) return `"${id}"`
  } catch { /* ignore */ }
  return '(unknown)'
}

/** 读取当前路由：依次尝试 model.current()、请求头 config、静态 options。 */
export function routeOf(runtime, agent) {
  let source
  try { source = agent?.model?.current?.() } catch { source = undefined }
  if (source === undefined || source === null) {
    try { source = agent?.session?.requestHeader?.()?.config } catch { source = undefined }
  }
  if (source === undefined || source === null) {
    try { source = agent?.options } catch { source = undefined }
  }
  if (source === undefined || source === null || typeof source !== 'object') return undefined
  const provider = source.provider
  const model = source.model
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model }
}

/** 询问 llm 服务该路由的 toolUpdate 能力；异常警告并返回 false。 */
export async function resolveToolUpdate(runtime, provider, model) {
  try {
    let llm
    try {
      llm = typeof runtime.ctx?.get === 'function' ? runtime.ctx.get('llm') : undefined
      if (llm === undefined || llm === null) llm = runtime.ctx?.llm
    } catch { llm = runtime.ctx?.llm }
    if (llm === undefined || llm === null || typeof llm.resolveModelInfo !== 'function') return false
    const info = await llm.resolveModelInfo(provider, model)
    const toolUpdate = info?.toolUpdate
    return toolUpdate === 'addition-only' || toolUpdate === 'in-history'
  } catch (error) {
    runtime.report(`cannot resolve model info for route ${provider}/${model}; using proxy mode (${describe(error)})`)
    return false
  }
}

/**
 * 当前路由是否支持对话中追加工具（toolUpdate 为 addition-only / in-history）。
 * 结果按 record.cache 的 `provider\0model` 键缓存为 Promise；异常警告并视为 false。
 */
export async function supportsToolUpdate(runtime, agent) {
  try {
    const record = runtime.controllerFor(agent)
    const route = routeOf(runtime, agent)
    if (route === undefined) return false
    if (record === undefined) return await resolveToolUpdate(runtime, route.provider, route.model)
    const key = `${route.provider}\u0000${route.model}`
    let pending = record.cache.get(key)
    if (pending === undefined) {
      pending = resolveToolUpdate(runtime, route.provider, route.model)
      record.cache.set(key, pending)
    }
    return (await pending) === true
  } catch (error) {
    runtime.report(`cannot determine tool-update support for agent ${labelOf(agent)} (${describe(error)})`)
    return false
  }
}

/** 最终生效的模式：PTC 统一走文档注入（不再激活）；其余 rule.mode ?? config.mode；auto 按路由能力选 lazy，否则 proxy。 */
export async function modeFor(runtime, agent, rule) {
  // PTC stow keeps every binding callable and only omits declarations from
  // the SDK prompt, so there is no activation step to model here.
  if (isPtcRecord(runtime.controllerFor(agent))) return 'lazy'
  const configured = rule?.mode ?? runtime.config?.mode ?? 'auto'
  if (configured === 'lazy' || configured === 'proxy') return configured
  return (await supportsToolUpdate(runtime, agent)) ? 'lazy' : 'proxy'
}

/** 把嵌套失败结果归一化成一条没有 `Error: ` 外层前缀的消息。 */
export function failureMessage(result) {
  let message = ''
  if (Array.isArray(result?.content)) {
    const texts = []
    for (const block of result.content) {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    }
    message = texts.join('\n')
  }
  if (message === '') {
    const raw = result?.error?.message
    if (typeof raw === 'string') message = raw
  }
  if (message === '') message = 'tool call failed'
  if (message.startsWith('Error: ')) message = message.slice('Error: '.length)
  if (message === '') message = 'tool call failed'
  return message
}

/** toolbox_open：返回完整用法文档；PTC 只注入说明，原生 lazy 会激活，proxy 不改变 active。 */
export async function openStowed(runtime, agent, name) {
  const record = runtime.controllerFor(agent)
  if (record === undefined) {
    throw new Error('toolbox_open is unavailable: this agent is not wrapped by the toolbox (the toolbox is not active for it).')
  }
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('toolbox_open requires a non-empty tool name.')
  }
  if (isReservedName(name)) {
    throw new Error(`"${name}" is a toolbox control tool and cannot be opened with toolbox_open.`)
  }
  // Explicit open/call: retry a previously unreadable name immediately instead
  // of waiting for the periodic probe (per-Agent dynamic sets emit no events).
  if (record.stow !== undefined) {
    if (record.stow.unreadable instanceof Set) record.stow.unreadable.delete(name)
    if (typeof record.stow.refresh === 'function') record.stow.refresh()
  }
  if (runtime.isExternallyHidden(agent, name)) {
    throw new Error(`"${name}" is not available for this agent right now (it is disabled for this agent); the tool was not opened.`)
  }
  const ptc = isPtcRecord(record)
  const hiddenByRules = runtime.isHidden(name)
  const hideable = record.stow?.hideable?.has(name) === true
  let definition = stowDefinitionFor(record, name)
  if (definition === undefined && hiddenByRules && hideable) {
    // The name is a stowable registered tool without a cached definition
    // (for example an Agent-level dynamic tool that became available without
    // tools/change). Read the live registration while lifting our deny.
    await withTemporaryStow(runtime, record, name, async () => {
      const fresh = liveToolDefinition(runtime, record, name, agent)
      if (fresh !== null && fresh !== undefined && typeof fresh === 'object') definition = fresh
    })
    if (definition === undefined) definition = stowDefinitionFor(record, name)
  }
  if (definition === undefined) {
    throw new Error(ptc
      ? `Unknown tool "${name}" for this agent: it is not a tool the toolbox can stow in the current tool scope. Check the catalog for the exact tool name.`
      : `Unknown tool "${name}" in the Stowed tools catalog. Check the catalog for the exact tool name.`)
  }
  if (!hiddenByRules || isStowShadowed(record, name)) {
    throw new Error(`"${name}" is already directly available; it is not stowed, so toolbox_open is neither needed nor allowed.`)
  }
  const rule = resolveRule(runtime.config?.rules, name)
  const mode = ptc ? 'lazy' : await modeFor(runtime, agent, rule)
  if (runtime.controllerFor(agent) !== record) {
    throw new Error('toolbox_open is unavailable: the toolbox was deactivated for this agent while opening the tool.')
  }
  if (ptc) {
    // PTC keeps the registration callable; confirm it is still live so a
    // removed/replaced or otherwise blocked tool is not documented as usable,
    // and use the current definition for the injected usage text.
    const fresh = liveToolDefinition(runtime, record, name, agent)
    if (fresh === null || fresh === undefined || typeof fresh !== 'object') {
      throw new Error(`"${name}" is not available for this agent right now (it may be disabled, removed, or replaced); the tool was not opened.`)
    }
    return renderToolDocs({
      name,
      summary: summaryFor(fresh, rule),
      description: fresh.description,
      parameters: ptcConfines(runtime) ? omitEscalationParameters(fresh.parameters) : fresh.parameters,
      mode: 'lazy',
      active: true,
      programmatic: true,
    })
  }
  const wasActive = record.active.has(name)
  if (mode === 'lazy' && !wasActive) {
    record.active.add(name)
    if (typeof record.stow?.refresh === 'function') record.stow.refresh()
  }
  if (mode === 'lazy') {
    // The cached definition can be stale or the tool can be held by another
    // restriction: confirm the target is actually visible in this Agent scope
    // after the activation refresh before reporting success. Both a native
    // declaration and a PTC binding come from this restricted registration view.
    let fresh
    fresh = liveToolDefinition(runtime, record, name, agent)
    if (fresh === null || fresh === undefined || typeof fresh !== 'object') {
      if (!wasActive) {
        record.active.delete(name)
        if (typeof record.stow?.refresh === 'function') record.stow.refresh()
      }
      throw new Error(`"${name}" is not available for this agent right now (it may be disabled, removed, or replaced); the tool was not opened.`)
    }
    definition = fresh
  } else {
    // Proxy mode keeps the tool hidden. Confirm it is still available to this
    // Agent (it may have been removed by its provider or a personalization
    // layer) and use the current definition for the usage docs.
    await withTemporaryStow(runtime, record, name, async () => {
      const fresh = liveToolDefinition(runtime, record, name, agent)
      if (fresh === null || fresh === undefined || typeof fresh !== 'object') {
        throw new Error(`"${name}" is not available for this agent right now (it may be disabled, removed, or replaced); the tool was not opened.`)
      }
      definition = fresh
    })
  }
  return renderToolDocs({
    name,
    summary: summaryFor(definition, rule),
    description: definition.description,
    parameters: definition.parameters,
    mode,
    active: wasActive,
    programmatic: ptc,
  })
}

/**
 * toolbox_call：只允许 proxy 模式的隐藏工具。嵌套批只有一条调用，id 直接复用外层
 * exec.callId 供审批 UI 关联；不传 toolStep、不传 log，以走完整审批/策略/超时管线。
 */
export async function callProxied(runtime, agent, name, args, exec) {
  const record = runtime.controllerFor(agent)
  if (record === undefined) {
    throw new Error('toolbox_call is unavailable: this agent is not wrapped by the toolbox (it may use the PTC root, or the toolbox is not active for it).')
  }
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('toolbox_call requires a non-empty tool name in "tool".')
  }
  if (isReservedName(name)) {
    throw new Error(`"${name}" is a toolbox control tool and cannot be called through toolbox_call; call it directly.`)
  }
  if (record.stow !== undefined) {
    if (record.stow.unreadable instanceof Set) record.stow.unreadable.delete(name)
    if (typeof record.stow.refresh === 'function') record.stow.refresh()
  }
  if (isPtcRecord(record)) {
    throw new Error(`"${name}" cannot be called through toolbox_call in PTC mode: PTC programs call registered tools directly. Call toolbox_open to read the usage, then call the tool inside run_code as await tools.${name}(...).`)
  }
  if (runtime.isExternallyHidden(agent, name)) {
    throw new Error(`"${name}" is disabled for this agent and cannot be called through toolbox_call.`)
  }
  const definition = stowDefinitionFor(record, name)
  if (definition === undefined) {
    throw new Error(`Unknown tool "${name}" in the Stowed tools catalog. Check the catalog for the exact tool name.`)
  }
  if (!runtime.isHidden(name) || isStowShadowed(record, name)) {
    throw new Error(`"${name}" is already directly available; call it directly instead of using toolbox_call.`)
  }
  const rule = resolveRule(runtime.config?.rules, name)
  const mode = await modeFor(runtime, agent, rule)
  if (runtime.controllerFor(agent) !== record) {
    throw new Error('toolbox_call is unavailable: the toolbox was deactivated for this agent.')
  }
  if (mode === 'lazy') {
    throw new Error(`"${name}" uses lazy mode and cannot be called through toolbox_call. Call toolbox_open with {"name":"${name}"} first, then call it directly on the next step.`)
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('toolbox_call requires "arguments" to be an object (omit it or pass {} for no arguments).')
  }
  const tools = runtime.readTools()
  if (tools === undefined || tools === null || typeof tools.execute !== 'function') {
    throw new Error('toolbox_call failed: the tools service is unavailable.')
  }
  let serialized
  try { serialized = JSON.stringify(args) } catch (error) {
    throw new Error(`toolbox_call requires JSON-serializable arguments (${describe(error)})`)
  }
  // Lift only this plugin's deny entry for the duration of the nested call so
  // the tools service resolves the Agent's CURRENT definition (and refuses one
  // that is no longer available). Other restrictions stay in force; the mask
  // is restored as soon as the call settles.
  return withTemporaryStow(runtime, record, name, async () => {
    const fresh = liveToolDefinition(runtime, record, name, agent)
    if (fresh === null || fresh === undefined || typeof fresh !== 'object') {
      throw new Error(`"${name}" is not available for this agent right now (it may be disabled, removed, or replaced); the tool was not called.`)
    }
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: exec?.callId, name, arguments: serialized }],
      signal: exec?.signal,
      agent,
    })
    return finishBatch(runtime, batch, name, exec)
  })
}

/** 归一化嵌套批次的结果、附加上下文与中止指令。 */
function finishBatch(runtime, batch, name, exec) {
  if (batch === null || typeof batch !== 'object') {
    throw new Error(`toolbox_call failed: nested execution of "${name}" returned no batch result.`)
  }
  if (Array.isArray(batch.additionalContexts) && typeof exec?.deferContext === 'function') {
    for (const context of batch.additionalContexts) {
      try { exec.deferContext(context) } catch (error) {
        runtime.report(`cannot defer a nested context (${describe(error)})`)
      }
    }
  }
  if (batch.concluded === true && typeof exec?.concludeTurn === 'function') {
    try { exec.concludeTurn() } catch (error) {
      runtime.report(`cannot forward the turn conclusion (${describe(error)})`)
    }
  }
  const result = Array.isArray(batch.results) ? batch.results[0]?.result : undefined
  if (result === undefined || result === null || typeof result !== 'object') {
    throw new Error(`toolbox_call failed: nested execution of "${name}" returned no result.`)
  }
  if (result.isError === true) throw new Error(failureMessage(result))
  const content = Array.isArray(result.content) ? result.content : []
  if (content.length === 0) return { content: [{ type: 'text', text: 'Tool completed with no output.' }] }
  // 成功内容原样返回（保留图片等所有 block 及数组本身）。
  return { content }
}
