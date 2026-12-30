/**
 * 插件编排：校验配置、装配「按预设禁用工具」子系统、注册唯一的配置面板 HTTP
 * API（/toolbox-api，含 stow 与 disable 两类能力）、注册 Stowed tools 提示词段、
 * 监听 Agent 生命周期，并为已存在的 Agent 安装过滤根。两个控制工具由 runtime 按
 * 已包裹 Agent 注册到各自的 tools 层；事件回调与安装失败绝不抛错，只走警告。
 *
 * 两半彼此独立：stow 由 enabled/mode/rules/keep 控制；disable 由
 * disableEnabled/disabled 控制，并且必须在 stow 的 early return 之前装配，
 * 这样 stow 关闭或 rules 为空时 disable 的 API 与限制器照常工作。
 */
import { createToolboxApiRouter } from './api.js'
import { createToolDisableSubsystem } from './disable.js'
import { sendJson } from './http.js'
import { API_PREFIX, buildPanelState, savePanelConfig } from './panel-state.js'
import { normalizeConfig } from './rules.js'
import { createRuntime } from './runtime.js'
import { createToolboxTools } from './tools.js'

export const inject = ['tools', 'systemPrompt', 'agents']

const CATALOG_SECTION = 'toolbox:catalog'
const FALLBACK_ORDER = 3100

/** 把任意抛出值转成一行可读文本。 */
function describe(error) {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
}

/** 读取宿主服务：优先 ctx.get，回退属性访问。 */
function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const found = ctx.get(name)
      if (found !== undefined && found !== null) return found
    }
  } catch { /* 回退到属性访问 */ }
  try { return ctx?.[name] } catch { return undefined }
}

