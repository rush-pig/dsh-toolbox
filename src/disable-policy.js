/**
 * Per-Agent application of the deny table (ported from dsh-tool-disable).
 *
 * THE MECHANISM
 * -------------
 * `ctx.tools.restrict({ deny })` must run in a SCOPED context — calling it on
 * a context-global `ctx` throws "requires a scoped context (agent.ctx)", by
 * design: a global restriction would mask every Agent at once. It also throws
 * for an empty filter, for an unknown tool name, and for the reserved PTC
 * transport name. So each restriction is registered inside
 * `agent.ctx.inject(['tools'], (tctx) => tctx.tools.restrict(...))`: the
 * injected fiber inherits the Agent's scope tag (the scope key is inherited
 * through the context prototype chain), and the restriction it registers is
 * torn down with that fiber — which is what lets this subsystem re-apply freely.
 *
 * WHAT IT CAN SEE
 * ---------------
 * A restriction filters only the layers a scope INHERITS — the global layer and
 * every ancestor scope. Tool declarations coming from an agent preset live in
 * an ancestor layer of the Agent, so they are restrictable; a tool registered
 * into the Agent's OWN layer is never filtered by this module. That asymmetry
 * is intentional: it is what lets a preset-declared tool be hidden without
 * breaking registration machinery that answers through the Agent's own layer.
 *
 * Because the restriction happens in the Agent scope, a disabled tool is
 * absent from the Agent's visible tool list. The stow half reads the same
 * restriction view; it also asks this subsystem's `isDisabledForAgent` so a
 * cached stow definition stays out of the Stow catalog and cannot be opened or
 * called through toolbox_open / toolbox_call.
 *
 * RE-ENTRANCY (important)
 * -----------------------
 * Registering or lifting a restriction mutates a `ScopedLayers` table whose
 * change callback emits `tools/change`. Re-applying on `tools/change` would
 * therefore loop forever without a guard. Two independent brakes:
 *   1. a depth counter — a `tools/change` observed while this module is
 *      applying is ignored (the mutation is our own echo);
 *   2. an idempotence check — when the desired list and the preset it was
 *      computed for are unchanged AND the restriction registered cleanly in one
 *      call, the apply pass is a no-op.
 * The second brake also covers a deferred `inject` callback landing outside the
 * guarded region. A PARTIAL apply (some names rejected as unknown) is
 * deliberately NOT idempotent: a later `tools/change` retries it, so a tool that
 * only becomes known after a preset reload gets restricted too.
 *
 * Every entry point is fail-open with respect to the Agent: nothing thrown here
 * may escape into `agent/created` (a serial event whose listener failure
 * rejects Agent creation) or into a request handler.
 */
import { sameNames } from './disable-state.js'

/**
 * How many times one identical PARTIAL apply may be retried. A deny list that
 * keeps rejecting a name (a tool no composition ever declares) must not turn
 * every `tools/change` into an endless lift-and-register cycle.
 */
const MAX_PARTIAL_RETRIES = 3

/** Read the composed preset id of a live Agent; failures read as "no preset". */
export function presetIdOf(agent, getPresets) {
  try {
    const service = getPresets()
    if (service === undefined || service === null) return undefined
    if (typeof service.composedPreset !== 'function') return undefined
    const id = service.composedPreset(agent.ctx)
    return typeof id === 'string' && id.length > 0 ? id : undefined
  } catch {
    return undefined
  }
}

/** Message of an unknown thrown value. */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Dispose a fiber without letting its failure escape. */
function disposeFiber(fiber) {
  if (fiber === null || fiber === undefined) return
  try {
    if (typeof fiber.dispose !== 'function') return
    const task = fiber.dispose()
    if (task !== null && task !== undefined && typeof task.catch === 'function') task.catch(() => {})
  } catch {
    /* already disposed */
  }
}

/**
 * Build the per-Agent restrictor.
 *
 * @param deps
 *   - `state`: the live DisabledState.
 *   - `getPresets()`: lazy `agentPresets` service reader.
 *   - `getAgents()`: lazy `agents` service reader.
 *   - `isEnabled()`: live master switch (`disableEnabled`).
 *   - `warn(message)`: diagnostics sink (must never throw).
 * @returns the apply / dispose surface used by the plugin entry point.
 */
