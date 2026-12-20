import test from 'node:test'
import assert from 'node:assert/strict'
import { createToolboxApiRouter, MAX_BODY_BYTES } from '../src/api.js'
import { HttpError } from '../src/http.js'
import { requestRoute } from './disable-host.mjs'

const STOW_STATE = {
  ok: true,
  config: { enabled: true, mode: 'auto', rules: [], keep: [] },
  catalog: [],
  matchedCount: 0,
  warnings: [],
}

const DISABLE_STATE = {
  ok: true,
  enabled: true,
  buckets: { standard: ['docker_ps'] },
  presets: [{
    id: 'standard',
    name: 'Standard',
    description: '',
    tools: [{ name: 'docker_ps', description: 'Docker ps tool', chars: 80, disabled: false }],
  }],
  fallback: { tools: [], disabled: [] },
  warnings: [],
}

function stubRouter(overrides = {}) {
  const calls = { saved: [], updated: [] }
  const deps = {
    buildState: () => STOW_STATE,
    saveConfig: async (next) => { calls.saved.push(next) },
    buildDisableState: async () => DISABLE_STATE,
    updateDisableState: async (presetId, disabled) => {
      calls.updated.push({ presetId, disabled })
      return { warnings: [] }
    },
    ...overrides,
  }
  return { handler: createToolboxApiRouter(deps), calls }
}

