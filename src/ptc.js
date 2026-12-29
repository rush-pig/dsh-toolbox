/**
 * PTC-mode stow support (internal module used by bind.js / proxy.js / catalog).
 *
 * A PTC root offers only `run_code` directly: programs call every other tool
 * through the generated TypeScript SDK, whose bindings come from the Agent's
 * inherited registrations after restrictions. The toolbox therefore cannot
 * wrap the root with its own `ToolboxRoot`. Instead it hides stowed tools
 * with a scoped `tools.restrict({ deny })` owned by this plugin: the PTC root
 * drops denied tools from the SDK and from program bindings. Opening a tool
 * lifts this one restriction entry (dispose + re-register without that name)
 * so the next step's SDK declares it; PTC has no proxy mode because a program
 * only receives the bindings declared for its step.
 *
 * DSH's `getRegistration` honors restrictions, so definitions hidden only by
 * this plugin are kept in a snapshot cache; an unknown hidden name is briefly
 * released and re-covered inside the same synchronous refresh.
 */
import { isReservedName } from './rules.js'
import { restrictableNamesOf, scopeVisibleDefinitions } from './tool-scope.js'

/** Readable agent label for diagnostics. */
function labelOf(agent) {
  try {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id === 'string' && id.length > 0) return `"${id}"`
  } catch { /* ignore */ }
  return '(unknown)'
}

/** One-line message of an unknown thrown value. */
function describe(error) {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
}

/** PTC records carry this kind; native records leave it undefined. */
export const PTC_KIND = 'ptc'

/** True when the record was created for a PTC-rooted Agent. */
export function isPtcRecord(record) {
  return record !== null && record !== undefined && record.kind === PTC_KIND
}

/**
 * Create (or rebind) the PTC state held by a record.
 * @param runtime - the owning ToolboxRuntime (used by `refresh`).
 * @param record - the record being installed or reused.
 * @param existing - state kept from an earlier install (optional).
 */
export function createPtcState(runtime, record, existing) {
  const state = existing ?? {
    definitions: new Map(),
    hideable: new Set(),
    denied: new Set(),
    disposer: undefined,
    applying: false,
  }
  state.refresh = () => {
    try { refreshPtc(runtime, record) } catch (error) {
      runtime.report(`cannot refresh the PTC stow restriction for agent ${labelOf(record?.agent)} (${describe(error)})`)
    }
  }
  return state
}

/** Dispose one scoped restriction without letting its failure escape. */
function disposePtcRestriction(runtime, record, disposer, action) {
  if (typeof disposer !== 'function') return
  try { disposer() } catch (error) {
    runtime.report(`cannot ${action} for agent ${labelOf(record?.agent)} (${describe(error)})`)
  }
}

/** Apply one scoped deny restriction; never throws. */
function applyPtcDeny(runtime, record, deny) {
  if (!Array.isArray(deny) || deny.length === 0) return { ok: true, disposer: undefined }
  const agent = record.agent
  const agentTools = agent?.ctx?.tools
  if (agentTools === null || agentTools === undefined || typeof agentTools.restrict !== 'function') {
    runtime.report(`agent ${labelOf(agent)} has no scoped tools.restrict(); the PTC stow rules cannot hide tools`)
    return { ok: false, disposer: undefined }
  }
  try {
    const disposer = agentTools.restrict({ deny })
    return { ok: true, disposer: typeof disposer === 'function' ? disposer : undefined }
  } catch (error) {
    runtime.report(`cannot restrict stowed tools for agent ${labelOf(agent)} (${describe(error)})`)
    return { ok: false, disposer: undefined }
  }
}

/** Remove this plugin's PTC restriction, if one is installed. Never throws. */
export function liftPtcRestriction(runtime, record) {
  const ptc = record?.ptc
  if (ptc === undefined || ptc === null) return
  const disposer = ptc.disposer
  ptc.disposer = undefined
  ptc.denied = new Set()
  disposePtcRestriction(runtime, record, disposer, 'lift the PTC stow restriction')
}

/**
 * Recompute the PTC snapshot and restriction for one Agent.
 *
 * The new deny mask is installed before the old one is disposed, so a normal
 * refresh is the intersection of both masks for an instant and never exposes
 * every stowed tool. Definitions matched by the rules must somehow be read
 * although `getRegistration` honors restrictions: visible definitions are
 * snapshotted from the inherited view, hidden ones are kept in the snapshot
 * cache, and a hidden name whose definition was never captured (for example a
 * tool disabled by another restriction when the rules started matching) is
 * temporarily left out of the new mask, read, then covered by the final mask.
 * The runtime's `refreshing` depth keeps our own `tools/change` echo from
 * recursing.
 */
