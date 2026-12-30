/**
 * ToolboxRuntime：为每个 Agent 安装收起限制（原生与 PTC 共用 tools.restrict）
 * 并管理生命周期。工具箱不替换宿主的根注册表，因此同一会话在原生与 PTC 预设
 * 之间切换时，根由 DSH 自己更换，工具箱只需在 tools/change 后重新识别当前呈现、
 * 重注册控制工具并刷新限制。record 存在全局共享 WeakMap（按 Agent 键）里，
 * 跨插件重载复用。绑定/接管逻辑在 bind.js，open/call/模式判定在 proxy.js，
 * 这里保留分层委托与目录生成。
 */
import { attachControls, describe, disposeAll as releaseRuntime, forgetAgent as forgetRuntime, installAgent as installRuntime, refreshRecord, restoreActive as restoreRuntimeActive } from './bind.js'
import { buildCatalogText } from './catalog.js'
import { filterPtcAssembly } from './sdk-filter.js'
import { isPtcRecord, stowHiddenDefinitions } from './stow.js'
import { callProxied, modeFor, openStowed, routeOf, supportsToolUpdate } from './proxy.js'
import { isReservedName, matchesPattern, resolveRule, summaryFor } from './rules.js'

/** 全局共享 store 的符号键：WeakMap<Agent, record>。 */
export const AGENT_ROOTS_KEY = Symbol.for('dsh-toolbox.agentRoots')

/** 懒创建并返回宿主全局共享的 Agent 根 store。 */
export function getAgentRoots() {
  try {
    const existing = globalThis[AGENT_ROOTS_KEY]
    if (existing !== null && typeof existing === 'object' && typeof existing.get === 'function') return existing
    const created = new WeakMap()
    globalThis[AGENT_ROOTS_KEY] = created
    return created
  } catch {
    return new WeakMap()
  }
}

export class ToolboxRuntime {
  /**
   * @param {{ ctx?: object, config?: object, warn?: (message: string) => void, records?: WeakMap }} [options]
   * records 可注入隔离的 WeakMap（测试用）；省略时使用全局共享 store。
   */
  constructor({ ctx, config, warn, records } = {}) {
    this.ctx = ctx
    this.config = config ?? { enabled: true, mode: 'auto', rules: [], keep: [] }
    this.warn = typeof warn === 'function' ? warn : () => {}
    // 与共享 store 是同一份 WeakMap：record 对象按 Agent 键跨 runtime 复用。
    this.records = records !== undefined && records !== null ? records : getAgentRoots()
    /** 本 runtime 当前拥有的 record：agent → record。 */
    this.controllers = new WeakMap()
    /** 保活本 runtime 拥有的 record，供卸载时遍历。 */
    this.live = new Set()
    /** 零命中告警去重：每个 Agent 只 report 一次。 */
    this.emptyWarned = new Set()
    /** 由 attachControlTools() 注入的两个控制工具定义，安装/接管时注册到 Agent 自己的层。 */
    this.controlTools = undefined
    this.disposed = false
    /** >0 while a stow restriction refresh is running; ignores our own tools/change echo. */
    this.refreshing = 0
  }

  /** 调用外部警告函数；它自身抛错也绝不能影响调用方。 */
  report(message) {
    try { this.warn(message) } catch { /* 警告失败不影响主流程 */ }
  }

  /** tools 服务：ctx.get('tools') ?? ctx.tools。 */
  readTools() {
    try {
      if (typeof this.ctx?.get === 'function') {
        const found = this.ctx.get('tools')
        if (found !== undefined && found !== null) return found
      }
    } catch { /* 回退到属性访问 */ }
    try { return this.ctx?.tools } catch { return undefined }
  }

  /** agents 服务：ctx.get('agents') ?? ctx.agents。 */
  readAgents() {
    try {
      if (typeof this.ctx?.get === 'function') {
        const found = this.ctx.get('agents')
        if (found !== undefined && found !== null) return found
      }
    } catch { /* 回退到属性访问 */ }
    try { return this.ctx?.agents } catch { return undefined }
  }

  /** 某个工具名当前是否被规则收起：保留名与 keep 永远可见，其余看规则是否命中。 */
  isHidden(name) {
    try {
      if (typeof name !== 'string' || name.length === 0) return false
      if (isReservedName(name)) return false
      const keep = this.config?.keep
      if (Array.isArray(keep)) {
        for (const pattern of keep) {
          if (matchesPattern(pattern, name)) return false
        }
      }
      return resolveRule(this.config?.rules, name).matched === true
    } catch { return false }
  }

  /** 从请求头恢复已激活的隐藏工具名（仅当 header 同时含两个控制工具）。 */
  restoreActive(agent, active) {
    restoreRuntimeActive(this, agent, active)
  }

  /** 为一个 Agent 安装或接管收起限制；成功后返回 record，失败仅警告并返回 undefined。 */
  installAgent(agent) {
    return installRuntime(this, agent)
  }

  /** Agent 已销毁：移除本 runtime 的 controller 与 store 项，释放控制工具并撤销收起限制。 */
  forgetAgent(agent) {
    forgetRuntime(this, agent)
  }

  /** 插件卸载/禁用：释放控制工具、撤销收起限制并放弃所有权；保留 store 与 active。 */
  disposeAll() {
    releaseRuntime(this)
  }

  /** True while a stow refresh mutation is in flight (the `tools/change` guard). */
  isRefreshing() {
    return (this.refreshing ?? 0) > 0
  }

