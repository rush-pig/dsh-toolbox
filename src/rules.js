/**
 * 配置规范化、通配匹配、规则叠加与摘要生成的纯函数。
 * 本模块不依赖任何宿主包，也不读写文件或环境。
 */

/** 永远保持可见的控制工具名。 */
export const RESERVED_NAMES = new Set(['toolbox_open', 'toolbox_call', 'run_code'])

/** 允许的工具呈现模式。 */
export const MODES = ['auto', 'lazy', 'proxy']

/** 默认摘要长度上限（按 JS 字符串长度计）。 */
const DEFAULT_SUMMARY_LENGTH = 120

/**
 * 把任意值当作可去空白的字符串读取；非字符串一律视为空。
 * @param {unknown} value
 * @returns {string}
 */
function readText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 规范化单个模式值；不合法或未提供时返回 undefined。
 * @param {unknown} value
 * @returns {'auto' | 'lazy' | 'proxy' | undefined}
 */
function readMode(value) {
  const mode = readText(value)
  return MODES.includes(mode) ? mode : undefined
}

/**
 * 判断是否为保留名。
 * @param {unknown} name
 * @returns {boolean}
 */
export function isReservedName(name) {
  return RESERVED_NAMES.has(name)
}

/**
 * 防御式规范化配置：任何不合法的字段都退回默认值或被丢弃，绝不抛出。
 * 顶层 mode 缺省/不合法时为 auto；rule.mode 未提供或非法时省略（继承全局）。
 * @param {unknown} [raw]
 * @returns {{ enabled: boolean, mode: 'auto' | 'lazy' | 'proxy', rules: Array<{ match: string, summary?: string, mode?: 'auto' | 'lazy' | 'proxy' }>, keep: string[] }}
 */
export function normalizeConfig(raw = {}) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}

  const rules = []
  if (Array.isArray(source.rules)) {
    for (const candidate of source.rules) {
      if (candidate === null || typeof candidate !== 'object') continue
      const match = readText(candidate.match)
      if (match === '') continue
      const rule = { match }
      const summary = readText(candidate.summary)
      if (summary !== '') rule.summary = summary
      const mode = readMode(candidate.mode)
      if (mode !== undefined) rule.mode = mode
      rules.push(rule)
    }
  }

  const keep = []
  if (Array.isArray(source.keep)) {
    for (const candidate of source.keep) {
      const pattern = readText(candidate)
      if (pattern !== '') keep.push(pattern)
    }
  }

  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : true,
    mode: readMode(source.mode) ?? 'auto',
    rules,
    keep,
  }
}

/**
 * 把 `*` 当作任意字符（包括空串和换行）的 glob 匹配；其余字符全部按字面量匹配，区分大小写。
 * @param {unknown} pattern
 * @param {unknown} name
 * @returns {boolean}
 */
export function matchesPattern(pattern, name) {
  if (typeof pattern !== 'string' || typeof name !== 'string') return false
  const body = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\s\\S]*')
  return new RegExp(`^${body}$`).test(name)
}

/**
 * 按顺序叠加所有匹配的规则：matched 只增不减，summary 取最后一条非空，mode 取最后一条显式值。
 * @param {unknown} rules
 * @param {unknown} name
 * @returns {{ matched: boolean, summary: string | undefined, mode: 'auto' | 'lazy' | 'proxy' | undefined }}
 */
export function resolveRule(rules, name) {
  let matched = false
  let summary
  let mode

  if (Array.isArray(rules)) {
    for (const rule of rules) {
      if (rule === null || typeof rule !== 'object') continue
      if (!matchesPattern(rule.match, name)) continue
      matched = true
      const ruleSummary = readText(rule.summary)
      if (ruleSummary !== '') summary = ruleSummary
      const ruleMode = readMode(rule.mode)
      if (ruleMode !== undefined) mode = ruleMode
    }
  }

  return { matched, summary, mode }
}

/**
 * 综合配置判断一个工具是否应被收起：保留名与 keep 永远可见，其余看是否有规则命中。
 * 注意：是否启用由调用方决定，这里不检查 enabled。
 * @param {unknown} config
 * @param {unknown} name
 * @returns {boolean}
 */
export function isHiddenByConfig(config, name) {
  const normalized = normalizeConfig(config)
  if (isReservedName(name)) return false
  for (const pattern of normalized.keep) {
    if (matchesPattern(pattern, name)) return false
  }
  return resolveRule(normalized.rules, name).matched
}

/**
 * 清理 Markdown 与空白，得到单行纯文本。
 * @param {string} input
 * @returns {string}
 */
function cleanMarkdown(input) {
  let text = input

  // 代码围栏与语言标记：去掉围栏，保留代码内容。
  text = text.replace(/```[^\n]*\n?/g, ' ')
  // 图片与链接：保留可读文字。
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  // 常见的块级标记：标题、引用、列表、水平线。
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
  text = text.replace(/^[ \t]*>[ \t]?/gm, '')
  text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, '')
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, ' ')
  // 少量常见 HTML 标签。
  text = text.replace(/<\/?(?:p|br|div|span|b|i|strong|em|code|pre|a|ul|ol|li|h[1-6])(?:\s[^>]*)?\/?>/gi, ' ')
  // 强调、删除线与行内代码；下划线只处理成对强调，避免破坏 snake_case 标识符。
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/__([^_]+)__/g, '$1')
  text = text.replace(/~~([^~]+)~~/g, '$1')
  text = text.replace(/`([^`]*)`/g, '$1')
  text = text.replace(/(^|[^\w])\*([^*\n]+)\*/g, '$1$2')
  text = text.replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1$2')

  return text.replace(/\s+/g, ' ').trim()
}

/**
 * 从工具描述生成一行自动摘要。
 * 先清理 Markdown/空白；超长时优先在限制内的第一个句号（`.` 或 `。`）处结束，
 * 否则截断并补 `…`，最终长度不超过 maxLength。空描述返回 `No summary.`。
 * @param {unknown} description
 * @param {number} [maxLength]
 * @returns {string}
 */
export function autoSummary(description, maxLength = 120) {
  const text = cleanMarkdown(typeof description === 'string' ? description : '')
  if (text === '') return 'No summary.'

  const limit = Number.isFinite(maxLength) ? Math.max(0, Math.floor(maxLength)) : DEFAULT_SUMMARY_LENGTH
  if (text.length <= limit) return text
  if (limit === 0) return ''

  const boundary = text.search(/[.。]/)
  if (boundary !== -1 && boundary < limit) return text.slice(0, boundary + 1)

  return text.slice(0, limit - 1).trimEnd() + '…'
}

/**
 * 取规则摘要；规则未提供非空摘要时回退到工具描述的自动摘要。
 * @param {{ description?: unknown } | null | undefined} definition
 * @param {{ summary?: unknown } | null | undefined} [rule]
 * @returns {string}
 */
export function summaryFor(definition, rule) {
  const custom = readText(rule?.summary)
  if (custom !== '') return custom
  return autoSummary(definition?.description)
}
