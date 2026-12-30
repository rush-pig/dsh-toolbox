/**
 * Tool stow support shared by native and PTC roots (internal module used by
 * bind.js / proxy.js / catalog).
 *
 * The toolbox never replaces an Agent's root registry. Native roots hide
 * stowed tools with a scoped `tools.restrict({ deny })` owned by this plugin;
 * opening a lazy tool lifts its name from that mask so the next step declares
 * it again. PTC roots keep every registration (and its program binding) and
 * hide stowed tools only from the generated SDK prompt section (see
 * sdk-filter.js); opening a tool never changes the prompt there. Because no
 * root is installed by the toolbox, a preset switch (native <-> PTC) takes
 * effect in the same session; bind.js re-detects the current presentation on
 * refresh.
 *
 * DSH's `getRegistration` honors restrictions, so definitions hidden only by
 * this plugin are kept in a snapshot cache; an unknown hidden name is briefly
 * released and re-covered inside the same synchronous refresh.
 */
import { isReservedName } from './rules.js'
import { ownToolNamesOf, restrictableNamesOf, scopeVisibleDefinitions } from './tool-scope.js'

/**
 * How often a name that is denied but has no readable definition is probed
 * again. Per-Agent dynamic tool sets (`AgentToolRegistry.set`) emit no
 * `tools/change`, so a throttled probe is the only way to discover a tool that
 * becomes available between events without churning the mask on every step.
 */
const STOW_PROBE_INTERVAL_MS = 10_000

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

/** Records whose current root is the PTC presentation carry this kind. */
export const PTC_KIND = 'ptc'

/** True when the record is currently bound to a PTC-rooted Agent. */
export function isPtcRecord(record) {
  return record !== null && record !== undefined && record.kind === PTC_KIND
}

/**
 * Create (or rebind) the stow state held by a record.
 * @param runtime - the owning ToolboxRuntime (used by `refresh`).
 * @param record - the record being installed or reused.
 * @param existing - state kept from an earlier install (optional).
 */
export function createStowState(runtime, record, existing) {
  const state = existing ?? {
    definitions: new Map(),
    hideable: new Set(),
    denied: new Set(),
    disposer: undefined,
    applying: false,
  }
  if (!(state.transient instanceof Map)) state.transient = new Map()
  if (!(state.unreadable instanceof Set)) state.unreadable = new Set()
  if (!Number.isFinite(state.nextProbeAt)) state.nextProbeAt = 0
  if (!(state.shadowed instanceof Set)) state.shadowed = new Set()
  state.refresh = () => {
    try { refreshStow(runtime, record) } catch (error) {
      runtime.report(`cannot refresh the stow restriction for agent ${labelOf(record?.agent)} (${describe(error)})`)
    }
  }
  return state
}

/** Dispose one scoped restriction without letting its failure escape. */
function disposeStowRestriction(runtime, record, disposer, action) {
  if (typeof disposer !== 'function') return
  try { disposer() } catch (error) {
    runtime.report(`cannot ${action} for agent ${labelOf(record?.agent)} (${describe(error)})`)
  }
}

