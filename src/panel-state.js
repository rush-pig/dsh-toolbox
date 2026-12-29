/**
 * Config-panel validation, live state and persistence helpers for dsh-toolbox.
 *
 * The Settings panel talks to the Host route in api.js. Reads here are
 * tolerant (a missing tools/agents/configEditor service must never break
 * plugin load); config writes are strict: illegal values are rejected with
 * HttpError(400), never silently dropped the way normalizeConfig() does for
 * a hand-edited profile. Saving goes through the Host's configEditor so the
 * Loader validates the row, writes the profile patch and reapplies this row.
 */
import { sanitizeToolList } from './disable-state.js'
import { HttpError } from './http.js'
import { isPtcRecord, ptcAllDefinitions } from './ptc.js'
import { autoSummary, isHiddenByConfig, isReservedName, MODES, normalizeConfig } from './rules.js'
import { getAgentRoots } from './runtime.js'
import { scopeVisibleDefinitions } from './tool-scope.js'

/** Route prefix claimed on the Host webServer. */
export const API_PREFIX = '/toolbox-api'

/** Hard cap for a POST body, in bytes. */
export const MAX_BODY_BYTES = 128 * 1024

const MAX_RULES = 100
const MAX_KEEP = 100
const MAX_MATCH_LENGTH = 200
const MAX_SUMMARY_LENGTH = 500
const MAX_KEEP_LENGTH = 200

/** True for a non-null, non-array object (a dictionary or record). */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Message of an unknown thrown value as one readable line. */
function describe(error) {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
}

/** Read a Host service without letting a teardown race escape. */
function serviceOf(ctx, name) {
  try {
    if (typeof ctx?.get === 'function') {
      const found = ctx.get(name)
      if (found !== undefined && found !== null) return found
    }
  } catch { /* fall back to the property below */ }
  try { return ctx?.[name] } catch { return undefined }
}

/**
 * Strictly validate and clean the optional `disabled` map of the unified
 * POST /config body (the same shape as the row's `disabled` config field:
 * `preset id | "*"` → tool names).
 *
 * Keys are trimmed; an empty/whitespace-only key, a non-array bucket value or
 * a non-string entry is a 400 (strict validation). Values are then sanitized
 * with the disable half's sanitizer: strings are trimmed, blank entries,
 * duplicates and the reserved `run_code` transport are dropped, and a bucket
 * that sanitizes empty is omitted entirely (it must not be persisted).
 *
 * @param {unknown} value — `body.disabled`.
 * @returns {Record<string, string[]>} a fresh, sanitized map (never inherited).
 * @throws {HttpError} 400 with a readable reason for any invalid value.
 */
export function parseDisabledMap(value) {
  if (!isPlainObject(value)) {
    throw new HttpError(400, 'body.disabled must be a JSON object mapping preset ids to tool-name arrays')
  }
  const buckets = new Map()
  for (const rawKey of Object.keys(value)) {
    const key = rawKey.trim()
    if (key.length === 0) {
      throw new HttpError(400, 'body.disabled keys must be non-empty strings')
    }
    const where = `body.disabled[${JSON.stringify(rawKey)}]`
    const rawList = value[rawKey]
    if (!Array.isArray(rawList)) {
      throw new HttpError(400, `${where} must be an array of tool names`)
    }
    for (const name of rawList) {
      if (typeof name !== 'string') {
        throw new HttpError(400, `${where} must contain strings only`)
      }
    }
    const names = sanitizeToolList(rawList)
    if (names.length === 0) continue // empty after sanitizing → bucket not persisted
    const existing = buckets.get(key)
    // Two raw keys that trim to the same preset id are merged (de-duplicated).
    buckets.set(key, existing === undefined ? names : sanitizeToolList([...existing, ...names]))
  }
  return Object.fromEntries(buckets)
}

/**
 * Strictly validate and clean one complete panel config POST body.
 * Optional rule.summary / rule.mode: null, '' (after trim) or absent → omitted.
 * Optional `disabled`: a plain object of string[] buckets (see parseDisabledMap);
 * when the body carries it, the sanitized map is included in the returned
 * config; when it does not, the returned shape is exactly the old one.
 * @param {unknown} body
 * @returns {{ enabled: boolean, mode: 'auto' | 'lazy' | 'proxy', rules: Array<{ match: string, summary?: string, mode?: 'auto' | 'lazy' | 'proxy' }>, keep: string[], disabled?: Record<string, string[]> }}
 * @throws {HttpError} 400 with a readable reason for any invalid value.
 */