export function refreshPtc(runtime, record) {
  const ptc = record?.ptc
  if (ptc === undefined || ptc === null || !isPtcRecord(record)) return
  if (record.owner === null || record.owner !== runtime || record.bypass === true) return
  if (ptc.applying === true) return
  ptc.applying = true
  runtime.refreshing = (runtime.refreshing ?? 0) + 1
  try {
    const agent = record.agent
    const tools = runtime.readTools()
    const oldDisposer = ptc.disposer
    const oldDenied = ptc.denied instanceof Set ? new Set(ptc.denied) : new Set()
    const cached = ptc.definitions instanceof Map ? ptc.definitions : new Map()
    const readVisible = () => {
      const map = new Map()
      for (const definition of scopeVisibleDefinitions(tools, agent)) {
        const name = definition?.name
        if (typeof name !== 'string' || name.length === 0 || name === 'run_code' || map.has(name)) continue
        map.set(name, definition)
      }
      return map
    }
    const preVisible = readVisible()
    const hideable = new Set()
    for (const name of restrictableNamesOf(tools, agent)) {
      if (typeof name === 'string' && name.length > 0) hideable.add(name)
    }
    for (const name of [...record.active]) {
      if (!runtime.isHidden(name) || (!hideable.has(name) && !preVisible.has(name) && !cached.has(name))) record.active.delete(name)
    }
    const deny = []
    for (const name of [...hideable].sort()) {
      if (isReservedName(name)) continue
      if (!runtime.isHidden(name) || record.active.has(name)) continue
      deny.push(name)
    }
    const captured = new Map()
    for (const name of deny) {
      if (preVisible.has(name)) captured.set(name, preVisible.get(name))
      else if (cached.has(name)) captured.set(name, cached.get(name))
    }
    const thaw = deny.filter((name) => !captured.has(name))
    const sameDeny = deny.length === oldDenied.size && deny.every((name) => oldDenied.has(name))
    if (sameDeny && thaw.length === 0 && (deny.length === 0 || typeof oldDisposer === 'function')) {
      // Stable surface: keep the existing mask so a per-step catalog render
      // does not add/lift restrictions (and emit tools/change) every step.
      const denySet = new Set(deny)
      for (const [name, definition] of cached) {
        if (!preVisible.has(name) && denySet.has(name)) preVisible.set(name, definition)
      }
      ptc.definitions = preVisible
      ptc.hideable = hideable
      ptc.denied = new Set(deny)
      return
    }
    let finalOk = true
    let finalDisposer
    if (thaw.length > 0) {
      const thawSet = new Set(thaw)
      const temp = applyPtcDeny(runtime, record, deny.filter((name) => !thawSet.has(name)))
      const tempDisposer = temp.ok ? temp.disposer : undefined
      disposePtcRestriction(runtime, record, oldDisposer, 'lift the previous PTC stow restriction')
      for (const [name, definition] of readVisible()) {
        if (!captured.has(name)) captured.set(name, definition)
      }
      const fin = applyPtcDeny(runtime, record, deny)
      finalOk = fin.ok
      finalDisposer = fin.disposer
      disposePtcRestriction(runtime, record, tempDisposer, 'lift the temporary PTC stow restriction')
    } else {
      const next = applyPtcDeny(runtime, record, deny)
      finalOk = next.ok
      finalDisposer = next.disposer
      disposePtcRestriction(runtime, record, oldDisposer, 'lift the previous PTC stow restriction')
    }
    const denySet = new Set(deny)
    const definitions = readVisible()
    for (const [name, definition] of captured) {
      if (!definitions.has(name) && denySet.has(name)) definitions.set(name, definition)
    }
    ptc.definitions = definitions
    ptc.hideable = hideable
    if (finalOk) {
      ptc.disposer = finalDisposer
      ptc.denied = new Set(deny)
    } else {
      disposePtcRestriction(runtime, record, finalDisposer, 'lift the failed PTC stow restriction')
      ptc.disposer = undefined
      ptc.denied = new Set()
    }
  } catch (error) {
    runtime.report(`cannot refresh the PTC stow restriction for agent ${labelOf(record?.agent)} (${describe(error)})`)
  } finally {
    ptc.applying = false
    runtime.refreshing = Math.max(0, (runtime.refreshing ?? 1) - 1)
  }
}

/** A stowed tool's definition from the latest snapshot, or undefined. */
export function ptcDefinitionFor(record, name) {
  const ptc = record?.ptc
  if (ptc === undefined || ptc === null) return undefined
  if (ptc.hideable?.has(name) !== true) return undefined
  return ptc.definitions?.get(name)
}

/** Every definition captured in the latest snapshot (stowed and visible). */
export function ptcAllDefinitions(record) {
  const definitions = record?.ptc?.definitions
  return definitions !== undefined && definitions !== null && typeof definitions.values === 'function'
    ? [...definitions.values()]
    : []
}

/** Snapshot definitions currently matched by the stow rules (catalog source). */
export function ptcHiddenDefinitions(runtime, record) {
  const ptc = record?.ptc
  if (ptc === undefined || ptc === null) return []
  const out = []
  for (const definition of ptcAllDefinitions(record)) {
    const name = definition?.name
    if (typeof name !== 'string' || !ptc.hideable?.has(name)) continue
    if (!runtime.isHidden(name)) continue
    out.push(definition)
  }
  return out
}

/** Release the state owned by a disposed Agent / unloaded runtime. */
export function forgetPtcState(runtime, record) {
  liftPtcRestriction(runtime, record)
  const ptc = record?.ptc
  if (ptc === undefined || ptc === null) return
  ptc.definitions = new Map()
  ptc.hideable = new Set()
}