/** Apply one scoped deny restriction; never throws. */
function applyStowDeny(runtime, record, deny) {
  if (!Array.isArray(deny) || deny.length === 0) return { ok: true, disposer: undefined }
  const agent = record.agent
  const agentTools = agent?.ctx?.tools
  if (agentTools === null || agentTools === undefined || typeof agentTools.restrict !== 'function') {
    runtime.report(`agent ${labelOf(agent)} has no scoped tools.restrict(); the stow rules cannot hide tools`)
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

/** Remove this plugin's stow restriction, if one is installed. Never throws. */
export function liftStowRestriction(runtime, record) {
  const stow = record?.stow
  if (stow === undefined || stow === null) return
  const disposer = stow.disposer
  stow.disposer = undefined
  stow.denied = new Set()
  stow.shadowed = new Set()
  disposeStowRestriction(runtime, record, disposer, 'lift the stow restriction')
}

/**
 * Recompute the stow snapshot and restriction for one Agent.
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
export function refreshStow(runtime, record) {
  const stow = record?.stow
  if (stow === undefined || stow === null) return
  if (record.owner === null || record.owner !== runtime || record.bypass === true) return
  if (stow.applying === true) return
  if (isPtcRecord(record)) {
    refreshPtcStow(runtime, record)
    return
  }
  stow.applying = true
  runtime.refreshing = (runtime.refreshing ?? 0) + 1
  try {
    const agent = record.agent
    const tools = runtime.readTools()
    const oldDisposer = stow.disposer
    const oldDenied = stow.denied instanceof Set ? new Set(stow.denied) : new Set()
    const cached = stow.definitions instanceof Map ? stow.definitions : new Map()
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
    const transient = stow.transient instanceof Map ? stow.transient : new Map()
    const unreadable = stow.unreadable instanceof Set ? stow.unreadable : new Set()
    const suspended = record.stowSuspended === true
    const now = Date.now()
    const hideable = new Set()
    for (const name of restrictableNamesOf(tools, agent)) {
      if (typeof name === 'string' && name.length > 0) hideable.add(name)
    }
    for (const name of [...record.active]) {
      if (!runtime.isHidden(name) || (!hideable.has(name) && !preVisible.has(name) && !cached.has(name))) record.active.delete(name)
    }
    const deny = []
    if (!suspended) {
      for (const name of [...hideable].sort()) {
        if (isReservedName(name)) continue
        if (!runtime.isHidden(name) || record.active.has(name) || (transient.get(name) ?? 0) > 0) continue
        deny.push(name)
      }
    }
    // Periodic revalidation: per-Agent dynamic tool sets emit no tools/change,
    // so a stowed name can disappear (or reappear) without an event. On each
    // probe (throttled by STOW_PROBE_INTERVAL_MS) drop the cached definitions
    // and re-read every denied name; between probes only uncaptured,
    // non-unreadable names are thawed.
    const probeDue = deny.length > 0 && now >= (Number.isFinite(stow.nextProbeAt) ? stow.nextProbeAt : 0)
    const captured = new Map()
    if (!probeDue) {
      for (const name of deny) {
        if (preVisible.has(name)) captured.set(name, preVisible.get(name))
        else if (cached.has(name)) captured.set(name, cached.get(name))
      }
    }
    const thaw = deny.filter((name) => probeDue || (!captured.has(name) && !unreadable.has(name)))
    const sameDeny = deny.length === oldDenied.size && deny.every((name) => oldDenied.has(name))
    if (sameDeny && thaw.length === 0 && (deny.length === 0 || typeof oldDisposer === 'function')) {
      // Stable surface: keep the existing mask so a per-step catalog render
      // does not add/lift restrictions (and emit tools/change) every step.
      const denySet = new Set(deny)
      const shadowed = new Set(deny.filter((name) => preVisible.has(name)))
      for (const [name, definition] of cached) {
        if (!preVisible.has(name) && denySet.has(name)) preVisible.set(name, definition)
      }
      stow.definitions = preVisible
      stow.hideable = hideable
      stow.denied = new Set(deny)
      stow.shadowed = shadowed
      const keepDeny = new Set(deny)
      stow.unreadable = new Set([...unreadable].filter((name) => keepDeny.has(name) && !preVisible.has(name)))
      if (deny.length === 0) stow.nextProbeAt = 0
      else if (!Number.isFinite(stow.nextProbeAt) || stow.nextProbeAt <= now) stow.nextProbeAt = now + STOW_PROBE_INTERVAL_MS
      return
    }
    let finalOk = true
    let finalDisposer
    if (thaw.length > 0) {
      const thawSet = new Set(thaw)
      const temp = applyStowDeny(runtime, record, deny.filter((name) => !thawSet.has(name)))
      const tempDisposer = temp.ok ? temp.disposer : undefined
      disposeStowRestriction(runtime, record, oldDisposer, 'lift the previous stow restriction')
      for (const [name, definition] of readVisible()) {
        if (!captured.has(name)) captured.set(name, definition)
      }
      const fin = applyStowDeny(runtime, record, deny)
      finalOk = fin.ok
      finalDisposer = fin.disposer
      disposeStowRestriction(runtime, record, tempDisposer, 'lift the temporary stow restriction')
    } else {
      const next = applyStowDeny(runtime, record, deny)
      finalOk = next.ok
      finalDisposer = next.disposer
      disposeStowRestriction(runtime, record, oldDisposer, 'lift the previous stow restriction')
    }
    const denySet = new Set(deny)
    const definitions = readVisible()
    // Names still visible after the new mask is active are shadowed by the
    // Agent's own layer (or the mask failed): they are not stowable.
    const shadowed = new Set(deny.filter((name) => definitions.has(name)))
    for (const [name, definition] of captured) {
      if (!definitions.has(name) && denySet.has(name)) definitions.set(name, definition)
    }
    const nextUnreadable = new Set()
    for (const name of unreadable) {
      if (denySet.has(name) && !definitions.has(name)) nextUnreadable.add(name)
    }
    for (const name of thaw) {
      if (denySet.has(name) && !definitions.has(name)) nextUnreadable.add(name)
    }
    stow.unreadable = nextUnreadable
    if (deny.length === 0) stow.nextProbeAt = 0
    else stow.nextProbeAt = now + STOW_PROBE_INTERVAL_MS
    stow.definitions = definitions
    stow.hideable = hideable
    stow.shadowed = shadowed
    if (finalOk) {
      stow.disposer = finalDisposer
      stow.denied = new Set(deny)
    } else {
      disposeStowRestriction(runtime, record, finalDisposer, 'lift the failed stow restriction')
      stow.disposer = undefined
      stow.denied = new Set()
    }
  } catch (error) {
    runtime.report(`cannot refresh the stow restriction for agent ${labelOf(record?.agent)} (${describe(error)})`)
  } finally {
    stow.applying = false
    runtime.refreshing = Math.max(0, (runtime.refreshing ?? 1) - 1)
  }
}

/**
 * PTC stow state: no restriction is installed. Every registration stays
 * visible (and callable as a program binding); only the prompt filter in
 * sdk-filter.js removes stowed declarations from `tools:sdk`. The snapshot
 * feeds the catalog and toolbox_open, `shadowed` marks rule-matched tools the
 * plugin cannot hide (Agent-own registrations) so they remain declared, and
 * any restriction left over from an earlier native presentation is lifted.
 */
function refreshPtcStow(runtime, record) {
  const stow = record.stow
  if (stow === undefined || stow === null) return
  if (stow.applying === true) return
  stow.applying = true
  runtime.refreshing = (runtime.refreshing ?? 0) + 1
  try {
    const agent = record.agent
    const tools = runtime.readTools()
    const definitions = new Map()
    for (const definition of scopeVisibleDefinitions(tools, agent)) {
      const name = definition?.name
      if (typeof name !== 'string' || name.length === 0 || name === 'run_code' || definitions.has(name)) continue
      definitions.set(name, definition)
    }
    const hideable = new Set()
    for (const name of restrictableNamesOf(tools, agent)) {
      if (typeof name === 'string' && name.length > 0) hideable.add(name)
    }
    const ownNames = ownToolNamesOf(agent)
    const shadowed = new Set()
    for (const name of definitions.keys()) {
      if (!runtime.isHidden(name)) continue
      // The Agent's own layer is exempt from restrictions; a same-name own
      // tool shadows an inherited stowed tool and must stay declared.
      const own = ownNames !== undefined ? ownNames.has(name) : !hideable.has(name)
      if (own) shadowed.add(name)
    }
    const oldDisposer = stow.disposer
    stow.disposer = undefined
    if (typeof oldDisposer === 'function') disposeStowRestriction(runtime, record, oldDisposer, 'lift the previous stow restriction')
    stow.definitions = definitions
    stow.hideable = hideable
    stow.shadowed = shadowed
    stow.denied = new Set()
    stow.unreadable = new Set()
    stow.nextProbeAt = 0
  } catch (error) {
    runtime.report(`cannot refresh the PTC stow state for agent ${labelOf(record?.agent)} (${describe(error)})`)
  } finally {
    stow.applying = false
    runtime.refreshing = Math.max(0, (runtime.refreshing ?? 1) - 1)
  }
}

/**
 * Run `action` while one stowed tool is temporarily lifted from this plugin's
 * deny mask. Other restrictions still apply. Concurrent calls for the same
 * name share the lift (reference-counted); the mask is restored when the last
 * call settles. The tool is visible to the Agent's tool list for that window,
 * so callers must be inside an already-dispatched tool call (no new model step
 * can be captured meanwhile).
 */
export async function withTemporaryStow(runtime, record, name, action) {
  const stow = record?.stow
  if (stow === undefined || stow === null) return action()
  if (!(stow.transient instanceof Map)) stow.transient = new Map()
  // Capture the map used by this call: a plugin reload may replace the
  // record's transient map while this call is pending, and the old call must
  // not decrement the new runtime's count.
  const transient = stow.transient
  const previous = transient.get(name) ?? 0
  transient.set(name, previous + 1)
  const refreshIfCurrent = () => {
    if (record.owner !== runtime || record.stow !== stow || stow.transient !== transient) return
    refreshStow(runtime, record)
  }
  try {
    if (previous === 0) refreshIfCurrent()
    return await action()
  } finally {
    const current = transient.get(name) ?? 0
    if (current <= 1) transient.delete(name)
    else transient.set(name, current - 1)
    if (current <= 1) {
      try { refreshIfCurrent() } catch { /* refresh reports its own failure */ }
    }
  }
}

/** A stowed tool's definition from the latest snapshot, or undefined. */
export function stowDefinitionFor(record, name) {
  const stow = record?.stow
  if (stow === undefined || stow === null) return undefined
  if (stow.hideable?.has(name) !== true) return undefined
  return stow.definitions?.get(name)
}

/** True when the name is visible despite this plugin's deny (Agent own layer shadows it). */
export function isStowShadowed(record, name) {
  return record?.stow?.shadowed?.has(name) === true
}

/** Every definition captured in the latest snapshot (stowed and visible). */
export function stowAllDefinitions(record) {
  const definitions = record?.stow?.definitions
  return definitions !== undefined && definitions !== null && typeof definitions.values === 'function'
    ? [...definitions.values()]
    : []
}

/** Snapshot definitions currently matched by the stow rules (catalog source). */
export function stowHiddenDefinitions(runtime, record) {
  const stow = record?.stow
  if (stow === undefined || stow === null) return []
  const out = []
  for (const definition of stowAllDefinitions(record)) {
    const name = definition?.name
    if (typeof name !== 'string' || !stow.hideable?.has(name)) continue
    if (!runtime.isHidden(name)) continue
    if (stow.shadowed?.has(name)) continue
    out.push(definition)
  }
  return out
}

/** Release the state owned by a disposed Agent / unloaded runtime. */
export function forgetStowState(runtime, record) {
  liftStowRestriction(runtime, record)
  const stow = record?.stow
  if (stow === undefined || stow === null) return
  stow.definitions = new Map()
  stow.hideable = new Set()
}
