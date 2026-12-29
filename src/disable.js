/**
 * The "hide tools by agent preset" half of dsh-toolbox (ported from
 * dsh-tool-disable and assembled into this row).
 *
 * This subsystem is independent of the stow half: it owns its own deny table
 * (`disableEnabled` / `disabled`), its own restrictor and its own two API
 * operations under the shared `/toolbox-api` prefix
 * (`GET/POST /toolbox-api/disable/state`, wired in src/api.js). It works even
 * when the stow half is disabled or its rules are empty.
 *
 * HOW IT HIDES A TOOL
 * -------------------
 * `tools.restrict({ deny })` must run in each Agent's own scope; see
 * src/disable-policy.js. The deny table is `preset id (or "*") → tool names`;
 * an Agent's list is its preset's names ∪ the `"*"` names. Because restricted
 * tools disappear from the Agent-scope `tools.getAll()` view that the toolbox
 * root includes, a disabled tool is neither offered to the model nor catalogued
 * as stowed, nor openable through toolbox_open / toolbox_call.
 *
 * ROBUSTNESS CONTRACT
 * -------------------
 *  - every registration is an effect, so unloading the row lifts the listeners
 *    AND every restriction this subsystem added;
 *  - listener bodies never throw (`agent/created` is serial: a throwing listener
 *    rejects Agent creation) and fail open;
 *  - a re-apply pass is idempotent and cannot loop on its own `tools/change`
 *    echo (see the note in src/disable-policy.js);
 *  - a failed persistence write is a warning on a 200, never a 500: the live
 *    Agents already changed and the UI must not report a failed edit that did
 *    take effect for this host;
 *  - `disableEnabled: false` (or its absence at mount, default true) is read
 *    through src/disable-settings.js; only an explicit `false` turns the
 *    restrictor off. When it is off at mount, nothing is applied and no
 *    listeners are registered, while the API still reads/writes the table.
 */
import { readGlobalTools, readPresetCatalog } from './disable-catalog.js'
import { createConfigWriter } from './disable-persist.js'
import { createRestrictor, presetIdOf } from './disable-policy.js'
import { readSettings } from './disable-settings.js'
import { DisabledState, FALLBACK_KEY, missingNames } from './disable-state.js'
import { API_PREFIX } from './panel-state.js'

/** Message of an unknown thrown value. */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The model-visible definition size a catalog entry reports. Missing, non-numeric
 * or negative values (an older catalog, a hand-rolled stub) become 0 so the
 * client can hide the size instead of rendering a fake "0 字符" figure.
 */
function charsOf(tool) {
  const chars = tool !== null && typeof tool === 'object' ? tool.chars : undefined
  return typeof chars === 'number' && Number.isFinite(chars) && chars > 0 ? chars : 0
}

/**
 * Assemble the disable subsystem for one mounted toolbox row.
 *
 * @param deps
 *   - `ctx`: the plugin context.
 *   - `config`: the validated config `apply()` received (volatile refs kept!).
 *   - `warn(message)`: diagnostics sink that never throws.
 * @returns the HTTP-facing `buildState` / `updateState` pair plus the live
 *   `state` / `restrictor` handles (diagnostics).
 */
