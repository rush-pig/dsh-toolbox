/**
 * 过滤根的绑定逻辑（内部模块，由 runtime.js 委托）。
 * - 原生 Agent：探测根、setRoot 自定义过滤根、计算原生 allow 排除集 presetHidden、注册两个控制工具；
 * - PTC Agent：不替换根，用 Agent 作用域的 tools.restrict 收起工具，只注册 toolbox_open；
 * - 复用 record：接管 owner、保留 active/presetHidden、重新注册控制工具；
 * - 卸载/销毁：释放控制工具、放弃所有权、让根透传（永不 dispose setRoot 的根）。
 */
import { createPtcState, forgetPtcState, isPtcRecord, liftPtcRestriction, ptcAllDefinitions, PTC_KIND, refreshPtc } from './ptc.js'
import { createToolboxRoot } from './root.js'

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
    for (const dispose of disposers) {
      try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

/**
 * 在 Agent 自己的 tools 层注册两个控制工具。注册前先释放旧 disposer；
 * 任一注册抛错时回滚已注册项、report 并返回 false（由调用方降级 record）。
 */
export function registerControls(runtime, record) {
  const pair = runtime.controlTools
  const agentTools = record?.agent?.ctx?.tools
  releaseControls(record)
  if (pair === undefined || pair === null || pair.openTool === undefined) return true
  if (agentTools === undefined || agentTools === null || typeof agentTools.register !== 'function') return true
  // PTC agents only call tools through run_code programs: a proxy control tool
  // cannot invoke a binding that this step's SDK did not declare, so PTC
  // registers toolbox_open only.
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
    runtime.report(`cannot register the toolbox control tools for agent ${labelOf(record.agent)} (${describe(error)})`)
    return false
  }
  record.controlDisposers = disposers
  return true
}

