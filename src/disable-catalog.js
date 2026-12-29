/**
 * The tool catalog the disable-tools settings UI renders (ported from
 * dsh-tool-disable).
 *
 * Two views, both read live on every request (never cached):
 *
 *  1. PER PRESET — `agentPresets.acquireScope(id)` leases the preset's exact
 *     revision, and the scope's registrations list the tools that scope sees.
 *     Under a PTC root `tools.getAll` only returns `run_code`, so the shared
 *     tool-scope helper resolves the real registrations through
 *     `tools.visible` / `getRegistration` instead (DSH 0.4.1+).
 *     This is the same lease mechanism the session controller uses to list a
 *     preset's skills, and it is the only supported way to read a preset's tool
 *     surface WITHOUT creating an Agent. The lease must be released
 *     (`[Symbol.asyncDispose]`) or the preset revision is never collected, so
 *     every read is wrapped in try/finally.
 *
 *  2. GLOBAL — `tools.getAll()` with no scope is the composition-wide view,
 *     i.e. what a preset-free Agent would see. It backs the `"*"` fallback
 *     card.
 *
 * Both calls return `ToolDefinition` objects (name / description / parameters /
 * execute / …); only `name`, `description` and the size of `parameters` are used
 * here, so the catalog never holds a callable.
 *
 * What crosses this boundary is `name`, `description` and `chars` — the length,
 * in characters, of the tool's model-visible definition (name + description +
 * parameters serialized compactly). The parameters schema itself still does not
 * cross: the settings UI only needs its size, not its content. The reserved PTC
 * transport is filtered out because `tools.restrict()` refuses to name it.
 *
 * A failure is scoped to the thing that failed: one broken preset yields
 * `tools: []` plus a warning, never an empty response for every other preset.
 */
import { RESERVED_TOOL } from './disable-state.js'
import { scopeVisibleDefinitions } from './tool-scope.js'

/** Message of an unknown thrown value. */
function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Character length of one tool's model-visible definition, as the settings UI
 * reports it: the compact JSON of `{ name, description, parameters }`. A
 * `parameters` that is absent is simply the absent key — `JSON.stringify`
 * omits it, which is exactly the wire form the model sees — so a schema without
 * parameters sizes as `{"name":…,"description":…}` and not with a `null` filler.
 *
 * Sizing is advisory: any failure (a circular or otherwise unserializable
 * parameter schema) must degrade to 0 and never break the catalog.
 *
 * @returns a non-negative character count.
 */
function definitionChars(name, description, parameters) {
  try {
    const length = JSON.stringify({ name, description, parameters }).length
    return Number.isFinite(length) && length > 0 ? length : 0
  } catch {
    return 0
  }
}

/**
 * Project model-facing schemas onto `{ name, description, chars }`, dropping
 * the reserved transport, unnamed entries and duplicates, sorted by name so the
 * UI order is stable across requests.
 *
 * @param schemas — the `tools.getAll(...)` result (a list of `ToolDefinition`).
 * @returns an array of `{ name, description, chars }`.
 */
export function projectToolSchemas(schemas) {
  const out = []
  const seen = new Set()
  for (const schema of Array.isArray(schemas) ? schemas : []) {
    const name = schema !== null && typeof schema === 'object' && typeof schema.name === 'string'
      ? schema.name
      : undefined
    if (name === undefined || name.length === 0 || name === RESERVED_TOOL || seen.has(name)) continue
    seen.add(name)
    const description = typeof schema.description === 'string' ? schema.description : ''
    out.push({
      name,
      description,
      chars: definitionChars(name, description, schema.parameters),
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

/** Read one preset's visible tool surface through a scope lease. */
async function readPresetTools(service, id, getTools) {
  const lease = await service.acquireScope(id)
  try {
    const tools = getTools()
    if (tools === null || tools === undefined) return []
    return projectToolSchemas(scopeVisibleDefinitions(tools, lease.key))
  } finally {
    // Non-negotiable: an unreleased lease pins the preset revision forever.
    try {
      const release = lease === null || lease === undefined ? undefined : lease[Symbol.asyncDispose]
      if (typeof release === 'function') await release.call(lease)
    } catch {
      /* collection failure is not the caller's problem */
    }
  }
}

/**
 * Read every declared preset with the tools it can see.
 *
 * @param deps
 *   - `getPresets()`: lazy `agentPresets` service reader.
 *   - `getTools()`: lazy `tools` service reader.
 * @returns `{ presets, warnings }`; `presets[i]` is
 *   `{ id, name, description, tools: [{ name, description, chars }] }`.
 */
export async function readPresetCatalog({ getPresets, getTools }) {
  const warnings = []
  let service
  try {
    service = getPresets()
  } catch {
    service = undefined
  }
  if (service === null || service === undefined) {
    warnings.push('the agentPresets service is unavailable; no preset is listed')
    return { presets: [], warnings }
  }
  if (typeof service.list !== 'function') {
    warnings.push('the agentPresets service exposes no list(); no preset is listed')
    return { presets: [], warnings }
  }
  let rows
  try {
    rows = await service.list()
  } catch (error) {
    warnings.push(`listing agent presets failed: ${describe(error)}`)
    return { presets: [], warnings }
  }
  if (!Array.isArray(rows)) {
    warnings.push('listing agent presets returned no rows')
    return { presets: [], warnings }
  }
  const presets = []
  for (const row of rows) {
    const id = row !== null && typeof row === 'object' && typeof row.id === 'string' ? row.id : undefined
    if (id === undefined || id.length === 0) continue
    let tools = []
    try {
      tools = await readPresetTools(service, id, getTools)
    } catch (error) {
      // A broken preset (activation failure) or a preset whose scope is not
      // available right now: report it, keep every other card intact.
      warnings.push(`reading the tools of preset "${id}" failed: ${describe(error)}`)
      tools = []
    }
    presets.push({
      id,
      name: typeof row.name === 'string' && row.name.length > 0 ? row.name : id,
      description: typeof row.description === 'string' ? row.description : '',
      tools,
    })
  }
  return { presets, warnings }
}

/**
 * Read the composition-wide tool surface (the `"*"` fallback card).
 * @returns `{ tools, warnings }`.
 */
export function readGlobalTools(getTools) {
  const warnings = []
  let tools
  try {
    tools = getTools()
  } catch {
    tools = undefined
  }
  if (tools === null || tools === undefined) {
    warnings.push('the tools service is unavailable; the fallback tool list is empty')
    return { tools: [], warnings }
  }
  if (typeof tools.getAll !== 'function') {
    warnings.push('the tools service exposes no getAll(); the fallback tool list is empty')
    return { tools: [], warnings }
  }
  try {
    return { tools: projectToolSchemas(scopeVisibleDefinitions(tools, undefined)), warnings }
  } catch (error) {
    warnings.push(`reading the global tool list failed: ${describe(error)}`)
    return { tools: [], warnings }
  }
}
