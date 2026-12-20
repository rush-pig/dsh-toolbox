/**
 * The toolbox row's HTTP surface, mounted on the Host webServer at
 * `/toolbox-api` (ONE prefix route for both halves of the plugin).
 *
 *   GET  /state           → { ok, config, catalog, matchedCount, warnings }
 *   POST /config          → validate a complete stow config plus the optional
 *                           `disabled` map (unified save), persist both through
 *                           the same configEditor edit, answer `{ ok, config }`
 *   GET  /disable/state   → { ok, enabled, buckets, presets, fallback, warnings }
 *   POST /disable/state   → validate `{ presetId, disabled }`, apply it live,
 *                           persist it, answer the fresh GET document with the
 *                           update's warnings merged in
 *
 * `buckets` in the disable document is the raw in-memory deny table
 * (`preset id | "*"` → names, non-empty, sanitized, own lists only — no
 * `"*"` inheritance expansion). The unified settings UI edits it together
 * with the stow fields in one POST /config and saves explicitly.
 *
 * Authentication belongs to the HOST: plugin.js registers the route with
 * `auth: 'required'`, and the Host answers unadmitted requests before this
 * router runs. The handler wrapper additionally refuses a request without an
 * admitted `peer`. Bad parameters are 400, a non-JSON POST is 415, an
 * oversized body is 413, an unknown path 404 and a wrong method 405.
 *
 * Failure mapping differs by half, on purpose:
 *  - POST /config: a persistence failure is a JSON 409/500 with `ok: false` —
 *    never a fake success. The client re-reads GET /state after a successful
 *    save, so this router never answers POST with the (possibly stale) state
 *    document.
 *  - POST /disable/state: a persistence failure is a WARNING on a 200 — the
 *    live Agents already changed, so "applies to this host only, not saved" is
 *    a usable outcome (same contract as dsh-tool-disable). Invalid body
 *    parameters are 400.
 */
import { FALLBACK_KEY } from './disable-state.js'
import { HttpError, readJsonBody, relativePath, sendJson } from './http.js'
import { API_PREFIX, MAX_BODY_BYTES, parsePanelConfig } from './panel-state.js'

export { API_PREFIX, MAX_BODY_BYTES }

/** Message of an unknown thrown value as one readable line. */
function describe(error) {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
}

/** True for a non-null, non-array object (a dictionary or record). */
function isRequestBodyObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Strictly validate one POST /disable/state body into `{ presetId, disabled }`.
 * Body must be a plain object; `presetId` must be a string or null (absent,
 * null, or an all-whitespace string mean the `"*"` fallback bucket); `disabled`
 * must be an array of strings. Everything else is a 400.
 * @throws {HttpError} 400 with a readable reason for any invalid value.
 */
export function parseDisableBody(body) {
  if (!isRequestBodyObject(body)) {
    throw new HttpError(400, 'request body must be a JSON object')
  }
  let presetId = FALLBACK_KEY
  const raw = body.presetId
  if (raw !== null && raw !== undefined) {
    if (typeof raw !== 'string') throw new HttpError(400, 'body.presetId must be a string or null')
    const trimmed = raw.trim()
    if (trimmed.length > 0) presetId = trimmed
  }
  const disabled = body.disabled
  if (!Array.isArray(disabled)) throw new HttpError(400, 'body.disabled must be an array of tool names')
  for (const name of disabled) {
    if (typeof name !== 'string') throw new HttpError(400, 'body.disabled must contain strings only')
  }
  return { presetId, disabled }
}

/**
 * Build the request handler.
 *
 * @param deps
 *   - `buildState()`: resolves to the stow state document (GET /state).
 *   - `saveConfig(nextConfig)`: persists the validated stow config; may throw an
 *     HttpError (409/500) or any Error (mapped to 500).
 *   - `buildDisableState()`: resolves to the disable state document.
 *   - `updateDisableState(presetId, disabled)`: applies one disable edit and
 *     resolves to `{ warnings }`; persistence failures are warnings there.
 * @returns `(req, res) => Promise<void>`.
 */
export function createToolboxApiRouter({ buildState, saveConfig, buildDisableState, updateDisableState } = {}) {
  const stateDocument = async () => {
    if (typeof buildState !== 'function') {
      throw new Error('this router has no state builder')
    }
    const state = await buildState()
    if (state === null || typeof state !== 'object') {
      throw new Error('the state builder returned no state document')
    }
    return state
  }

  const disableStateDocument = async () => {
    if (typeof buildDisableState !== 'function') {
      throw new Error('this router has no disable state builder')
    }
    const state = await buildDisableState()
    if (state === null || typeof state !== 'object') {
      throw new Error('the disable state builder returned no state document')
    }
    return state
  }

  return async function toolboxApiHandler(req, res) {
    try {
      const path = relativePath(req.url, API_PREFIX)
      if (path !== '/state' && path !== '/config' && path !== '/disable/state') {
        return sendJson(res, 404, { ok: false, error: 'not found' })
      }

      if (path === '/state') {
        if (req.method === 'GET') {
          return sendJson(res, 200, await stateDocument())
        }
        return sendJson(res, 405, { ok: false, error: `method ${String(req.method)} is not allowed on ${path}` })
      }

      if (path === '/disable/state') {
        if (req.method === 'GET') {
          return sendJson(res, 200, await disableStateDocument())
        }
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, error: `method ${String(req.method)} is not allowed on ${path}` })
        }
        if (typeof updateDisableState !== 'function') {
          return sendJson(res, 500, { ok: false, error: 'this router has no disable state writer' })
        }
        // JSON-only mutation endpoint, same fence as POST /config: a cross-site
        // form or no-cors text/plain request cannot reach the writer.
        const mediaType = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
        if (mediaType !== 'application/json') {
          return sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
        }
        const { presetId, disabled } = parseDisableBody(await readJsonBody(req, MAX_BODY_BYTES))
        const applied = await updateDisableState(presetId, disabled)
        // Answer with the fresh document, not a hand-built echo: the edit may
        // have changed the per-tool `disabled` flags and the fallback list.
        const state = await disableStateDocument()
        const warnings = []
        if (applied !== null && typeof applied === 'object' && Array.isArray(applied.warnings)) {
          warnings.push(...applied.warnings)
        }
        if (Array.isArray(state.warnings)) warnings.push(...state.warnings)
        return sendJson(res, 200, { ...state, warnings })
      }

      // path === '/config'
      if (req.method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: `method ${String(req.method)} is not allowed on ${path}` })
      }
      if (typeof saveConfig !== 'function') {
        return sendJson(res, 500, { ok: false, error: 'this router has no configuration writer' })
      }
      // JSON-only mutation endpoint: a cross-site form or no-cors text/plain
      // request cannot reach the config writer, even with cookies.
      const mediaType = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
      if (mediaType !== 'application/json') {
        return sendJson(res, 415, { ok: false, error: 'content-type must be application/json' })
      }
      const nextConfig = parsePanelConfig(await readJsonBody(req, MAX_BODY_BYTES))
      await saveConfig(nextConfig)
      return sendJson(res, 200, { ok: true, config: nextConfig })
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500
      return sendJson(res, status, { ok: false, error: describe(error) })
    }
  }
}