/** 每个 Agent 只告警一次：当前根里若没有任何被规则收起的已注册工具，提示检查匹配模式。 */
export function warnWhenNothingHidden(runtime, agent, record) {
  try {
    if (runtime.emptyWarned.has(agent)) return
    // PTC may proactively deny rule-matched names not visible to this Agent yet.
    if (isPtcRecord(record) && (record.ptc?.denied?.size ?? 0) > 0) return
    const all = isPtcRecord(record) ? ptcAllDefinitions(record) : record.root.getAllUnfiltered(agent)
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

/** 为一个 Agent 安装或接管过滤根（原生）或收起限制（PTC）；返回 record 或 undefined（失败仅 report）。 */
export function installAgent(runtime, agent) {
  try {
    if (runtime.disposed) return undefined
    if (agent === null || typeof agent !== 'object') return undefined
    const owned = runtime.controllers.get(agent)
    if (owned !== undefined && owned.owner === runtime) return owned

    // 共享 store 已有该 Agent 的 record（含上次生命周期留下的根）：只接管，绝不再次 setRoot。
    const existing = runtime.records.get(agent)
    if (existing !== undefined) {
      existing.owner = runtime
      existing.bypass = false
      existing.cache.clear()
      // 保留已有 active，只剔除新规则下不再隐藏的工具名；不从 header 重建。
      for (const name of [...existing.active]) {
        if (!runtime.isHidden(name)) existing.active.delete(name)
      }
      runtime.controllers.set(agent, existing)
      runtime.live.add(existing)
      if (!registerControls(runtime, existing)) {
        runtime.controllers.delete(agent)
        runtime.live.delete(existing)
        existing.owner = null
        existing.bypass = true
        if (isPtcRecord(existing)) liftPtcRestriction(runtime, existing)
        return undefined
      }
      if (isPtcRecord(existing)) {
        existing.ptc = createPtcState(runtime, existing, existing.ptc)
        refreshPtc(runtime, existing)
      }
      warnWhenNothingHidden(runtime, agent, existing)
      return existing
    }

    const agentCtx = agent.ctx
    if (agentCtx === undefined || agentCtx === null) return undefined
    const tools = runtime.readTools()
    if (tools === undefined || tools === null || typeof tools.getAll !== 'function') {
      runtime.report(`tools service is unavailable; agent ${labelOf(agent)} is left unwrapped`)
      return undefined
    }
    let current
    try {
      current = tools.getAll(agent)
    } catch (error) {
      runtime.report(`cannot inspect the current tool root of agent ${labelOf(agent)}; skipped (${describe(error)})`)
      return undefined
    }
    let listed = []
    try {
      listed = current === null || current === undefined ? [] : Array.from(current)
    } catch (error) {
      runtime.report(`cannot read the tool list of agent ${labelOf(agent)}; skipped (${describe(error)})`)
      return undefined
    }
    // PTC 根只直接暴露 run_code：不替换根，改用 Agent 作用域的 tools.restrict 收起工具。
    const ptcRoot = listed.some((tool) => tool !== null && typeof tool === 'object' && tool.name === 'run_code')

    const active = new Set()
    if (!ptcRoot) restoreActive(runtime, agent, active)
    // setRoot 前原生根可见的名字；之后多出来的就是被原生 allow 白名单拦掉的已注册工具。
    const beforeNames = new Set(listed.map((tool) => tool?.name))
    const record = { agent, kind: ptcRoot ? PTC_KIND : undefined, root: undefined, active, owner: runtime, bypass: false, cache: new Map(), presetHidden: new Set(), controlDisposers: [] }
    if (ptcRoot) {
      record.ptc = createPtcState(runtime, record)
      if (!registerControls(runtime, record)) {
        record.owner = null
        record.bypass = true
        runtime.records.set(agent, record)
        return undefined
      }
      runtime.records.set(agent, record)
      runtime.controllers.set(agent, record)
      runtime.live.add(record)
      refreshPtc(runtime, record)
      warnWhenNothingHidden(runtime, agent, record)
      return record
    }
    record.root = createToolboxRoot({
      isHidden: (name) => {
        if (record.presetHidden?.has(name) === true) return true
        const owner = record.owner
        return owner !== null && record.bypass !== true && owner.isHidden(name) === true
      },
      active: record.active,
    })
    try {
      // 必须安装在 Agent 自己的作用域根上，而不是全局 tools.setRoot。
      const agentTools = agentCtx.tools
      if (agentTools === null || agentTools === undefined || typeof agentTools.setRoot !== 'function') {
        record.owner = null
        runtime.report(`agent ${labelOf(agent)} has no scoped tools service; skipped`)
        return undefined
      }
      // setRoot 的 disposer 只释放根选择；本插件永不调用它（见文件头）。
      agentTools.setRoot(record.root)
    } catch (error) {
      record.owner = null
      runtime.report(`cannot install the toolbox root for agent ${labelOf(agent)}; skipped (${describe(error)})`)
      return undefined
    }
    try {
      const after = record.root.getAllUnfiltered(agent)
      record.presetHidden = new Set(
        (Array.isArray(after) ? after : [])
          .filter((tool) => tool !== null && typeof tool === 'object' && !beforeNames.has(tool.name))
          .map((tool) => tool.name),
      )
    } catch (error) {
      runtime.report(`cannot compute the native allowlist exclusions of agent ${labelOf(agent)} (${describe(error)})`)
    }
    if (!registerControls(runtime, record)) {
      // 已 setRoot 的新根仍需存入 store 以便后续复用/透传；但本次不绑定该 Agent。
      record.owner = null
      record.bypass = true
      runtime.records.set(agent, record)
      return undefined
    }
    runtime.records.set(agent, record)
    runtime.controllers.set(agent, record)
    runtime.live.add(record)
    warnWhenNothingHidden(runtime, agent, record)
    return record
  } catch (error) {
    runtime.report(`unexpected failure while wrapping agent ${labelOf(agent)} (${describe(error)})`)
    return undefined
  }
}

/** Agent 已销毁：移除本 runtime 的 controller 与 store 项，释放控制工具，不 dispose 根。 */
export function forgetAgent(runtime, agent) {
  try {
    if (agent === null || typeof agent !== 'object') return
    const record = runtime.controllers.get(agent)
    runtime.controllers.delete(agent)
    if (record === undefined) return
    runtime.live.delete(record)
    if (runtime.records.get(agent) === record) runtime.records.delete(agent)
    releaseControls(record)
    if (isPtcRecord(record)) forgetPtcState(runtime, record)
    if (record.owner === runtime) {
      record.owner = null
      record.bypass = true
      record.active.clear()
      record.cache.clear()
    }
  } catch { /* 清理路径绝不抛错 */ }
}

/**
 * 插件卸载/禁用：对 owner === this 的 record 先释放控制工具，再置 owner=null、
 * bypass=true、清能力缓存；**保留 active 与 presetHidden**，不释放根、不删除 store。
 */
export function disposeAll(runtime) {
  try {
    for (const record of [...runtime.live]) {
      runtime.live.delete(record)
      try { runtime.controllers.delete(record.agent) } catch { /* ignore */ }
      if (record.owner === runtime) {
        releaseControls(record)
        if (isPtcRecord(record)) liftPtcRestriction(runtime, record)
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
      if (registerControls(runtime, record)) continue
      runtime.controllers.delete(record.agent)
      runtime.live.delete(record)
      if (isPtcRecord(record)) liftPtcRestriction(runtime, record)
      record.owner = null
      record.bypass = true
    }
  } catch (error) {
    runtime.report(`cannot attach the toolbox control tools (${describe(error)})`)
  }
}