export function apply(ctx, config = {}) {
  const normalized = normalizeConfig(config)

  // 安全警告：优先 ctx.logger.warn，否则 console.warn；日志自身失败也不能影响宿主。
  const warn = (message) => {
    const line = `toolbox: ${message}`
    try {
      const logger = ctx.logger
      if (logger !== null && logger !== undefined && typeof logger.warn === 'function') {
        logger.warn(line)
        return
      }
    } catch { /* 日志失败时退回 console */ }
    try { console.warn(line) } catch { /* 日志绝不抛错 */ }
  }

  // 按预设禁用工具：与 stow 的 enabled/rules 无关，所以在 early return 之前装配。
  // 必须传原始 config（不是 normalized）：disableEnabled/disabled 是 volatile
  // 引用，只能经 src/disable-settings.js 解包，normalized 里没有这两个字段。
  // disableEnabled 为 false 时它不施加限制、不注册监听，但 buildState/updateState 可用。
  const disable = createToolDisableSubsystem({ ctx, config, warn })

  // 配置面板 API 与插件是否生效无关：默认配置 rules=[]，面板必须仍能打开并保存。
  // 每次 GET 都从当前入口配置（normalized，随行重启刷新）和实时工具目录构建；
  // POST 成功后宿主会重启本行，Client 随后再 GET /state 取新状态。
  /**
   * Unified save (stow fields + optional `disabled` map): persist through the
   * one configEditor edit first; only after it succeeded, push a saved
   * `disabled` table into the live deny table + Agent scopes as well. A real
   * host restarts this row for ordinary-field changes (the new apply re-reads
   * the persisted table), but a volatile-only change may be committed in place
   * without a remount — applying it here keeps the live restrictions and
   * GET /disable/state in sync either way. A failed save throws before this.
   */
  const saveConfig = async (nextConfig) => {
    await savePanelConfig(ctx, nextConfig)
    if (nextConfig.disabled !== undefined) {
      try {
        disable.applyDisabled(nextConfig.disabled)
      } catch (error) {
        // The config was persisted; a live-apply surprise must not turn the
        // save into a fake failure.
        warn(`could not apply the saved disabled table to live agents (${describe(error)})`)
      }
    }
  }

  const router = createToolboxApiRouter({
    buildState: () => buildPanelState(ctx, normalized),
    saveConfig,
    buildDisableState: () => disable.buildState(),
    updateDisableState: (presetId, disabled) => disable.updateState(presetId, disabled),
  })

  const handler = (req, res, peer) => {
    // 路由准入由宿主完成（auth: 'required'）：这里再守一道，拿不到 peer 就绝不下发。
    if (peer === undefined || peer === null) {
      return sendJson(res, 403, { ok: false, error: 'forbidden' })
    }
    return router(req, res)
  }

  /** 等宿主 webServer 就绪后注册前缀路由；返回 disposer，失败仅告警。 */
  const registerApi = () => {
    const webServer = serviceOf(ctx, 'webServer')
    if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') {
      warn('the webServer service is unavailable; the toolbox API is not registered')
      return () => {}
    }
    let dispose
    try {
      dispose = webServer.register({ kind: 'prefix', path: API_PREFIX, handler, auth: 'required' })
    } catch (error) {
      // 前缀已被其它组合成员占用：保持惰性，不让 fiber 失败。
      warn(`registering ${API_PREFIX} failed (${describe(error)})`)
      return () => {}
    }
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
      } catch { /* already removed */ }
    }
  }

  // 路由生命周期由 ctx.effect + ctx.inject(['webServer']) 持有，卸载即注销。
  // 没有 ctx.inject 的旧/测试上下文直接尝试注册；拿不到 webServer 只告警。
  ctx.effect(() => {
    try {
      if (typeof ctx.inject === 'function') return ctx.inject(['webServer'], registerApi)
      return registerApi()
    } catch (error) {
      warn(`could not register the toolbox HTTP API (${describe(error)})`)
      return () => {}
    }
  }, 'toolbox: HTTP API route')

  if (!normalized.enabled || normalized.rules.length === 0) return

  const runtime = createRuntime({ ctx, config: normalized, warn })
  runtime.isDisabledForAgent = disable.isDisabledForAgent
  const controlTools = createToolboxTools(runtime)
  // 控制工具不全局注册：只有成功包裹的 Agent 才在自己的 tools 层注册它们。
  // PTC 根下只注册 toolbox_open；根类型在 tools/change 后重新识别。
  runtime.attachControlTools(controlTools)

  let order = FALLBACK_ORDER
  try {
    const resolved = typeof ctx.systemPrompt.getSectionOrder === 'function'
      ? ctx.systemPrompt.getSectionOrder('MCP_SERVERS')
      : undefined
    if (Number.isFinite(resolved)) order = resolved
  } catch (error) {
    warn(`could not resolve the MCP_SERVERS section order; using ${FALLBACK_ORDER} (${describe(error)})`)
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: CATALOG_SECTION,
    order,
    interpolate: false,
    text: (context) => runtime.catalogFor(context),
  }), 'toolbox: stowed tools catalog')

  // PTC 收起：SDK 声明段照常由核心生成，这里只按规则剔除收起工具的声明；
  // 工具注册和程序绑定保持不变，toolbox_open 只把完整用法作为工具结果注入，
  // 因此打开工具不会再改动系统提示词（也不会触发整段 SDK 重发）。
  ctx.effect(() => ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = typeof next === 'function' ? await next() : assembly
    try {
      return runtime.filterAssembly(result, context)
    } catch (error) {
      warn(`system-prompt/assemble could not filter the PTC SDK (${describe(error)})`)
      return result
    }
  }), 'toolbox: filter stowed declarations from the PTC SDK')

  ctx.effect(() => ctx.on('agent/created', (payload) => {
    try {
      runtime.installAgent(payload?.agent)
    } catch (error) {
      // agent/created 是串行事件：这里抛出会连带 Agent 创建失败。
      warn(`agent/created could not be handled (${describe(error)})`)
    }
  }), 'toolbox: wrap a created agent')

  ctx.effect(() => ctx.on('agent/disposed', (payload) => {
    try {
      runtime.forgetAgent(payload?.agent)
    } catch { /* Agent 自身的清理会释放作用域资源；这里清理记录与控制工具 */ }
  }), 'toolbox: forget a disposed agent')

  // tools/change 带着 restriction 的增删回显；runtime.refreshAll 自己防重入。
  // 根切换（原生 <-> PTC）也会触发它，刷新时重新识别根类型并重注册控制工具。
  // 按 Agent 动态增减的工具（AgentToolRegistry.set）不触发该事件，目录在
  // catalogFor 渲染时还会再刷新一次，赶在 PTC 的 tools:sdk 与 SDK 过滤之前。
  ctx.effect(() => ctx.on('tools/change', () => {
    try {
      runtime.refreshAll()
    } catch (error) {
      warn(`tools/change could not be handled (${describe(error)})`)
    }
  }), 'toolbox: refresh stow restrictions when tools change')

  // 原生 Agent 的 per-Agent 动态工具（AgentToolRegistry.set）不触发
  // tools/change。抓住 turn/start 与 step/end，在下一步 ToolStep.capture
  // 之前做一次轻量刷新，避免当前步骤的工具声明与 deny 不一致。
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    try {
      const type = event?.type
      if (type !== 'turn/start' && type !== 'step/end') return
      const agent = runtime.agentForContext({ session })
      if (agent !== undefined) runtime.refreshAgent(agent)
    } catch (error) {
      warn(`session/event could not be handled (${describe(error)})`)
    }
  }), 'toolbox: refresh the stow restriction before the next tool step')

  // 卸载/禁用：释放控制工具并撤销收起限制，record 留在共享 store 中供重载复用。
  ctx.effect(() => () => {
    try { runtime.disposeAll() } catch { /* 清理路径绝不抛错 */ }
  }, 'toolbox: release every wrapped agent on unload')

  // 预热：插件加载前已存在的 Agent 也要安装（agent/created 只覆盖之后创建的）。
  let existing = []
  try {
    const agents = ctx.get?.('agents') ?? ctx.agents
    const listed = agents?.list?.()
    if (Array.isArray(listed)) existing = listed
    else if (listed !== null && listed !== undefined && typeof listed[Symbol.iterator] === 'function') existing = [...listed]
  } catch (error) {
    warn(`could not list existing agents (${describe(error)})`)
  }
  for (const agent of existing) {
    try {
      runtime.installAgent(agent)
    } catch (error) {
      warn(`could not wrap an existing agent (${describe(error)})`)
    }
  }
}