export function createRestrictor({ state, getPresets, getAgents, isEnabled, warn }) {
  /** agent → the exact restriction currently owned for it. */
  const applied = new WeakMap()
  /**
   * Every live restriction, retained strongly so that unmounting this plugin
   * row can lift them all. Records deliberately hold NO Agent reference (the
   * WeakMap above is the only Agent-keyed structure), so this set cannot keep a
   * disposed Agent alive.
   */
  const live = new Set()
  /** Non-zero while an apply pass runs; see the re-entrancy note above. */
  let depth = 0

  /** Lift the restriction owned by this Agent, if any. */
  function forget(agent) {
    const record = applied.get(agent)
    if (record === undefined) return
    applied.delete(agent)
    live.delete(record)
    disposeFiber(record.fiber)
    record.fiber = undefined
  }

  /** Lift every restriction this plugin row owns (unmount path). */
  function forgetAll() {
    for (const record of [...live]) {
      live.delete(record)
      disposeFiber(record.fiber)
      record.fiber = undefined
    }
  }

  /**
   * Ask one Agent scope to hide `deny`.
   * @returns `true` when the whole list was accepted in a single call.
   */
  function restrictAll(tools, deny) {
    if (tools === null || tools === undefined || typeof tools.restrict !== 'function') {
      warn('the injected tools service exposes no restrict(); the deny list was not applied')
      return false
    }
    try {
      tools.restrict({ deny })
      return true
    } catch (error) {
      warn(`restricting ${deny.length} tool(s) in one call failed (${describe(error)}); retrying one by one`)
    }
    // Degrade one name at a time: a list that mixes known and unknown names
    // (a stale `"*"` entry, a tool a preset no longer declares) would otherwise
    // hide NOTHING — the wrong direction for a deny list.
    let complete = true
    for (const name of deny) {
      try {
        tools.restrict({ deny: [name] })
      } catch (error) {
        complete = false
        warn(`the tool "${name}" could not be denied for this Agent (${describe(error)})`)
      }
    }
    return complete
  }

  /**
   * Apply the deny table to one Agent.
   * @param agent — a live Agent (`agent.ctx` is its scoped context).
   */
  function applyTo(agent) {
    if (agent === null || agent === undefined || agent.ctx === undefined) return
    try {
      const enabled = isEnabled()
      const presetId = enabled ? presetIdOf(agent, getPresets) : undefined
      const deny = enabled ? state.denyFor(presetId) : []
      if (deny.length === 0) {
        forget(agent)
        return
      }
      const key = presetId ?? '*'
      const previous = applied.get(agent)
      /** Retries of one identical PARTIAL apply before giving up (see above). */
      let attempts = 0
      if (previous !== undefined && previous.key === key && sameNames(previous.deny, deny)) {
        if (previous.complete === true) return
        if (previous.attempts >= MAX_PARTIAL_RETRIES) return
        attempts = previous.attempts + 1
      }
      forget(agent)
      const record = { key, deny, attempts, complete: false, fiber: undefined }
      let fiber
      depth += 1
      try {
        fiber = agent.ctx.inject(['tools'], (tctx) => {
          record.complete = restrictAll(tctx.tools, deny)
        })
      } finally {
        depth -= 1
      }
      record.fiber = fiber
      applied.set(agent, record)
      live.add(record)
    } catch (error) {
      // Teardown races (the Agent context disposed between the check and the
      // inject) and any host-side surprise land here: never rethrow into the
      // caller.
      warn(`applying the deny list failed (${describe(error)})`)
    }
  }

  /** Read the live Agent list; a missing service is an empty list. */
  function agentsNow() {
    try {
      const service = getAgents()
      if (service === null || service === undefined || typeof service.list !== 'function') return []
      const list = service.list()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  /** Apply to every live Agent. */
  function applyToAll() {
    for (const agent of agentsNow()) {
      try {
        applyTo(agent)
      } catch {
        /* applyTo already contains its own failures */
      }
    }
  }

  /**
   * Re-apply after a config change made through this subsystem's API (no fiber
   * remount happens for volatile fields, so nothing else would refresh the
   * scopes).
   */
  function reapply() {
    applyToAll()
  }

  return {
    applyTo,
    applyToAll,
    reapply,
    forget,
    forgetAll,
    /** True while an apply pass is running (the `tools/change` self-echo). */
    isApplying: () => depth > 0,
  }
}
