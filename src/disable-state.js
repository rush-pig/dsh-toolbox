/**
 * The in-memory deny table: `preset id (or "*") → set of model-facing tool
 * names this toolbox half asked the Agent scope to hide`.
 *
 * Ported from dsh-tool-disable. This map is the source of truth for the
 * `GET/POST /toolbox-api/disable/state` API and for the per-Agent apply pass.
 * It is initialized from `config.disabled` when the row mounts and replaced
 * wholesale by a successful POST; it is never re-read from the config on every
 * request, because a persistence failure must degrade to "live agents only"
 * (the change the user just made stays visible) instead of silently snapping
 * back to the stored value.
 *
 * Every entry point sanitizes: a hand-written patch, a stale config file or a
 * buggy client must not be able to smuggle a non-string, an empty name, a
 * duplicate, or the reserved PTC transport name into `tools.restrict()`.
 */

/** Reserved PTC mode presentation transport; `tools.restrict()` rejects it. */
export const RESERVED_TOOL = 'run_code'

/** The fallback bucket inherited by every preset without an entry of its own. */
export const FALLBACK_KEY = '*'

/**
 * Normalize one deny list.
 *
 * Non-arrays yield an empty list; non-string entries, blank strings,
 * duplicates and the reserved transport name are dropped. Insertion order is
 * preserved and stable, so "did the desired list change?" comparisons and the
 * UI both see a deterministic answer.
 *
 * @param value — untrusted list.
 * @returns a fresh array of distinct tool names.
 */
export function sanitizeToolList(value) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const name = entry.trim()
    if (name.length === 0) continue
    if (name === RESERVED_TOOL) continue
    if (seen.has(name)) continue
    seen.add(name)
    out.push(name)
  }
  return out
}

/**
 * Normalize a whole `disabled` map, dropping keys whose list sanitizes empty.
 *
 * @param value — untrusted dictionary.
 * @returns `Map<string, string[]>`.
 */
export function sanitizeDisabledMap(value) {
  const out = new Map()
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out
  for (const key of Object.keys(value)) {
    if (typeof key !== 'string' || key.length === 0) continue
    const names = sanitizeToolList(value[key])
    if (names.length === 0) continue
    out.set(key, names)
  }
  return out
}

/** Names present in `a` but not in `b` (order follows `a`). */
export function missingNames(a, b) {
  const have = new Set(b)
  return a.filter((name) => !have.has(name))
}

/** Order-independent equality of two name lists. */
export function sameNames(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  return missingNames(a, b).length === 0 && missingNames(b, a).length === 0
}

/** The live deny table. One instance per mounted plugin row. */
export class DisabledState {
  #entries = new Map()

  /**
   * Replace every entry from a (possibly malformed) config dictionary.
   * @param value — `config.disabled`.
   */
  replaceAll(value) {
    this.#entries = sanitizeDisabledMap(value)
  }

  /**
   * Store the list for one key. An empty list removes the key entirely, which
   * is also the shape written back to the config layer.
   * @returns the sanitized list that was stored.
   */
  set(key, value) {
    const names = sanitizeToolList(value)
    if (names.length === 0) this.#entries.delete(key)
    else this.#entries.set(key, names)
    return names
  }

  /** The stored list for one key (a fresh copy; never the internal array). */
  namesFor(key) {
    const names = this.#entries.get(key)
    return names === undefined ? [] : [...names]
  }

  /** Does this exact key hide `name`? */
  hasName(key, name) {
    const names = this.#entries.get(key)
    return names === undefined ? false : names.includes(name)
  }

  /**
   * The deny list one Agent scope needs: the preset's own names followed by
   * the `"*"` names it also inherits, de-duplicated.
   * @param presetId — the Agent's composed preset id, or undefined.
   */
  denyFor(presetId) {
    const own = presetId === undefined || presetId === FALLBACK_KEY ? [] : this.namesFor(presetId)
    const inherited = this.namesFor(FALLBACK_KEY)
    const seen = new Set()
    const out = []
    for (const name of own.concat(inherited)) {
      if (seen.has(name)) continue
      seen.add(name)
      out.push(name)
    }
    return out
  }

  /** Every key currently carrying a non-empty list (diagnostics). */
  keys() {
    return [...this.#entries.keys()]
  }
}