export function parsePanelConfig(body) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, 'request body must be a JSON object')
  }

  if (typeof body.enabled !== 'boolean') {
    throw new HttpError(400, 'body.enabled must be a boolean')
  }

  if (typeof body.mode !== 'string') {
    throw new HttpError(400, 'body.mode must be one of: auto, lazy, proxy')
  }
  const mode = body.mode.trim()
  if (!MODES.includes(mode)) {
    throw new HttpError(400, 'body.mode must be one of: auto, lazy, proxy')
  }

  if (!Array.isArray(body.rules)) {
    throw new HttpError(400, 'body.rules must be an array')
  }
  if (body.rules.length > MAX_RULES) {
    throw new HttpError(400, `body.rules must contain at most ${MAX_RULES} items`)
  }
  const rules = []
  for (let index = 0; index < body.rules.length; index += 1) {
    const raw = body.rules[index]
    const where = `body.rules[${index}]`
    if (!isPlainObject(raw)) {
      throw new HttpError(400, `${where} must be a JSON object`)
    }

    if (typeof raw.match !== 'string') {
      throw new HttpError(400, `${where}.match must be a string of 1-${MAX_MATCH_LENGTH} characters`)
    }
    const match = raw.match.trim()
    if (match.length === 0 || match.length > MAX_MATCH_LENGTH) {
      throw new HttpError(400, `${where}.match must be a string of 1-${MAX_MATCH_LENGTH} characters`)
    }
    const rule = { match }

    const rawSummary = raw.summary
    if (rawSummary !== undefined && rawSummary !== null) {
      if (typeof rawSummary !== 'string') {
        throw new HttpError(400, `${where}.summary must be a string of at most ${MAX_SUMMARY_LENGTH} characters`)
      }
      const summary = rawSummary.trim()
      if (summary.length > MAX_SUMMARY_LENGTH) {
        throw new HttpError(400, `${where}.summary must be at most ${MAX_SUMMARY_LENGTH} characters`)
      }
      if (summary.length > 0) rule.summary = summary
    }

    const rawMode = raw.mode
    if (rawMode !== undefined && rawMode !== null) {
      if (typeof rawMode !== 'string') {
        throw new HttpError(400, `${where}.mode must be one of: auto, lazy, proxy (or null to omit)`)
      }
      const ruleMode = rawMode.trim()
      if (ruleMode.length > 0) {
        if (!MODES.includes(ruleMode)) {
          throw new HttpError(400, `${where}.mode must be one of: auto, lazy, proxy (or null to omit)`)
        }
        rule.mode = ruleMode
      }
    }

    rules.push(rule)
  }

  if (!Array.isArray(body.keep)) {
    throw new HttpError(400, 'body.keep must be an array')
  }
  if (body.keep.length > MAX_KEEP) {
    throw new HttpError(400, `body.keep must contain at most ${MAX_KEEP} items`)
  }
  const keep = []
  for (let index = 0; index < body.keep.length; index += 1) {
    const raw = body.keep[index]
    if (typeof raw !== 'string') {
      throw new HttpError(400, `body.keep[${index}] must be a string of at most ${MAX_KEEP_LENGTH} characters`)
    }
    const pattern = raw.trim()
    if (pattern.length > MAX_KEEP_LENGTH) {
      throw new HttpError(400, `body.keep[${index}] must be at most ${MAX_KEEP_LENGTH} characters`)
    }
    if (pattern.length > 0) keep.push(pattern)
  }

  const parsed = { enabled: body.enabled, mode, rules, keep }
  // Optional unified-save field: only present when the body carries it, so the
  // legacy POST /config (without `disabled`) keeps its old response shape.
  if (Object.hasOwn(body, 'disabled') && body.disabled !== undefined) parsed.disabled = parseDisabledMap(body.disabled)
  return parsed
}

/** Materialize an array/iterable of tool definitions without throwing. */
function readList(value) {
  if (value === null || value === undefined) return []
  try {
    if (Array.isArray(value)) return value
    if (typeof value[Symbol.iterator] === 'function') return Array.from(value)
  } catch { /* not iterable */ }
  return []
}

/** Snapshot ctx.agents.list(); a throwing or missing list means "no live agents". */
function listLiveAgents(agents) {
  try {
    if (agents === null || agents === undefined || typeof agents.list !== 'function') return []
    const listed = agents.list()
    if (Array.isArray(listed)) return listed
    if (listed !== null && listed !== undefined && typeof listed[Symbol.iterator] === 'function') return [...listed]
  } catch { /* fall back to the unscoped tools service below */ }
  return []
}

/**
 * Definitions this agent contributes: prefer the unfiltered toolbox root from
 * the shared record (so stowed tools stay visible while enabled), skipping
 * tools hidden by the native allowlist; otherwise the scoped tools service.
 */