export function createToolDisableSubsystem({ ctx, config, warn }) {
  const logger = ctx.logger ?? {}

  /** Read a host service without letting a teardown race escape. */
  const read = (serviceName) => {
    try {
      return ctx.get(serviceName)
    } catch {
      return undefined
    }
  }

  const settings = () => readSettings(config, ctx)

  /**
   * Set by this instance's unload effect. A configEditor save that changes an
   * ordinary stow field restarts the row while the POST /config handler is
   * still awaiting the edit: the new instance has already applied the
   * persisted table by the time the old handler resumes, so the retired
   * instance must not touch live Agent scopes again (its `applied` bookkeeping
   * would no longer be owned by anyone and its restriction fibers would leak).
   */
  let retired = false

  // ---- deny table ---------------------------------------------------------
  const state = new DisabledState()
  state.replaceAll(settings().disabled)

  const restrictor = createRestrictor({
    state,
    getPresets: () => read('agentPresets'),
    getAgents: () => read('agents'),
    isEnabled: () => settings().enabled,
    warn,
  })

  // ---- triggers ----------------------------------------------------------
  // Only when the subsystem is on at mount: false applies nothing and
  // registers no listeners. The POST path still updates the table (and calls
  // reapply(), which is a no-op while isEnabled() is false).
  if (settings().enabled) {
    // Warm up: Agents that already existed before this row mounted (plugin
    // enabled, row reloaded, host restarted with sessions persisted) must be
    // restricted too — `agent/created` only covers Agents created from now on.
    restrictor.applyToAll()

    ctx.effect(() => ctx.on('agent/created', (payload) => {
      try {
        const agent = payload !== null && typeof payload === 'object' ? payload.agent : undefined
        restrictor.applyTo(agent)
      } catch (error) {
        // Serial event: a throw here would reject Agent creation.
        warn(`agent/created could not be handled (${describe(error)})`)
      }
    }), 'toolbox: apply the disabled tools to a created agent')

    ctx.effect(() => ctx.on('agent/disposed', (payload) => {
      try {
        const agent = payload !== null && typeof payload === 'object' ? payload.agent : undefined
        restrictor.forget(agent)
      } catch {
        /* the Agent's own teardown removes the fiber anyway */
      }
    }), 'toolbox: lift the disabled-tool restriction of a disposed agent')

    ctx.effect(() => ctx.on('tools/change', () => {
      try {
        // Our own restrict()/dispose echo: re-applying would loop.
        if (restrictor.isApplying()) return
        restrictor.applyToAll()
      } catch (error) {
        warn(`tools/change could not be handled (${describe(error)})`)
      }
    }), 'toolbox: re-apply disabled tools when the tool surface changes')

    // Unmount: every restriction is owned by a fiber created on an Agent
    // context, so it is NOT a child of this row and would otherwise outlive it.
    ctx.effect(() => () => {
      retired = true
      try {
        restrictor.forgetAll()
      } catch {
        /* best effort */
      }
    }, 'toolbox: lift every disabled-tool restriction on unload')

    if (typeof logger.info === 'function') {
      try {
        logger.info(`toolbox: ${state.keys().length} bucket(s) of disabled tools loaded; API at ${API_PREFIX}/disable/state`)
      } catch {
        /* logging must never break mount */
      }
    }
  }

  // ---- state document / edits ---------------------------------------------
  /** One state document; see the contract in src/api.js. */
  const buildState = async () => {
    const warnings = []
    const catalog = await readPresetCatalog({
      getPresets: () => read('agentPresets'),
      getTools: () => read('tools'),
    })
    warnings.push(...catalog.warnings)
    const global = readGlobalTools(() => read('tools'))
    warnings.push(...global.warnings)
    const presetIds = new Set(catalog.presets.map((preset) => preset.id))
    if (state.keys().includes('cordis') && !presetIds.has('cordis')) {
      warnings.push('the "cordis" disabled bucket no longer matches a declared preset in DSH 0.4.1+: legacy creator-mode sessions now compose preset "standard"; copy those tool names into the "standard" bucket to keep them disabled')
    }
    return {
      ok: true,
      // Read-only live state of the master switch: lets the UI say "disabled
      // list is kept, restrictions are off" without guessing.
      enabled: settings().enabled,
      // The raw OWN deny buckets held in memory (`preset id | "*"` → names),
      // non-empty and already sanitized, WITHOUT expanding the "*" inheritance.
      // The unified one-list settings UI edits these directly, so stale names
      // that are no longer in the live catalog are not lost by reverse-
      // engineering the table from the per-tool `disabled` flags.
      buckets: Object.fromEntries(state.keys().map((key) => [key, state.namesFor(key)])),
      presets: catalog.presets.map((preset) => ({
        id: preset.id,
        name: preset.name,
        description: preset.description,
        tools: preset.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          chars: charsOf(tool),
          disabled: state.hasName(preset.id, tool.name),
        })),
      })),
      fallback: {
        tools: global.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          chars: charsOf(tool),
          disabled: state.hasName(FALLBACK_KEY, tool.name),
        })),
        disabled: state.namesFor(FALLBACK_KEY),
      },
      warnings,
    }
  }

  const writeDisabled = createConfigWriter(ctx)

  /** Apply one edit: memory first, live Agents second, persistence last. */
  const updateState = async (presetId, disabled) => {
    const warnings = []
    const rawKey = typeof presetId === 'string' ? presetId.trim() : ''
    const key = rawKey.length === 0 ? FALLBACK_KEY : rawKey
    const accepted = state.set(key, disabled)
    // Report what the sanitizer refused instead of silently accepting it: a
    // name this subsystem cannot hide (the reserved PTC transport, a blank
    // entry) would otherwise leave the UI claiming a tool is off while it is
    // not.
    const requested = []
    const seen = new Set()
    for (const entry of Array.isArray(disabled) ? disabled : []) {
      const name = typeof entry === 'string' ? entry.trim() : ''
      if (name.length === 0 || seen.has(name)) continue
      seen.add(name)
      requested.push(name)
    }
    const ignored = missingNames(requested, accepted)
    if (ignored.length > 0) {
      warnings.push(`ignored tool name(s) this plugin cannot hide: ${ignored.join(', ')}`)
    }
    // The live table changed: push it into every live Agent scope right away.
    restrictor.reapply()
    try {
      await writeDisabled(key, accepted, settings().enabled)
    } catch (error) {
      warnings.push(
        'the change applies to the live agents of this host only: persisting it through the config '
        + `editor failed (${describe(error)}), so it will not survive a reload`,
      )
    }
    return { warnings }
  }

  /**
   * Replace the whole in-memory deny table with one that was just persisted
   * through POST /config (the unified stow + disable save) and push it into
   * the live Agent scopes. `disabledMap` is expected to be the sanitized
   * output of `parsePanelConfig`; `replaceAll` sanitizes again defensively.
   *
   * The unified save writes ordinary stow fields in the same configEditor
   * edit, so a real host normally restarts this row and the new apply re-reads
   * the persisted table. A volatile-only change may instead be committed in
   * place without a restart, which is why this is applied live (and
   * idempotently) right after a successful save.
   */
  const applyDisabled = (disabledMap) => {
    // A row restart triggered by the same save already retired this instance
    // and the new instance applied the persisted table; do not re-apply.
    if (retired) return false
    state.replaceAll(disabledMap)
    restrictor.reapply()
    return true
  }

  /**
   * Whether the disable table hides `name` for this Agent. The stow half uses
   * this to keep disabled tools out of its catalog and proxy path (the disable
   * restriction itself is enforced in the Agent scope).
   */
  const isDisabledForAgent = (agent, name) => {
    try {
      if (typeof name !== 'string' || name.length === 0) return false
      if (!settings().enabled) return false
      return state.denyFor(presetIdOf(agent, () => read('agentPresets'))).includes(name)
    } catch {
      return false
    }
  }

  return { state, restrictor, settings, buildState, updateState, applyDisabled, isDisabledForAgent }
}