  /** Re-detect the root presentation and recompute every live record (called after `tools/change`). */
  refreshAll() {
    if (this.disposed || this.isRefreshing()) return
    this.refreshing = (this.refreshing ?? 0) + 1
    try {
      for (const record of [...this.live]) {
        if (record.owner !== this) continue
        // Another plugin's restriction may have just made a previously
        // unreadable stowed tool visible (or a preset replaced it). Retry only
        // those unread names; the positive definition cache is revalidated by
        // the throttled probe, explicit open/call, or a preset change, so an
        // unrelated tools/change does not thaw every stowed tool.
        if (record.stow?.unreadable instanceof Set && record.stow.unreadable.size > 0) record.stow.unreadable = new Set()
        refreshRecord(this, record)
      }
    } catch (error) {
      this.report(`cannot refresh the stow restrictions (${describe(error)})`)
    } finally {
      this.refreshing = Math.max(0, (this.refreshing ?? 1) - 1)
    }
  }

  /** 注入两个控制工具定义；此后每个成功绑定的 Agent 在自己的 tools 层注册它们。 */
  attachControlTools(tools) {
    attachControls(this, tools)
  }

  /** 读取当前路由：依次尝试 model.current()、请求头 config、静态 options。 */
  routeOf(agent) {
    return routeOf(this, agent)
  }

  /** Light refresh of one Agent (no definition-cache invalidation). */
  refreshAgent(agent) {
    if (this.disposed) return
    try {
      const record = this.controllers.get(agent)
      if (record === undefined || record.owner !== this || record.bypass === true) return
      if (this.isRefreshing()) return
      this.refreshing = (this.refreshing ?? 0) + 1
      try {
        refreshRecord(this, record)
      } finally {
        this.refreshing = Math.max(0, (this.refreshing ?? 1) - 1)
      }
    } catch (error) {
      this.report(`cannot refresh the stow restriction for an Agent (${describe(error)})`)
    }
  }

  /** 当前路由是否支持 toolUpdate（结果按 record.cache 缓存为 Promise）。 */
  async supportsToolUpdate(agent) {
    return supportsToolUpdate(this, agent)
  }

  /** 最终生效的模式：rule.mode ?? config.mode；auto 按路由能力选 lazy，否则 proxy。 */
  async modeFor(agent, rule) {
    return modeFor(this, agent, rule)
  }

  /** 该 Agent 是否被禁用子系统隐藏（禁用优先于收起）。 */
  isExternallyHidden(agent, name) {
    try {
      return typeof this.isDisabledForAgent === 'function' && this.isDisabledForAgent(agent, name) === true
    } catch {
      return false
    }
  }

  /** 取得本 runtime 当前拥有且未透传的 record；否则返回 undefined。 */
  controllerFor(agent) {
    try {
      const record = this.controllers.get(agent)
      if (record === undefined || record.owner !== this || record.bypass === true) return undefined
      return record
    } catch { return undefined }
  }

  /** toolbox_open：返回完整用法文档；lazy 新激活会加入 active，proxy 不改变 active。 */
  async open(agent, name) {
    return openStowed(this, agent, name)
  }

  /** toolbox_call：只代理 proxy 模式的隐藏工具，嵌套 calls[0].id 复用外层 exec.callId。 */
  async call(agent, name, args, exec) {
    return callProxied(this, agent, name, args, exec)
  }

  /** 由提示词装配上下文找到 Agent：scope 直接是 Agent，或 session.id 经 agents 服务查找。 */
  agentForContext(context) {
    try {
      const scope = context?.scope
      if (scope !== null && typeof scope === 'object' && this.controllers.has(scope)) return scope
      const id = context?.session?.id
      if (id === undefined || id === null) return undefined
      const agents = this.readAgents()
      if (agents === undefined || agents === null || typeof agents.get !== 'function') return undefined
      const agent = agents.get(id)
      return agent !== null && typeof agent === 'object' ? agent : undefined
    } catch { return undefined }
  }

  /** 目录文本：列出全部被规则收起的工具（含已激活项），按名稳定排序。 */
  catalogFor(context) {
    try {
      const agent = this.agentForContext(context)
      if (agent === undefined) return ''
      const record = this.controllerFor(agent)
      if (record === undefined) return ''
      // Rendered during systemPrompt.assemble before the PTC SDK section
      // (orders 3100 < 5000); refreshing here keeps the step's SDK in sync
      // even when a provider updated its per-agent set without tools/change.
      this.refreshing = (this.refreshing ?? 0) + 1
      try {
        refreshRecord(this, record)
      } finally {
        this.refreshing = Math.max(0, (this.refreshing ?? 1) - 1)
      }
      if (record.stowSuspended === true) return ''
      const ptc = isPtcRecord(record)
      const all = stowHiddenDefinitions(this, record)
      const entries = []
      for (const definition of Array.isArray(all) ? all : []) {
        const name = definition?.name
        if (typeof name !== 'string' || !this.isHidden(name)) continue
        if (this.isExternallyHidden(agent, name)) continue
        const rule = resolveRule(this.config?.rules, name)
        entries.push({ name, summary: summaryFor(definition, rule) })
      }
      return buildCatalogText(entries, { programmatic: ptc })
    } catch (error) {
      this.report(`cannot build the stowed tools catalog (${describe(error)})`)
      return ''
    }
  }

  /** PTC 提示词装配：从 tools:sdk 里剔除收起工具的声明（不改绑定、不改系统提示词语义）。 */
  filterAssembly(assembly, context) {
    return filterPtcAssembly(this, assembly, context)
  }
}

/** 工厂：返回一个 ToolboxRuntime 实例；records 可注入隔离的 WeakMap（默认全局共享 store）。 */
export function createRuntime(options = {}) {
  return new ToolboxRuntime(options)
}
