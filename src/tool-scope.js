/**
 * Read tool definitions from a DSH tools service without depending on the
 * selected root's presentation.
 *
 * DSH 0.4.1 made the PTC root (`run_code`) the default session mode. Under
 * that root `tools.getAll(scope)` returns only the `run_code` entry, while
 * the real tool registrations live in the scope's inherited layers and are
 * exposed to programs through the generated SDK. The registration view is
 * reachable only through the service's scope-reader methods
 * (`visible(scope)` / `names(scope)`) plus the public `getRegistration`.
 * Those helpers are feature-detected: an older host without them keeps using
 * the root's `getAll` result.
 */

/** Reserved PTC program entry name. */
export const PTC_ENTRY = 'run_code'

/** Materialize an array/iterable without throwing. */
export function readList(value) {
  if (value === null || value === undefined) return []
  try {
    if (Array.isArray(value)) return value
    if (typeof value[Symbol.iterator] === 'function') return Array.from(value)
  } catch { /* not iterable */ }
  return []
}

/** True when a root's `getAll` result is the PTC presentation (`[run_code]`). */
export function isPtcEntries(entries) {
  if (!Array.isArray(entries) || entries.length !== 1) return false
  return entries[0] !== null && typeof entries[0] === 'object' && entries[0].name === PTC_ENTRY
}

/** Names the scope can currently see (restrictions applied), or [] when unavailable. */
export function visibleNamesOf(tools, scope) {
  try {
    if (tools !== null && tools !== undefined && typeof tools.visible === 'function') {
      const map = tools.visible(scope)
      if (map !== null && typeof map === 'object' && typeof map.keys === 'function') return [...map.keys()]
    }
  } catch { /* fall through to names() */ }
  try {
    if (tools !== null && tools !== undefined && typeof tools.names === 'function') {
      const known = tools.names(scope)?.known
      if (known !== null && known !== undefined && typeof known[Symbol.iterator] === 'function') return [...known]
    }
  } catch { /* unavailable */ }
  return []
}

/** Names a scope inherits and can mask with `tools.restrict`, ignoring restrictions. */
export function restrictableNamesOf(tools, scope) {
  try {
    if (tools !== null && tools !== undefined && typeof tools.names === 'function') {
      const result = tools.names(scope)
      const restrictable = result?.restrictable
      if (restrictable !== null && restrictable !== undefined && typeof restrictable[Symbol.iterator] === 'function') return [...restrictable]
      const known = result?.known
      if (known !== null && known !== undefined && typeof known[Symbol.iterator] === 'function') return [...known]
    }
  } catch { /* fall through */ }
  return visibleNamesOf(tools, scope)
}

/**
 * Definitions visible to `scope`, bypassing the PTC root's single `run_code`
 * entry. Native roots (or any non-PTC root) keep returning their own
 * `getAll` entries unchanged.
 *
 * @param tools - the tools service.
 * @param scope - an Agent, a preset scope key, or undefined for the global view.
 * @returns an array of ToolDefinition objects.
 */
export function scopeVisibleDefinitions(tools, scope) {
  if (tools === null || tools === undefined) return []
  let entries = []
  if (typeof tools.getAll === 'function') {
    try { entries = readList(tools.getAll(scope)) } catch { entries = [] }
  }
  if (!isPtcEntries(entries)) return entries
  if (typeof tools.getRegistration !== 'function') return []
  const definitions = []
  const seen = new Set()
  for (const name of visibleNamesOf(tools, scope)) {
    if (typeof name !== 'string' || name.length === 0 || name === PTC_ENTRY || seen.has(name)) continue
    let definition
    try { definition = tools.getRegistration(name, scope) } catch { definition = undefined }
    if (definition === null || definition === undefined || typeof definition !== 'object') continue
    if (typeof definition.name !== 'string' || definition.name.length === 0) continue
    seen.add(name)
    definitions.push(definition)
  }
  return definitions
}

/**
 * Names the Agent's own tools layer registers (or includes), feature-detected
 * from the scoped tools service. DSH's scoped `agent.ctx.tools` exposes the
 * layer as `ownLayer()`; an unscoped service would return the global layer,
 * so this must only be called with the Agent's scoped service (via
 * `agent.ctx.tools`). Hosts without that method return undefined and callers
 * fall back to the restrictable-names heuristic.
 */
export function ownToolNamesOf(agent) {
  try {
    const tools = agent?.ctx?.tools
    if (tools === null || tools === undefined || typeof tools.ownLayer !== 'function') return undefined
    const layer = tools.ownLayer()
    if (layer === null || layer === undefined) return new Set()
    if (typeof layer.candidates === 'function') {
      const candidates = layer.candidates(agent)
      if (candidates !== null && typeof candidates === 'object' && typeof candidates.keys === 'function') return new Set(candidates.keys())
    }
    if (typeof layer.names === 'function') {
      const names = layer.names()
      if (names !== null && names !== undefined && typeof names[Symbol.iterator] === 'function') return new Set(names)
    }
    return undefined
  } catch {
    return undefined
  }
}