test('GET /disable/state returns the disable document; the legacy state/config routes are unchanged', async () => {
  const { handler } = stubRouter()

  const get = await requestRoute(handler, { method: 'GET', path: '/disable/state' })
  assert.equal(get.status, 200)
  assert.deepEqual(get.body, DISABLE_STATE)
  assert.equal(get.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(get.headers['cache-control'], 'no-store')

  const queried = await requestRoute(handler, { method: 'GET', path: '/disable/state?ts=1' })
  assert.equal(queried.status, 200)
  assert.deepEqual(queried.body, DISABLE_STATE)

  const stow = await requestRoute(handler, { method: 'GET', path: '/state' })
  assert.equal(stow.status, 200)
  assert.deepEqual(stow.body, STOW_STATE)

  const save = await requestRoute(handler, {
    method: 'POST',
    path: '/config',
    body: { enabled: true, mode: 'auto', rules: [], keep: [] },
  })
  assert.equal(save.status, 200)
  assert.deepEqual(save.body, { ok: true, config: { enabled: true, mode: 'auto', rules: [], keep: [] } })
})

test('POST /disable/state validates the body, passes {presetId, disabled} to the writer and answers the fresh document with merged warnings', async () => {
  let builds = 0
  const stateNow = {
    ...DISABLE_STATE,
    presets: [{
      ...DISABLE_STATE.presets[0],
      tools: [{ ...DISABLE_STATE.presets[0].tools[0], disabled: true }],
    }],
    warnings: ['state-warning'],
  }
  const { handler, calls } = stubRouter({
    buildDisableState: async () => { builds += 1; return stateNow },
    updateDisableState: async (presetId, disabled) => {
      calls.updated.push({ presetId, disabled })
      return { warnings: ['update-warning'] }
    },
  })

  const post = await requestRoute(handler, {
    method: 'POST',
    path: '/disable/state',
    body: { presetId: ' standard ', disabled: ['docker_ps', 'docker_ps'], extra: 'ignored' },
  })
  assert.equal(post.status, 200)
  assert.equal(post.body.ok, true)
  assert.equal(post.body.enabled, true)
  assert.equal(post.body.presets[0].tools[0].disabled, true)
  // Update warnings first, then the state document's own warnings (old API order).
  assert.deepEqual(post.body.warnings, ['update-warning', 'state-warning'])
  assert.deepEqual(calls.updated, [{ presetId: 'standard', disabled: ['docker_ps', 'docker_ps'] }])
  assert.equal(builds, 1) // the response is the fresh document, not a hand-built echo

  // null / absent / empty / whitespace-only presetId all mean the "*" fallback bucket.
  for (const body of [
    { presetId: null, disabled: ['read_file'] },
    { disabled: ['read_file'] },
    { presetId: '', disabled: ['read_file'] },
    { presetId: '   ', disabled: ['read_file'] },
  ]) {
    calls.updated.length = 0
    const response = await requestRoute(handler, { method: 'POST', path: '/disable/state', body })
    assert.equal(response.status, 200)
    assert.deepEqual(calls.updated, [{ presetId: '*', disabled: ['read_file'] }])
  }

  // An explicit "*" bucket is passed through as-is (and keeps working).
  calls.updated.length = 0
  const star = await requestRoute(handler, { method: 'POST', path: '/disable/state', body: { presetId: '*', disabled: ['read_file'] } })
  assert.equal(star.status, 200)
  assert.deepEqual(calls.updated, [{ presetId: '*', disabled: ['read_file'] }])

  // media-type parameters are allowed for the disable POST too.
  const charset = await requestRoute(handler, {
    method: 'POST',
    path: '/disable/state',
    body: { presetId: null, disabled: [] },
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
  assert.equal(charset.status, 200)
})

test('POST /disable/state rejects malformed bodies with 400 and never calls the writer', async () => {
  const { handler, calls } = stubRouter()
  const post = (body, headers) => requestRoute(handler, { method: 'POST', path: '/disable/state', body, ...(headers ? { headers } : {}) })

  const badJson = await requestRoute(handler, { method: 'POST', path: '/disable/state', body: '{not json' })
  assert.equal(badJson.status, 400)
  assert.equal(badJson.body.ok, false)
  assert.match(badJson.body.error, /not valid JSON/)

  const emptyBody = await requestRoute(handler, { method: 'POST', path: '/disable/state', body: '', headers: { 'content-type': 'application/json' } })
  assert.equal(emptyBody.status, 400)
  assert.equal(emptyBody.body.ok, false)

  for (const raw of ['null', '[]', '"disabled"', '42', 'true']) {
    const response = await requestRoute(handler, { method: 'POST', path: '/disable/state', body: raw, headers: { 'content-type': 'application/json' } })
    assert.equal(response.status, 400, raw)
    assert.match(response.body.error, /JSON object/)
  }

  const invalid = [
    [null, /JSON object/],
    [[], /JSON object/],
    ['"x"', /JSON object/],
    [42, /JSON object/],
    [{ presetId: 1, disabled: [] }, /presetId must be a string or null/],
    [{ presetId: false, disabled: [] }, /presetId must be a string or null/],
    [{ presetId: {}, disabled: [] }, /presetId must be a string or null/],
    [{ presetId: ['standard'], disabled: [] }, /presetId must be a string or null/],
    [{ presetId: 'standard' }, /disabled must be an array/],
    [{ presetId: 'standard', disabled: null }, /disabled must be an array/],
    [{ presetId: 'standard', disabled: 'docker_ps' }, /disabled must be an array/],
    [{ presetId: 'standard', disabled: { 0: 'docker_ps' } }, /disabled must be an array/],
    [{ presetId: 'standard', disabled: ['docker_ps', 42] }, /contain strings only/],
    [{ presetId: 'standard', disabled: ['docker_ps', null] }, /contain strings only/],
    [{ presetId: 'standard', disabled: [['docker_ps']] }, /contain strings only/],
    [{}, /disabled must be an array/],
  ]
  for (const [body, pattern] of invalid) {
    const response = await post(body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.ok, false)
    assert.match(response.body.error, pattern)
  }
  assert.equal(calls.updated.length, 0)
  assert.equal(calls.saved.length, 0)
})

test('POST /disable/state requires application/json (415), and unknown paths / wrong methods / oversized bodies keep their status codes', async () => {
  const { handler, calls } = stubRouter()

  const plain = await requestRoute(handler, {
    method: 'POST',
    path: '/disable/state',
    body: { presetId: null, disabled: [] },
    headers: { 'content-type': 'text/plain' },
  })
  assert.equal(plain.status, 415)
  assert.equal(plain.body.ok, false)
  assert.match(plain.body.error, /content-type/)

  const missingType = await requestRoute(handler, {
    method: 'POST',
    path: '/disable/state',
    body: { presetId: null, disabled: [] },
    headers: { 'content-type': '' },
  })
  assert.equal(missingType.status, 415)

  const formType = await requestRoute(handler, {
    method: 'POST',
    path: '/disable/state',
    body: 'disabled=read_file',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  })
  assert.equal(formType.status, 415)
  assert.equal(calls.updated.length, 0)

  for (const path of ['/nope', '/', '/disable', '/disable/', '/disable/state/extra', '/disable/state/', '/disablex/state', '/disable/config']) {
    const get = await requestRoute(handler, { method: 'GET', path })
    assert.equal(get.status, 404, `GET ${path}`)
    assert.deepEqual(get.body, { ok: false, error: 'not found' })
    const post = await requestRoute(handler, { method: 'POST', path, body: { presetId: null, disabled: [] } })
    assert.equal(post.status, 404, `POST ${path}`)
  }

  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const response = await requestRoute(handler, { method, path: '/disable/state', body: { presetId: null, disabled: [] } })
    assert.equal(response.status, 405, method)
    assert.equal(response.body.ok, false)
    assert.match(response.body.error, /is not allowed on \/disable\/state/)
  }
  // The old routes still answer their old 405s.
  for (const [method, path] of [['POST', '/state'], ['GET', '/config'], ['PUT', '/config']]) {
    const response = await requestRoute(handler, { method, path, ...(method === 'GET' ? {} : { body: { presetId: null, disabled: [] } }) })
    assert.equal(response.status, 405, `${method} ${path}`)
  }

  const byStream = await requestRoute(handler, {
    method: 'POST',
    path: '/disable/state',
    body: 'x'.repeat(MAX_BODY_BYTES + 1),
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(byStream.status, 413)
  assert.equal(byStream.body.ok, false)

  const byHeader = await requestRoute(handler, {
    method: 'POST',
    path: '/disable/state',
    body: '{}',
    headers: { 'content-type': 'application/json', 'content-length': String(MAX_BODY_BYTES + 1) },
  })
  assert.equal(byHeader.status, 413)
  assert.equal(byHeader.body.ok, false)
  assert.equal(calls.updated.length, 0)
})

test('router failures are mapped to JSON errors and never escape as uncaught exceptions', async () => {
  // updateDisableState throws: HttpError keeps its status, anything else is 500.
  for (const [error, expected] of [
    [new HttpError(409, 'entry was not saved'), 409],
    [new Error('writer exploded'), 500],
  ]) {
    const { handler } = stubRouter({ updateDisableState: async () => { throw error } })
    const response = await requestRoute(handler, { method: 'POST', path: '/disable/state', body: { presetId: null, disabled: [] } })
    assert.equal(response.status, expected)
    assert.equal(response.body.ok, false)
    assert.match(response.body.error, new RegExp(error.message))
    assert.equal('presets' in response.body, false)
  }

  // State builders that throw / return garbage → 500 JSON.
  for (const buildDisableState of [
    async () => { throw new Error('disable state boom') },
    async () => undefined,
  ]) {
    const { handler, calls } = stubRouter({ buildDisableState })
    const get = await requestRoute(handler, { method: 'GET', path: '/disable/state' })
    assert.equal(get.status, 500)
    assert.equal(get.body.ok, false)
    assert.match(get.body.error, /disable state/)
    // A POST whose post-apply document cannot be built is a 500 too (not a fake success).
    const post = await requestRoute(handler, { method: 'POST', path: '/disable/state', body: { presetId: null, disabled: [] } })
    assert.equal(post.status, 500)
    assert.equal(post.body.ok, false)
    assert.equal(calls.updated.length, 1) // the live edit ran before the document build failed
  }

  // A router without the disable deps answers JSON 500s on both methods and
  // leaves the old routes fully functional.
  {
    const { handler, calls } = stubRouter({ buildDisableState: undefined, updateDisableState: undefined })
    const get = await requestRoute(handler, { method: 'GET', path: '/disable/state' })
    assert.equal(get.status, 500)
    assert.equal(get.body.ok, false)
    assert.match(get.body.error, /no disable state builder/)
    const post = await requestRoute(handler, { method: 'POST', path: '/disable/state', body: { presetId: null, disabled: [] } })
    assert.equal(post.status, 500)
    assert.equal(post.body.ok, false)
    assert.match(post.body.error, /no disable state writer/)
    const stow = await requestRoute(handler, { method: 'GET', path: '/state' })
    assert.equal(stow.status, 200)
    assert.equal(calls.updated.length, 0)
  }
})
