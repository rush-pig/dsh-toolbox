/**
 * Persisting the deny table through the host's `configEditor` (ported from
 * dsh-tool-disable, adapted to the toolbox row).
 *
 * The plugin row lives in the profile's Loader tree, so the supported write
 * path is `configEditor.edit(entry, (current, inherited) => next)`: it
 * validates the next config against the toolbox schema, writes the profile
 * patch layer under a file lock, and reconciles the Loader. Hand-editing a
 * profile file is explicitly not an option (it bypasses validation and the
 * editor's reconciliation).
 *
 * READ-MODIFY-WRITE, NOT REPLACE
 * ------------------------------
 * The toolbox row owns one `disabled` dictionary plus the stow fields
 * (`enabled`, `mode`, `rules`, `keep`) and possibly unknown top-level fields.
 * An edit therefore spreads the current config and changes ONLY `disabled`
 * (and fills in `disableEnabled` when the current config does not carry it
 * yet) — it must never touch the stow fields. Inside `disabled`, other presets'
 * entries are kept; an empty list DELETES the key rather than storing `[]`, so
 * the persisted config stays minimal and a preset that is re-enabled leaves no
 * residue.
 *
 * The caller treats a failure here as a WARNING, never as a request failure:
 * the in-memory table already changed and the live Agents already re-applied,
 * so "applies to this host only, not saved" is a usable outcome.
 */
import { isPlainObject } from './disable-settings.js'

/** Read a host service without letting a teardown race escape. */
function serviceOf(ctx, name) {
  try {
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/**
 * Build the config writer for one mounted plugin row.
 *
 * @param ctx — the plugin context (its fiber carries the Loader entry).
 * @returns `async (key, names, enabled) => void`; throws when the write cannot
 *   be attempted at all, or when the editor rejects it. `enabled` is the live
 *   `disableEnabled` value, written only when the row lacks the field.
 */
export function createConfigWriter(ctx) {
  return async function writeDisabled(key, names, enabled) {
    const configEditor = serviceOf(ctx, 'configEditor')
    if (configEditor === null || configEditor === undefined || typeof configEditor.edit !== 'function') {
      throw new Error('the configEditor service is unavailable in this composition')
    }
    let entry
    try {
      entry = ctx?.fiber?.entry
    } catch {
      entry = undefined
    }
    if (entry === undefined || entry === null) {
      throw new Error('this plugin row carries no Loader entry to edit')
    }
    await configEditor.edit(entry, (current) => {
      const base = isPlainObject(current) ? { ...current } : {}
      const map = isPlainObject(base.disabled) ? { ...base.disabled } : {}
      if (!Array.isArray(names) || names.length === 0) delete map[key]
      else map[key] = [...names]
      // Only fill in the master switch when absent; never overwrite an explicit
      // value and never touch the stow fields (`enabled`/`mode`/`rules`/`keep`).
      if (base.disableEnabled === undefined && typeof enabled === 'boolean') base.disableEnabled = enabled
      base.disabled = map
      return base
    })
  }
}
