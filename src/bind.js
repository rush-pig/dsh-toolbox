/**
 * Agent binding logic (internal module; runtime.js delegates to it).
 *
 * The toolbox never replaces the Host's tool root. Every Agent hides stowed
 * tools through a scoped `tools.restrict({ deny })` owned by this plugin, so
 * switching presets (native <-> PTC) takes effect in the same session. The
 * current root presentation is re-detected on refresh: a PTC root gets only
 * `toolbox_open` in the Agent's own layer and stows by filtering declarations
 * from the SDK prompt (see sdk-filter.js); a native root gets both control
 * tools and stows through a scoped deny restriction. Records live in a global
 * WeakMap shared across plugin reloads.
 */
import { createStowState, forgetStowState, isPtcRecord, liftStowRestriction, stowAllDefinitions, PTC_KIND, refreshStow } from './stow.js'
import { isPtcEntries, readList } from './tool-scope.js'

/** 把任意抛出值转成一行可读文本。 */
export function describe(error) {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
}

/** Agent 的可读标签，仅用于警告与错误。 */
export function labelOf(agent) {
  try {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id === 'string' && id.length > 0) return `"${id}"`
  } catch { /* ignore */ }
  return '(unknown)'
}

/** 释放 record 上的控制工具 disposer；清空列表，所有异常吞掉。 */
export function releaseControls(record) {
  try {
    const disposers = Array.isArray(record?.controlDisposers) ? record.controlDisposers : []
    record.controlDisposers = []
    record.controlsKind = undefined
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/**
 * 在 Agent 自己的 tools 层注册控制工具。注册前先释放旧 disposer；
 * 任一注册抛错时回滚已注册项、report 并返回 false（由调用方降级 record）。
 * PTC 根下只注册 toolbox_open：程序只能调用当前步骤 SDK 声明的绑定，
 * toolbox_call 无法代理未声明的工具。
 */
export function registerControls(runtime, record) {
  const pair = runtime.controlTools
  const agentTools = record?.agent?.ctx?.tools
  releaseControls(record)
  if (pair === undefined || pair === null || pair.openTool === undefined) return true
  if (agentTools === undefined || agentTools === null || typeof agentTools.register !== 'function') return true
  const controls = isPtcRecord(record) ? [pair.openTool] : [pair.openTool, pair.callTool]
  if (controls.some((tool) => tool === undefined || tool === null)) return true
  const disposers = []
  try {
    for (const tool of controls) disposers.push(agentTools.register(tool))
  } catch (error) {
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
    }
    record.controlDisposers = []
    record.controlsKind = undefined
    runtime.report(`cannot register the toolbox control tools for agent ${labelOf(record.agent)} (${describe(error)})`)
    return false
  }
  record.controlDisposers = disposers
  record.controlsKind = isPtcRecord(record) ? PTC_KIND : 'native'
  return true
}

/** 每个 Agent 只告警一次：规则若没有命中任何当前可见的已注册工具，提示检查匹配模式。 */
export function warnWhenNothingHidden(runtime, agent, record) {
  try {
    if (record.stowSuspended === true) return
    if (runtime.emptyWarned.has(agent)) return
    // Proactive denials may cover rule-matched names that are not visible yet.
    if ((record.stow?.denied?.size ?? 0) > 0) return
    // PTC keeps registrations visible; a rule can match an inherited name that
    // is currently hidden by another restriction (for example disabled).
    const hideable = record.stow?.hideable
    if (hideable instanceof Set && [...hideable].some((name) => runtime.isHidden(name))) return
    const all = stowAllDefinitions(record)
    const list = Array.isArray(all) ? all : []
    if (list.some((definition) => runtime.isHidden(definition?.name))) return
    runtime.emptyWarned.add(agent)
    runtime.report(`the configured rules do not match any currently registered tool for agent ${labelOf(agent)}; check rule match patterns`)
  } catch { /* 告警检查失败不影响安装 */ }
}

/**
 * 从请求头恢复已激活的隐藏工具名。只有 header 同时声明了 toolbox_open 与
 * toolbox_call 才说明它是工具箱生效后写的；旧 header（全部工具可见时写入）
 * 不能用来恢复 active，否则会把隐藏工具误标为已激活。
 */
export function restoreActive(runtime, agent, active) {
  try {
    const header = agent.session?.requestHeader?.()
    const declared = header?.tools
    if (!Array.isArray(declared)) return
    const names = []
    for (const item of declared) {
      const name = typeof item === 'string' ? item : item?.name
      if (typeof name === 'string') names.push(name)
    }
    if (!names.includes('toolbox_open') || !names.includes('toolbox_call')) return
    for (const name of names) {
      if (runtime.isHidden(name)) active.add(name)
    }
  } catch (error) {
    runtime.report(`cannot read the request header of agent ${labelOf(agent)}; starting with no active tools (${describe(error)})`)
  }
}

/** 探测 Agent 当前的根呈现：PTC 根只直接暴露 run_code。 */
function detectPresentation(runtime, agent) {
  const tools = runtime.readTools()
  if (tools === undefined || tools === null || typeof tools.getAll !== 'function') {
    return { ok: false, error: `tools service is unavailable; agent ${labelOf(agent)} is left unwrapped` }
  }
  let entries
  try {
    entries = readList(tools.getAll(agent))
  } catch (error) {
    return { ok: false, error: `cannot inspect the current tool root of agent ${labelOf(agent)}; skipped (${describe(error)})` }
  }
  return { ok: true, kind: isPtcEntries(entries) ? PTC_KIND : undefined }
}

/** 降级 record：不再拥有控制器，让外部读取恢复原样。 */
function demoteRecord(runtime, record) {
  runtime.controllers.delete(record.agent)
  runtime.live.delete(record)
  record.owner = null
  record.bypass = true
}

/**
 * A native root's allow list filters the root's entries, including the
 * toolbox control tools registered in the Agent's own layer. If the root
 * hides them, stowing would make tools unopenable; suspend stow for that
 * Agent until a later refresh sees the controls exposed again.
 */
function syncControlExposure(runtime, record) {
  let exposed = true
  if (runtime.controlTools !== undefined && record.kind !== PTC_KIND) {
    const tools = runtime.readTools()
    if (tools !== undefined && tools !== null && typeof tools.get === 'function') {
      try {
        const openName = runtime.controlTools.openTool?.name
        const callName = runtime.controlTools.callTool?.name
        if (typeof openName === 'string' && tools.get(openName, record.agent) === undefined) exposed = false
        if (typeof callName === 'string' && tools.get(callName, record.agent) === undefined) exposed = false
      } catch { exposed = true }
    }
  }
  record.stowSuspended = !exposed
  if (exposed) return
  try {
    if (!(runtime.controlWarned instanceof Set)) runtime.controlWarned = new Set()
    if (runtime.controlWarned.has(record.agent)) return
    runtime.controlWarned.add(record.agent)
    runtime.report(`the current tool root does not expose the toolbox control tools for agent ${labelOf(record.agent)}; stow is suspended for this agent (add toolbox_open/toolbox_call to the native allow list or disable the stow rules)`)
  } catch { /* warning only */ }
}

/** Current preset id of one Agent, when the host exposes the preset registry. */
function composedPresetId(runtime, agent) {
  try {
    const service = typeof runtime.ctx?.get === 'function' ? runtime.ctx.get('agentPresets') : undefined
    if (service !== undefined && service !== null && typeof service.composedPreset === 'function') {
      const id = service.composedPreset(agent.ctx)
      if (typeof id === 'string' && id.length > 0) return id
    }
  } catch { /* optional signal */ }
  return undefined
}

/** Preset changed: stale hidden definitions and unreadable marks must be re-read. */
function notePreset(runtime, record) {
  const presetId = composedPresetId(runtime, record.agent)
  if (presetId === undefined) return
  if (record.presetId !== undefined && record.presetId !== presetId && record.stow !== undefined) {
    record.stow.definitions = new Map()
    record.stow.unreadable = new Set()
    record.stow.nextProbeAt = 0
  }
  record.presetId = presetId
}

/**
 * 重新检测根呈现、在根类型变化时重注册控制工具，并刷新收起限制。
 * 调用方负责用 runtime.refreshing 包住（避免自身 tools/change 重入）。
 */
export function refreshRecord(runtime, record) {
  try {
    if (runtime.disposed) return false
    if (record === null || record === undefined) return false
    if (record.owner !== runtime || record.bypass === true) return false
    const detected = detectPresentation(runtime, record.agent)
    if (!detected.ok) {
      runtime.report(detected.error)
      return false
    }
    record.kind = detected.kind
    const expectedControls = record.kind === PTC_KIND ? PTC_KIND : 'native'
    if (runtime.controlTools !== undefined && record.controlsKind !== expectedControls) {
      if (!registerControls(runtime, record)) {
        demoteRecord(runtime, record)
        liftStowRestriction(runtime, record)
        return false
      }
    }
    syncControlExposure(runtime, record)
    notePreset(runtime, record)
    if (record.stow === undefined) record.stow = createStowState(runtime, record)
    refreshStow(runtime, record)
    return true
  } catch (error) {
    runtime.report(`unexpected failure while refreshing agent ${labelOf(record?.agent)} (${describe(error)})`)
    return false
  }
}

/** 为一个 Agent 安装或接管收起限制；返回 record 或 undefined（失败仅 report）。 */
export function installAgent(runtime, agent) {
  if (runtime.disposed) return undefined
  if (agent === null || typeof agent !== 'object') return undefined
  if (agent.ctx === undefined || agent.ctx === null || agent.ctx.tools === undefined || agent.ctx.tools === null) return undefined
  runtime.refreshing = (runtime.refreshing ?? 0) + 1
  try {
    const owned = runtime.controllers.get(agent)
    if (owned !== undefined && owned.owner === runtime) return owned

    // 共享 store 已有该 Agent 的 record（插件重载后接管）：保留 active 与 stow 快照，
    // 重新探测根呈现、重新注册控制工具，并把限制按当前配置重新施加。
    const existing = runtime.records.get(agent)
    if (existing !== undefined) {
      existing.owner = runtime
      existing.bypass = false
      existing.cache.clear()
      for (const name of [...existing.active]) {
        if (!runtime.isHidden(name)) existing.active.delete(name)
      }
      const detected = detectPresentation(runtime, agent)
      if (!detected.ok) {
        runtime.report(detected.error)
        demoteRecord(runtime, existing)
        return undefined
      }
      existing.kind = detected.kind
      runtime.controllers.set(agent, existing)
      runtime.live.add(existing)
      if (runtime.controlTools !== undefined && !registerControls(runtime, existing)) {
        demoteRecord(runtime, existing)
        liftStowRestriction(runtime, existing)
        return undefined
      }
      syncControlExposure(runtime, existing)
      // Upgrade continuity: a record created by the old root-based native
      // toolbox still hides stowed tools through its custom root, so the
      // restricted view cannot see their definitions. Seed the stow cache from
      // that root's unfiltered view before switching to the restriction-based
      // model. Old PTC records already carry a stow-shaped state on `ptc`.
      let legacyDefinitions
      if (existing.stow === undefined && existing.root !== null && typeof existing.root === 'object'
        && typeof existing.root.getAllUnfiltered === 'function') {
        try { legacyDefinitions = existing.root.getAllUnfiltered(agent) } catch { legacyDefinitions = undefined }
      }
      const previousStow = existing.stow ?? existing.ptc
      existing.stow = createStowState(runtime, existing, previousStow)
      existing.ptc = undefined
      existing.stow.transient = new Map()
      existing.stow.unreadable = new Set()
      existing.stow.nextProbeAt = 0
      notePreset(runtime, existing)
      if (Array.isArray(legacyDefinitions)) {
        for (const definition of legacyDefinitions) {
          const name = definition?.name
          if (typeof name !== 'string' || name.length === 0) continue
          if (!existing.stow.definitions.has(name)) existing.stow.definitions.set(name, definition)
        }
      }
      refreshStow(runtime, existing)
      warnWhenNothingHidden(runtime, agent, existing)
      return existing
    }

    const detected = detectPresentation(runtime, agent)
    if (!detected.ok) {
      runtime.report(detected.error)
      return undefined
    }
    const active = new Set()
    if (detected.kind !== PTC_KIND) restoreActive(runtime, agent, active)
    const record = {
      agent,
      kind: detected.kind,
      active,
      owner: runtime,
      bypass: false,
      cache: new Map(),
      controlDisposers: [],
      controlsKind: undefined,
      stow: undefined,
    }
    record.stow = createStowState(runtime, record)
    record.presetId = composedPresetId(runtime, agent)
    if (runtime.controlTools !== undefined && !registerControls(runtime, record)) {
      demoteRecord(runtime, record)
      liftStowRestriction(runtime, record)
      runtime.records.set(agent, record)
        return undefined
      }
      syncControlExposure(runtime, record)
    runtime.records.set(agent, record)
    runtime.controllers.set(agent, record)
    runtime.live.add(record)
    refreshStow(runtime, record)
    warnWhenNothingHidden(runtime, agent, record)
    return record
  } catch (error) {
    runtime.report(`unexpected failure while wrapping agent ${labelOf(agent)} (${describe(error)})`)
    return undefined
  } finally {
    runtime.refreshing = Math.max(0, (runtime.refreshing ?? 1) - 1)
  }
}

/** Agent 已销毁：移除 controller/store 项，释放控制工具并撤销收起限制。 */
export function forgetAgent(runtime, agent) {
  try {
    if (agent === null || typeof agent !== 'object') return
    const record = runtime.controllers.get(agent)
    runtime.controllers.delete(agent)
    if (record === undefined) return
    runtime.live.delete(record)
    if (runtime.records.get(agent) === record) runtime.records.delete(agent)
    releaseControls(record)
    forgetStowState(runtime, record)
    if (record.owner === runtime) {
      record.owner = null
      record.bypass = true
      record.active.clear()
      record.cache.clear()
    }
  } catch { /* 清理路径绝不抛错 */ }
}

/**
 * 插件卸载/禁用：释放控制工具、撤销收起限制、放弃所有权；保留 active 与
 * stow 快照，不删除 store，供重载后复用。
 */
export function disposeAll(runtime) {
  try {
    for (const record of [...runtime.live]) {
      runtime.live.delete(record)
      try { runtime.controllers.delete(record.agent) } catch { /* ignore */ }
      if (record.owner === runtime) {
        releaseControls(record)
        liftStowRestriction(runtime, record)
        record.owner = null
        record.bypass = true
        record.cache.clear()
      }
    }
    runtime.live.clear()
    runtime.disposed = true
  } catch { /* 清理路径绝不抛错 */ }
}

/** 保存控制工具定义；对已绑定且仍归本 runtime 的 record 立即（重新）注册。 */
export function attachControls(runtime, tools) {
  try {
    runtime.controlTools = tools !== null && typeof tools === 'object' ? tools : undefined
    for (const record of [...runtime.live]) {
      if (record.owner !== runtime) continue
      if (registerControls(runtime, record)) {
        syncControlExposure(runtime, record)
        continue
      }
      demoteRecord(runtime, record)
      liftStowRestriction(runtime, record)
    }
  } catch (error) {
    runtime.report(`cannot attach the toolbox control tools (${describe(error)})`)
  }
}