function definitionsForAgent(tools, roots, agent) {
  let record
  try { record = roots.get(agent) } catch { record = undefined }
  if (isPtcRecord(record)) {
    try { if (typeof record.ptc?.refresh === 'function') record.ptc.refresh() } catch { /* use last snapshot */ }
    return ptcAllDefinitions(record)
  }
  if (record !== undefined && record !== null && typeof record.root?.getAllUnfiltered === 'function') {
    try {
      const all = readList(record.root.getAllUnfiltered(agent))
      const presetHidden = record.presetHidden
      return all.filter((definition) => {
        try {
          const name = definition?.name
          if (typeof name !== 'string' || name.length === 0) return false
          if (presetHidden !== null && presetHidden !== undefined
            && typeof presetHidden.has === 'function' && presetHidden.has(name) === true) return false
          return true
        } catch { return false }
      })
    } catch { /* root read failed: try the scoped tools service next */ }
  }
  try {
    if (tools === null || tools === undefined || typeof tools.getAll !== 'function') return []
    return readList(scopeVisibleDefinitions(tools, agent))
  } catch { return [] }
}

/** Unicode code-point order, matching the catalog's deterministic name sort. */
function compareNames(left, right) {
  const a = Array.from(left)
  const b = Array.from(right)
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const diff = a[index].codePointAt(0) - b[index].codePointAt(0)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

/**
 * Build the GET /state document: normalized effective config plus the union
 * of currently available tools across live agents (and the unscoped fallback).
 * Reading is fully tolerant: missing/throwing services yield an empty catalog
 * with a warning instead of an exception.
 */
export function buildPanelState(ctx, config) {
  const normalized = normalizeConfig(config)
  const tools = serviceOf(ctx, 'tools')
  const agents = serviceOf(ctx, 'agents')
  const roots = getAgentRoots()
  const byName = new Map()
  const warnings = []

  const add = (definition) => {
    try {
      const name = definition?.name
      if (typeof name !== 'string' || name.length === 0) return
      if (isReservedName(name)) return
      if (byName.has(name)) return
      const raw = definition?.description
      const description = typeof raw === 'string' ? raw.trim() : ''
      byName.set(name, { name, description, summary: autoSummary(description) })
    } catch { /* a hostile definition is skipped */ }
  }

  for (const agent of listLiveAgents(agents)) {
    for (const definition of definitionsForAgent(tools, roots, agent)) add(definition)
  }

  // No live agent contributed anything: fall back to the unscoped view.
  if (byName.size === 0) {
    let fallback = []
    try {
      if (tools !== null && tools !== undefined && typeof tools.getAll === 'function') {
        fallback = readList(scopeVisibleDefinitions(tools, undefined))
      }
    } catch { fallback = [] }
    for (const definition of fallback) add(definition)
  }

  const catalog = [...byName.values()].sort((left, right) => compareNames(left.name, right.name))
  let matchedCount = 0
  for (const entry of catalog) {
    if (isHiddenByConfig(normalized, entry.name) === true) matchedCount += 1
  }

  if (normalized.rules.length > 0 && matchedCount === 0) {
    warnings.push('No currently available tool matches the configured rules; check names or wildcards.')
  }
  if (catalog.length === 0) {
    warnings.push('No available tools were found; open a session and refresh.')
  }

  return { ok: true, config: normalized, catalog, matchedCount, warnings }
}

/**
 * Persist one complete config through the Host's configEditor. Unknown fields
 * already in the row are kept; enabled/mode/rules/keep are replaced whole and
 * an optional cleaned `disabled` map (unified save) is written in the same
 * edit. `disableEnabled` and any other current field ride along via the spread.
 * Any failure throws HttpError so the router answers 409/500 with ok:false.
 */
export async function savePanelConfig(ctx, nextConfig) {
  const configEditor = serviceOf(ctx, 'configEditor')
  if (configEditor === null || configEditor === undefined || typeof configEditor.edit !== 'function') {
    throw new HttpError(500, 'the configEditor service is unavailable; the configuration was not saved')
  }
  let entry
  try { entry = ctx?.fiber?.entry } catch { entry = undefined }
  if (entry === undefined || entry === null) {
    throw new HttpError(409, 'this plugin row carries no Loader entry to edit; the configuration was not saved')
  }
  try {
    await configEditor.edit(entry, (current) => {
      const base = isPlainObject(current) ? { ...current } : {}
      return { ...base, ...nextConfig }
    })
  } catch (error) {
    throw new HttpError(409, `the config editor refused the configuration: ${describe(error)}`)
  }
}
