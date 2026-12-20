/**
 * Live settings of the "hide tools by preset" half of the toolbox row.
 *
 * WHY this is not just `config.disableEnabled` / `config.disabled`
 * ----------------------------------------------------------------
 * Both schema fields are `.volatile()`. schemastery parses a volatile field
 * into a stable reference object that the host mutates in place when the
 * config editor writes a new value; the value itself is read with `.get()`
 * (same seam as the old dsh-tool-disable). Reading the field without
 * unwrapping therefore yields the REFERENCE, not the boolean or the
 * dictionary — a silent "everything is enabled, nothing is disabled".
 *
 * The raw Loader entry (`ctx.fiber.entry.options.config`) stays a plain value
 * and is used as the fallback, so a composition that validates the config
 * differently (or a unit harness that passes a plain object) still works.
 *
 * NAMING: the old dsh-tool-disable called its master switch `enabled`. In the
 * toolbox row that name already means "stow is enabled", so the disable half
 * uses `disableEnabled`. `readSettings().enabled` below is that
 * `disableEnabled` field; the stow fields keep their ordinary (non-volatile)
 * semantics in `src/rules.js`.
 */

/** Read one config field, unwrapping a volatile reference when present. */
export function fieldOf(source, key) {
  if (source === null || source === undefined) return undefined
  let value
  try {
    value = source[key]
  } catch {
    return undefined
  }
  if (value === null || value === undefined) return undefined
  if (typeof value === 'object' && typeof value.get === 'function') {
    try {
      const unwrapped = value.get()
      return unwrapped === undefined ? undefined : unwrapped
    } catch {
      return undefined
    }
  }
  return value
}

/** The raw Loader entry config for this row, or undefined outside the Loader. */
export function rawEntryConfig(ctx) {
  try {
    const config = ctx?.fiber?.entry?.options?.config
    return config !== null && typeof config === 'object' && !Array.isArray(config) ? config : undefined
  } catch {
    return undefined
  }
}

/** True for a plain dictionary, which is what `disabled` must be. */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read the disable settings that are live right now.
 *
 * @param config — the (validated, volatile-ref carrying) config `apply()`
 *   received. Note: NOT the normalized stow config — that has already dropped
 *   `disableEnabled`/`disabled`.
 * @param ctx — the plugin context, used only for the raw-entry fallback.
 * @returns `{ enabled, disabled }` where `enabled` is `disableEnabled`
 *   (default true, only an explicit `false` turns it off) and `disabled` is
 *   always a plain object.
 */
export function readSettings(config, ctx) {
  let enabled = fieldOf(config, 'disableEnabled')
  let disabled = fieldOf(config, 'disabled')
  if (enabled === undefined || disabled === undefined) {
    const raw = rawEntryConfig(ctx)
    if (enabled === undefined) enabled = fieldOf(raw, 'disableEnabled')
    if (disabled === undefined) disabled = fieldOf(raw, 'disabled')
  }
  return {
    // Fail open: only an explicit `false` turns the disable half off.
    enabled: enabled !== false,
    disabled: isPlainObject(disabled) ? disabled : {},
  }
}
