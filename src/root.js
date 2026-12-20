/**
 * ToolboxRoot：一个纯 JS 的根注册表聚合器，实现 DSH ToolRegistry 的
 * register/include/get/getAll，并额外提供未过滤视图 getAllUnfiltered(scope)。
 * 不依赖任何宿主包；include 的来源只需实现 get(name, scope) 与 getAll(scope)。
 */

/**
 * @param {object} options
 * @param {(name: string) => boolean} options.isHidden 判断工具是否被收起；异常原样抛出。
 * @param {{ has(name: string): boolean }} options.active 当前已激活工具名（可变引用，实时读取）。
 * @returns {{
 *   register(tool: object): () => void,
 *   include(source: { get(name: string, scope?: unknown): unknown, getAll(scope?: unknown): Iterable<object> }): () => void,
 *   get(name: string, scope?: unknown): object | undefined,
 *   getAll(scope?: unknown): object[],
 *   getAllUnfiltered(scope?: unknown): object[],
 * }}
 */
export function createToolboxRoot({ isHidden, active } = {}) {
  if (typeof isHidden !== 'function') throw new TypeError('createToolboxRoot: isHidden must be a function')
  if (active === null || typeof active !== 'object' || typeof active.has !== 'function') {
    throw new TypeError('createToolboxRoot: active must be a Set or expose has(name)')
  }

  // 自有注册与 include 都按加入顺序保留；同名时先出现者胜，不抛重复错误。
  const own = []
  const includes = []

  const getAllUnfiltered = (scope) => {
    const seen = new Set()
    const result = []
    const add = (tool) => {
      if (tool === null || typeof tool !== 'object' || seen.has(tool.name)) return
      seen.add(tool.name)
      result.push(tool)
    }

    for (const { tool } of own) add(tool)
    for (const { source } of includes) {
      const entries = source.getAll(scope)
      if (entries === undefined || entries === null) continue
      for (const tool of entries) add(tool)
    }
    return result
  }

  return {
    register(tool) {
      const entry = { tool }
      own.push(entry)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        const index = own.indexOf(entry)
        if (index !== -1) own.splice(index, 1)
      }
    },

    include(source) {
      if (source === null || typeof source !== 'object' || typeof source.get !== 'function' || typeof source.getAll !== 'function') {
        throw new TypeError('ToolboxRoot.include: source must implement get() and getAll()')
      }
      const entry = { source }
      includes.push(entry)
      let disposed = false
      return () => {
        if (disposed) return
        disposed = true
        const index = includes.indexOf(entry)
        if (index !== -1) includes.splice(index, 1)
      }
    },

    get(name, scope) {
      for (const { tool } of own) {
        if (tool.name === name) return tool
      }
      for (const { source } of includes) {
        // get 不做隐藏过滤，供代理调度读取原定义；scope 原样传给来源。
        const tool = source.get(name, scope)
        if (tool !== undefined) return tool
      }
      return undefined
    },

    getAllUnfiltered,

    getAll(scope) {
      return getAllUnfiltered(scope).filter((tool) => !isHidden(tool.name) || active.has(tool.name))
    },
  }
}
