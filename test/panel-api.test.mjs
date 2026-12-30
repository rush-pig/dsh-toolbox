import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { apply } from '../src/plugin.js'
import { API_PREFIX, MAX_BODY_BYTES, createToolboxApiRouter } from '../src/api.js'
import { HttpError } from '../src/http.js'
import { buildPanelState, parsePanelConfig, savePanelConfig } from '../src/panel-state.js'
import { autoSummary, normalizeConfig } from '../src/rules.js'
import { getAgentRoots } from '../src/runtime.js'

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const tool = (name, description = `${name} tool`) => ({
  name,
  ...(description === undefined ? {} : { description }),
  parameters: { type: 'object', properties: {} },
})

const VALID_CONFIG = { enabled: true, mode: 'auto', rules: [], keep: [] }

const GOOD_CONFIG = {
  enabled: true,
  mode: 'auto',
  rules: [{ match: 'docker_*', summary: 'Docker', mode: 'proxy' }],
  keep: ['docker_start'],
}

const STATE_DOC = {
  ok: true,
  config: { enabled: false, mode: 'auto', rules: [], keep: [] },
  catalog: [],
  matchedCount: 0,
  warnings: [],
}

/** Invoke one HTTP handler with a streaming request and collect the JSON response. */
async function request(handler, options = {}) {
  const { method = 'GET', path = '/state', body, headers: givenHeaders = {} } = options
  const headers = { ...givenHeaders }
  const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')
  if (method === 'POST' && body !== undefined && !hasContentType) headers['content-type'] = 'application/json'
  let payload = []
  if (body !== undefined) {
    payload = [Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  }
  const peer = Object.hasOwn(options, 'peer') ? options.peer : { id: 'peer-1' }
  const req = Readable.from(payload)
  req.method = method
  req.url = `${API_PREFIX}${path}`
  req.headers = headers
  const res = {
    status: 0,
    headers: {},
    text: '',
    writeHead(status, responseHeaders) {
      this.status = status
      Object.assign(this.headers, responseHeaders)
    },
    end(text) {
      this.text = text
    },
  }
  await handler(req, res, peer)
  const parsedBody = res.text.length > 0 ? JSON.parse(res.text) : undefined
  return { status: res.status, headers: res.headers, body: parsedBody }
}

// ---------------------------------------------------------------------------
// parsePanelConfig: strict validation and cleaning
// ---------------------------------------------------------------------------

test('parsePanelConfig accepts a complete config, trims strings and omits empty optional fields', () => {
  const parsed = parsePanelConfig({
    enabled: true,
    mode: ' proxy ',
    rules: [
      { match: ' docker_* ', summary: ' Docker 容器管理 ', mode: ' auto ' },
      { match: 'docker_info', summary: '   ', mode: null },
      { match: 'docker_run', summary: null, mode: '' },
      { match: 'docker_rm', summary: '', mode: '   ' },
      { match: 'docker_logs' },
      { match: 'docker_exec', summary: 'Exec', mode: null, extra: 'dropped' },
    ],
    keep: [' docker_start ', '', '   ', 'docker_*'],
    unknown: 'ignored',
  })
  assert.deepEqual(parsed, {
    enabled: true,
    mode: 'proxy',
    rules: [
      { match: 'docker_*', summary: 'Docker 容器管理', mode: 'auto' },
      { match: 'docker_info' },
      { match: 'docker_run' },
      { match: 'docker_rm' },
      { match: 'docker_logs' },
      { match: 'docker_exec', summary: 'Exec' },
    ],
    keep: ['docker_start', 'docker_*'],
  })
  assert.equal('unknown' in parsed, false)
  assert.deepEqual(Object.keys(parsed.rules[1]), ['match'])
  assert.equal(parsed.enabled, true)
})

test('parsePanelConfig accepts boundary lengths and counts, and keep/mode omissions', () => {
  const rules = Array.from({ length: 100 }, (_, index) => ({
    match: index === 0 ? 'x'.repeat(200) : `t${index}`,
    summary: index === 0 ? 'y'.repeat(500) : undefined,
    mode: index === 0 ? 'proxy' : null,
  }))
  const keep = Array.from({ length: 100 }, (_, index) => (index === 0 ? 'z'.repeat(200) : `k${index}`))
  const parsed = parsePanelConfig({ enabled: false, mode: 'lazy', rules, keep })
  assert.equal(parsed.enabled, false)
  assert.equal(parsed.mode, 'lazy')
  assert.equal(parsed.rules.length, 100)
  assert.equal(parsed.rules[0].match.length, 200)
  assert.equal(parsed.rules[0].summary.length, 500)
  assert.equal(parsed.rules[0].mode, 'proxy')
  assert.equal('summary' in parsed.rules[1], false)
  assert.equal('mode' in parsed.rules[1], false)
  assert.equal(parsed.keep.length, 100)
  assert.equal(parsed.keep[0].length, 200)
})

test('parsePanelConfig rejects malformed bodies with HttpError 400', () => {
  const base = () => JSON.parse(JSON.stringify(VALID_CONFIG))
  const rejects = (body, pattern) => {
    assert.throws(() => parsePanelConfig(body), (error) => {
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 400)
      assert.match(error.message, pattern)
      return true
    })
  }

  rejects(null, /JSON object/)
  rejects([], /JSON object/)
  rejects('x', /JSON object/)
  rejects(42, /JSON object/)

  rejects({ ...base(), enabled: 'true' }, /enabled/)
  rejects({ ...base(), enabled: 1 }, /enabled/)
  rejects({ ...base(), enabled: undefined }, /enabled/)
  rejects({ ...base(), mode: 'fast' }, /body\.mode/)
  rejects({ ...base(), mode: null }, /body\.mode/)
  rejects({ ...base(), mode: '' }, /body\.mode/)
  rejects({ ...base(), mode: 1 }, /body\.mode/)

  rejects({ ...base(), rules: 'x' }, /body\.rules must be an array/)
  rejects({ ...base(), rules: null }, /body\.rules/)
  rejects({ ...base(), rules: {} }, /body\.rules/)
  rejects({ ...base(), rules: [null] }, /body\.rules\[0\] must be a JSON object/)
  rejects({ ...base(), rules: [['x']] }, /body\.rules\[0\] must be a JSON object/)
  rejects({ ...base(), rules: [{}] }, /match/)
  rejects({ ...base(), rules: [{ match: 123 }] }, /match/)
  rejects({ ...base(), rules: [{ match: '   ' }] }, /match/)
  rejects({ ...base(), rules: [{ match: 'x'.repeat(201) }] }, /match/)
  rejects({ ...base(), rules: [{ match: 'ok', summary: 123 }] }, /summary/)
  rejects({ ...base(), rules: [{ match: 'ok', summary: {} }] }, /summary/)
  rejects({ ...base(), rules: [{ match: 'ok', summary: 'x'.repeat(501) }] }, /summary/)
  rejects({ ...base(), rules: [{ match: 'ok', mode: 'fast' }] }, /mode/)
  rejects({ ...base(), rules: [{ match: 'ok', mode: 1 }] }, /mode/)
  rejects({ ...base(), rules: [{ match: 'ok', mode: false }] }, /mode/)

  rejects({ ...base(), keep: 'docker_start' }, /body\.keep must be an array/)
  rejects({ ...base(), keep: null }, /body\.keep/)
  rejects({ ...base(), keep: [123] }, /body\.keep\[0\]/)
  rejects({ ...base(), keep: [null] }, /body\.keep\[0\]/)
  rejects({ ...base(), keep: ['x'.repeat(201)] }, /body\.keep\[0\]/)

  rejects({ ...base(), rules: Array.from({ length: 101 }, (_, i) => ({ match: `t${i}` })) }, /at most 100/)
  rejects({ ...base(), keep: Array.from({ length: 101 }, (_, i) => `t${i}`) }, /at most 100/)

  rejects({}, /enabled/)
  rejects({ enabled: true }, /mode/)
  rejects({ enabled: true, mode: 'auto' }, /rules/)
  rejects({ enabled: true, mode: 'auto', rules: [] }, /keep/)
})

// ---------------------------------------------------------------------------
// buildPanelState: tolerant catalog, matchedCount, warnings
// ---------------------------------------------------------------------------

test('buildPanelState lists tools without records, trims descriptions and counts matches regardless of enabled', () => {
  const a1 = { id: 'a1' }
  const a2 = { id: 'a2' }
  const agentTools = new Map([
    [a1, [
      tool('zeta', '  Zeta tool.  '),
      tool('alpha', 'Alpha does things. More.'),
      tool('toolbox_open', 'reserved'),
      tool('toolbox_call', 'reserved'),
      tool('run_code', 'reserved'),
    ]],
    [a2, [
      tool('alpha', 'duplicate should lose'),
      tool('beta', ''),
      { name: 'nodesc' },
      tool('numeric', 42),
      tool('', 'empty name'),
      null,
    ]],
  ])
  const ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [a1, a2] }
      if (name === 'tools') {
        return {
          getAll(agent) {
            assert.notEqual(agent, undefined, 'scoped getAll must be used when no record exists')
            return agentTools.get(agent) ?? []
          },
        }
      }
      return undefined
    },
  }

  const state = buildPanelState(ctx, {
    enabled: false,
    mode: 'proxy',
    rules: [{ match: 'alpha' }, { match: 'zeta', summary: 'Custom', mode: 'lazy' }],
    keep: ['zeta'],
  })
  assert.equal(state.ok, true)
  assert.deepEqual(state.config, {
    enabled: false,
    mode: 'proxy',
    rules: [{ match: 'alpha' }, { match: 'zeta', summary: 'Custom', mode: 'lazy' }],
    keep: ['zeta'],
  })
  assert.deepEqual(state.catalog.map((entry) => entry.name), ['alpha', 'beta', 'nodesc', 'numeric', 'zeta'])

  const alpha = state.catalog.find((entry) => entry.name === 'alpha')
  assert.equal(alpha.description, 'Alpha does things. More.')
  assert.equal(alpha.summary, autoSummary('Alpha does things. More.'))
  const zeta = state.catalog.find((entry) => entry.name === 'zeta')
  assert.equal(zeta.description, 'Zeta tool.')
  assert.equal(zeta.summary, autoSummary('Zeta tool.'))
  for (const name of ['beta', 'nodesc', 'numeric']) {
    const entry = state.catalog.find((candidate) => candidate.name === name)
    assert.equal(entry.description, '')
    assert.equal(entry.summary, autoSummary(''))
  }
  // alpha matches a rule; zeta matches too but is kept → only alpha counts as hidden.
  assert.equal(state.matchedCount, 1)
  assert.deepEqual(state.warnings, [])
})

test('buildPanelState still lists the catalog when disabled or rules are empty', () => {
  const a = { id: 'a' }
  const ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [a] }
      if (name === 'tools') {
        return { getAll: (agent) => (agent === a ? [tool('docker_ps', 'Docker ps'), tool('read_file', 'Read a file')] : []) }
      }
      return undefined
    },
  }

  const disabled = buildPanelState(ctx, { enabled: false, mode: 'auto', rules: [], keep: [] })
  assert.deepEqual(disabled.catalog.map((entry) => entry.name), ['docker_ps', 'read_file'])
  assert.equal(disabled.matchedCount, 0)
  assert.deepEqual(disabled.warnings, [])
  assert.deepEqual(disabled.config, { enabled: false, mode: 'auto', rules: [], keep: [] })

  const defaults = buildPanelState(ctx, undefined)
  assert.deepEqual(defaults.config, { enabled: true, mode: 'auto', rules: [], keep: [] })
  assert.deepEqual(defaults.catalog.map((entry) => entry.name), ['docker_ps', 'read_file'])
  assert.deepEqual(defaults.warnings, [])

  // keep wins over rules; matchedCount counts only actually hidden catalog tools.
  const hidden = buildPanelState(ctx, {
    enabled: true,
    mode: 'auto',
    rules: [{ match: 'docker_*' }, { match: 'read_file' }],
    keep: ['read_file'],
  })
  assert.equal(hidden.matchedCount, 1)
  assert.deepEqual(hidden.warnings, [])
})

test('buildPanelState prefers the stow snapshot record and falls back when its refresh fails', () => {
  const a1 = { id: 'a1' }
  const a2 = { id: 'a2' }
  const roots = getAgentRoots()
  const hidden = tool('hidden_tool', 'Hidden tool.')
  const shown = tool('visible_tool', 'Visible.')
  roots.set(a1, {
    owner: { tag: 'live' },
    bypass: false,
    stow: {
      refresh() {},
      definitions: new Map([
        ['hidden_tool', hidden],
        ['visible_tool', shown],
        ['toolbox_call', tool('toolbox_call', 'Reserved.')],
      ]),
      hideable: new Set(['hidden_tool', 'visible_tool']),
      denied: new Set(),
    },
  })
  roots.set(a2, {
    owner: { tag: 'live' },
    bypass: false,
    stow: {
      refresh() { throw new Error('refresh boom') },
      definitions: new Map(),
      hideable: new Set(),
      denied: new Set(),
    },
  })
  const scopedCalls = []
  const tools = {
    getAll(agent) {
      if (agent === undefined) throw new Error('unscoped fallback must not be used')
      scopedCalls.push(agent)
      if (agent === a2) return [tool('from_tools', 'Scoped fallback.')]
      throw new Error('tools.getAll(agent) must not be called when the snapshot works')
    },
  }
  const ctx = { get: (name) => (name === 'agents' ? { list: () => [a1, a2] } : name === 'tools' ? tools : undefined) }
  try {
    const state = buildPanelState(ctx, { enabled: true, mode: 'auto', rules: [{ match: 'hidden_*' }], keep: [] })
    assert.deepEqual(state.catalog.map((entry) => entry.name), ['from_tools', 'hidden_tool', 'visible_tool'])
    assert.equal(state.matchedCount, 1)
    assert.deepEqual(scopedCalls, [a2]) // a1 used its snapshot; a2's failing refresh fell back to scoped tools.
  } finally {
    roots.delete(a1)
    roots.delete(a2)
  }
})

test('buildPanelState ignores a detached record snapshot and reads the live scoped view', () => {
  const a = { id: 'gone' }
  const roots = getAgentRoots()
  roots.set(a, {
    owner: null,
    bypass: true,
    stow: {
      refresh() {},
      definitions: new Map([['stale_tool', tool('stale_tool', 'Stale.')]]),
      hideable: new Set(['stale_tool']),
      denied: new Set(),
    },
  })
  const tools = {
    getAll(scope) {
      assert.equal(scope, a)
      return [tool('live_tool', 'Live.')]
    },
  }
  const ctx = { get: (name) => (name === 'agents' ? { list: () => [a] } : name === 'tools' ? tools : undefined) }
  try {
    const state = buildPanelState(ctx, { enabled: true, mode: 'auto', rules: [], keep: [] })
    assert.deepEqual(state.catalog.map((entry) => entry.name), ['live_tool'])
  } finally {
    roots.delete(a)
  }
})

test('buildPanelState falls back to unscoped tools, excludes PTC run_code, and reports empty catalogs', () => {
  const ptc = { id: 'ptc' }
  const ptcCtx = {
    get(name) {
      if (name === 'agents') return { list: () => [ptc] }
      if (name === 'tools') return { getAll: (agent) => (agent === ptc ? [tool('run_code', 'Programmatic tool calling')] : []) }
      return undefined
    },
  }
  const ptcState = buildPanelState(ptcCtx, { enabled: true, mode: 'auto', rules: [{ match: 'docker_*' }], keep: [] })
  assert.deepEqual(ptcState.catalog, [])
  assert.equal(ptcState.matchedCount, 0)
  assert.deepEqual(ptcState.warnings, [
    'No currently available tool matches the configured rules; check names or wildcards.',
    'No available tools were found; open a session and refresh.',
  ])

  const emptyCtx = {
    get(name) {
      if (name === 'agents') return { list: () => [] }
      if (name === 'tools') return { getAll: () => [] }
      return undefined
    },
  }
  const emptyState = buildPanelState(emptyCtx, { enabled: true, mode: 'auto', rules: [], keep: [] })
  assert.deepEqual(emptyState.warnings, ['No available tools were found; open a session and refresh.'])

  // agents.list throws → unscoped fallback still lists available tools.
  const fallbackCtx = {
    get(name) {
      if (name === 'agents') return { list: () => { throw new Error('list boom') } }
      if (name === 'tools') {
        return { getAll: (agent) => (agent === undefined ? [tool('fallback_tool', 'Fallback.'), tool('run_code', 'reserved')] : []) }
      }
      return undefined
    },
  }
  const fallbackState = buildPanelState(fallbackCtx, { enabled: true, mode: 'auto', rules: [{ match: 'fallback_*' }], keep: [] })
  assert.deepEqual(fallbackState.catalog.map((entry) => entry.name), ['fallback_tool'])
  assert.equal(fallbackState.matchedCount, 1)
  assert.deepEqual(fallbackState.warnings, [])

  // Every scoped and the unscoped lookup throws → tolerated, empty catalog with warnings.
  const brokenCtx = {
    get(name) {
      if (name === 'agents') return { list: () => [{ id: 'broken' }] }
      if (name === 'tools') return { getAll: () => { throw new Error('tools boom') } }
      return undefined
    },
  }
  assert.doesNotThrow(() => buildPanelState(brokenCtx, { enabled: true, mode: 'auto', rules: [{ match: 'x' }], keep: [] }))
  const broken = buildPanelState(brokenCtx, { enabled: true, mode: 'auto', rules: [{ match: 'x' }], keep: [] })
  assert.deepEqual(broken.catalog, [])
  assert.equal(broken.warnings.length, 2)

  // Missing services entirely: tolerant defaults with the empty-catalog warning.
  const missing = buildPanelState({}, undefined)
  assert.equal(missing.ok, true)
  assert.deepEqual(missing.catalog, [])
  assert.deepEqual(missing.warnings, ['No available tools were found; open a session and refresh.'])
})

test('buildPanelState warns when configured rules hide nothing, including when keep wins', () => {
  const a = { id: 'a' }
  const ctx = {
    get(name) {
      if (name === 'agents') return { list: () => [a] }
      if (name === 'tools') {
        return { getAll: (agent) => (agent === a ? [tool('docker_ps', 'Docker ps'), tool('read_file', 'Read a file')] : []) }
      }
      return undefined
    },
  }
  const zero = buildPanelState(ctx, { enabled: false, mode: 'auto', rules: [{ match: 'nothing_*' }], keep: [] })
  assert.equal(zero.matchedCount, 0)
  assert.deepEqual(zero.warnings, ['No currently available tool matches the configured rules; check names or wildcards.'])

  const kept = buildPanelState(ctx, { enabled: true, mode: 'auto', rules: [{ match: 'docker_*' }], keep: ['docker_ps'] })
  assert.equal(kept.matchedCount, 0)
  assert.deepEqual(kept.warnings, ['No currently available tool matches the configured rules; check names or wildcards.'])

  const matched = buildPanelState(ctx, { enabled: true, mode: 'auto', rules: [{ match: 'docker_ps' }], keep: [] })
  assert.equal(matched.matchedCount, 1)
  assert.deepEqual(matched.warnings, [])
})

// ---------------------------------------------------------------------------
// savePanelConfig: configEditor persistence and failure mapping
// ---------------------------------------------------------------------------

test('savePanelConfig writes through configEditor.edit, keeps unknown fields and maps failures to HttpError', async () => {
  const edits = []
  let stored = { enabled: false, mode: 'auto', rules: [], keep: [], extra: 'keep-me', nested: { a: 1 } }
  const ctx = {
    get: (name) => (name === 'configEditor'
      ? {
          async edit(entry, change) {
            const next = change({ ...stored })
            edits.push({ entry, next })
            stored = next
          },
        }
      : undefined),
    fiber: { entry: { id: 'entry-1' } },
  }
  const nextConfig = { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }], keep: ['docker_start'] }
  await savePanelConfig(ctx, nextConfig)
  assert.equal(edits.length, 1)
  assert.equal(edits[0].entry, ctx.fiber.entry)
  assert.deepEqual(edits[0].next, {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*' }],
    keep: ['docker_start'],
    extra: 'keep-me',
    nested: { a: 1 },
  })
  assert.deepEqual(stored, edits[0].next)

  // Missing configEditor → 500.
  await assert.rejects(
    savePanelConfig({ fiber: { entry: {} } }, nextConfig),
    (error) => error instanceof HttpError && error.status === 500 && /configEditor/.test(error.message),
  )

  // Missing Loader entry → 409 even when an editor exists.
  const noEntryCtx = {
    get: (name) => (name === 'configEditor' ? { edit() { throw new Error('must not edit') } } : undefined),
    fiber: {},
  }
  await assert.rejects(
    savePanelConfig(noEntryCtx, nextConfig),
    (error) => error instanceof HttpError && error.status === 409 && /Loader entry/.test(error.message),
  )

  // Editor rejection → 409 carrying the original reason.
  const rejectingCtx = {
    get: (name) => (name === 'configEditor' ? { edit: async () => { throw new Error('validation failed: bad rule') } } : undefined),
    fiber: { entry: {} },
  }
  await assert.rejects(
    savePanelConfig(rejectingCtx, nextConfig),
    (error) => error instanceof HttpError && error.status === 409 && /validation failed: bad rule/.test(error.message),
  )
})

// ---------------------------------------------------------------------------
// Router: status codes, JSON envelopes, peer guard via plugin below
// ---------------------------------------------------------------------------

test('GET /state returns the state document; POST /config saves the parsed config and returns only that config', async () => {
  let builds = 0
  const saved = []
  const handler = createToolboxApiRouter({
    buildState: async () => {
      builds += 1
      return STATE_DOC
    },
    saveConfig: async (next) => {
      saved.push(next)
    },
  })

  const get = await request(handler, { method: 'GET', path: '/state' })
  assert.equal(get.status, 200)
  assert.deepEqual(get.body, STATE_DOC)
  assert.equal(get.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(get.headers['cache-control'], 'no-store')
  assert.equal(builds, 1)

  const post = await request(handler, {
    method: 'POST',
    path: '/config',
    body: {
      enabled: true,
      mode: 'proxy',
      rules: [{ match: ' docker_* ', summary: ' Docker ', mode: 'lazy' }, { match: 'docker_info', summary: null, mode: '' }],
      keep: [' docker_start ', '  '],
    },
  })
  assert.equal(post.status, 200)
  const expected = {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*', summary: 'Docker', mode: 'lazy' }, { match: 'docker_info' }],
    keep: ['docker_start'],
  }
  assert.deepEqual(post.body, { ok: true, config: expected })
  assert.deepEqual(saved, [expected])
  assert.equal(builds, 1) // POST never rebuilds or replays the old state closure.

  const queried = await request(handler, { method: 'GET', path: '/state?ts=1' })
  assert.equal(queried.status, 200)
  assert.deepEqual(queried.body, STATE_DOC)
})

test('POST /config rejects non-JSON content-type (415), bad JSON (400) and invalid configs (400) without saving', async () => {
  const saved = []
  const handler = createToolboxApiRouter({
    buildState: () => STATE_DOC,
    saveConfig: async (next) => {
      saved.push(next)
    },
  })

  const plain = await request(handler, { method: 'POST', path: '/config', body: GOOD_CONFIG, headers: { 'content-type': 'text/plain' } })
  assert.equal(plain.status, 415)
  assert.equal(plain.body.ok, false)
  assert.match(plain.body.error, /content-type/)

  const missingType = await request(handler, { method: 'POST', path: '/config', body: GOOD_CONFIG, headers: { 'content-type': '' } })
  assert.equal(missingType.status, 415)

  const charset = await request(handler, { method: 'POST', path: '/config', body: GOOD_CONFIG, headers: { 'content-type': 'application/json; charset=utf-8' } })
  assert.equal(charset.status, 200) // media-type parameters are allowed

  const badJson = await request(handler, { method: 'POST', path: '/config', body: '{not json', headers: { 'content-type': 'application/json' } })
  assert.equal(badJson.status, 400)
  assert.equal(badJson.body.ok, false)
  assert.match(badJson.body.error, /not valid JSON/)

  const emptyBody = await request(handler, { method: 'POST', path: '/config', body: '', headers: { 'content-type': 'application/json' } })
  assert.equal(emptyBody.status, 400)
  assert.equal(emptyBody.body.ok, false)

  const badConfig = await request(handler, { method: 'POST', path: '/config', body: { ...GOOD_CONFIG, mode: 'fast' } })
  assert.equal(badConfig.status, 400)
  assert.equal(badConfig.body.ok, false)
  assert.match(badConfig.body.error, /mode/)

  const notObject = await request(handler, { method: 'POST', path: '/config', body: '[]', headers: { 'content-type': 'application/json' } })
  assert.equal(notObject.status, 400)
  assert.match(notObject.body.error, /JSON object/)

  assert.equal(saved.length, 1) // only the valid charset request reached the writer
})

test('a failing saveConfig answers 409/500 with ok:false and never a success document', async () => {
  for (const [error, expected, pattern] of [
    [new HttpError(409, 'entry was not saved'), 409, /entry was not saved/],
    [new Error('disk full'), 500, /disk full/],
  ]) {
    const handler = createToolboxApiRouter({
      buildState: () => STATE_DOC,
      saveConfig: async () => {
        throw error
      },
    })
    const response = await request(handler, { method: 'POST', path: '/config', body: GOOD_CONFIG })
    assert.equal(response.status, expected)
    assert.equal(response.body.ok, false)
    assert.match(response.body.error, pattern)
    assert.equal('config' in response.body, false)
  }

  const broken = createToolboxApiRouter({
    buildState: async () => {
      throw new Error('state boom')
    },
    saveConfig: async () => {},
  })
  const state = await request(broken, { method: 'GET', path: '/state' })
  assert.equal(state.status, 500)
  assert.equal(state.body.ok, false)
  assert.match(state.body.error, /state boom/)

  // A router without a state builder or writer still answers JSON errors.
  const noBuilder = await request(createToolboxApiRouter({ saveConfig: async () => {} }), { method: 'GET', path: '/state' })
  assert.equal(noBuilder.status, 500)
  assert.equal(noBuilder.body.ok, false)
  const noWriter = await request(createToolboxApiRouter({ buildState: () => STATE_DOC }), { method: 'POST', path: '/config', body: GOOD_CONFIG })
  assert.equal(noWriter.status, 500)
  assert.equal(noWriter.body.ok, false)
})

test('unknown paths are 404, wrong methods are 405, and oversized bodies are 413', async () => {
  const saved = []
  const handler = createToolboxApiRouter({
    buildState: () => STATE_DOC,
    saveConfig: async (next) => {
      saved.push(next)
    },
  })

  for (const path of ['/nope', '/', '/state/extra', '/config/extra']) {
    const get = await request(handler, { method: 'GET', path })
    assert.equal(get.status, 404, `GET ${path}`)
    assert.deepEqual(get.body, { ok: false, error: 'not found' })
    const post = await request(handler, { method: 'POST', path, body: GOOD_CONFIG })
    assert.equal(post.status, 404, `POST ${path}`)
  }

  for (const [method, path] of [['POST', '/state'], ['PUT', '/state'], ['DELETE', '/state'], ['GET', '/config'], ['PUT', '/config'], ['DELETE', '/config']]) {
    const response = await request(handler, { method, path, ...(method === 'PUT' || method === 'DELETE' ? { body: GOOD_CONFIG } : {}) })
    assert.equal(response.status, 405, `${method} ${path}`)
    assert.equal(response.body.ok, false)
    assert.match(response.body.error, /is not allowed on/)
  }

  const byStream = await request(handler, {
    method: 'POST',
    path: '/config',
    body: 'x'.repeat(MAX_BODY_BYTES + 1),
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(byStream.status, 413)
  assert.equal(byStream.body.ok, false)

  const byHeader = await request(handler, {
    method: 'POST',
    path: '/config',
    body: '{}',
    headers: { 'content-type': 'application/json', 'content-length': String(MAX_BODY_BYTES + 1) },
  })
  assert.equal(byHeader.status, 413)
  assert.equal(byHeader.body.ok, false)
  assert.equal(saved.length, 0)
})

// ---------------------------------------------------------------------------
// Plugin: route lifetime, early return, peer guard, configEditor wiring
// ---------------------------------------------------------------------------

/** Minimal Cordis-like host: effect-owned disposers, inject, fake webServer/editor. */
function createHost({ tools = [], configEditor, webServer, logger } = {}) {
  const routes = []
  const warnings = []
  const sections = []
  const listeners = new Map()
  const effects = []
  const registered = [...tools]
  const agentsList = []
  const restrictions = new WeakMap()
  let globalRegisterCalls = 0
  let activeInjection = null
  const restrictionsOf = (agent) => restrictions.get(agent) ?? []
  const admits = (agent, name) => restrictionsOf(agent).every((r) => (r.allow === undefined || r.allow.has(name)) && (r.deny === undefined || !r.deny.has(name)))
  const visibleFor = (agent) => [
    ...registered.filter((t) => admits(agent, t.name)),
    ...(agent.ownTools ?? []),
    ...agent.registeredToolDefs,
  ]

  const webServerService = webServer ?? {
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index !== -1) routes.splice(index, 1)
      }
    },
  }
  const toolsService = {
    register() {
      globalRegisterCalls += 1
      throw new Error('unexpected global tool registration')
    },
    getAll(agent) {
      if (agent === undefined) return [...registered]
      return visibleFor(agent)
    },
    get(name, agent) {
      if (agent === undefined) return registered.find((definition) => definition.name === name)
      return visibleFor(agent).find((definition) => definition.name === name)
    },
    visible(scope) {
      if (scope === undefined) return new Map(registered.map((definition) => [definition.name, definition]))
      return new Map(visibleFor(scope).map((definition) => [definition.name, definition]))
    },
    names(scope) {
      const restrictable = new Set(registered.map((definition) => definition.name))
      const extra = scope === undefined ? [] : [...(scope.ownTools ?? []), ...scope.registeredToolDefs].map((definition) => definition.name)
      return { restrictable, known: new Set([...restrictable, ...extra]) }
    },
    getRegistration(name, scope) {
      if (scope === undefined) return registered.find((definition) => definition.name === name)
      const own = [...(scope.ownTools ?? []), ...scope.registeredToolDefs].find((definition) => definition.name === name)
      if (own !== undefined) return own
      if (!admits(scope, name)) return undefined
      return registered.find((definition) => definition.name === name)
    },
  }
  const agentsService = { list: () => [...agentsList], get: (id) => agentsList.find((agent) => agent.id === id) }
  const systemPrompt = {
    section(definition) {
      sections.push(definition)
      return () => {
        const index = sections.indexOf(definition)
        if (index !== -1) sections.splice(index, 1)
      }
    },
    getSectionOrder: () => 3100,
  }
  const services = { tools: toolsService, agents: agentsService, systemPrompt, webServer: webServerService }
  if (configEditor !== undefined) services.configEditor = configEditor
  const ctx = {
    get: (name) => services[name],
    tools: toolsService,
    agents: agentsService,
    systemPrompt,
    logger: logger ?? { warn: (line) => warnings.push(line) },
    fiber: { entry: { options: { config: {} } } },
    effect(fn, label) {
      const result = fn()
      const entry = { label, dispose: typeof result === 'function' ? result : () => {} }
      effects.push(entry)
      return entry.dispose
    },
    inject(_names, run) {
      return run()
    },
    on(event, handler) {
      const set = listeners.get(event) ?? new Set()
      listeners.set(event, set)
      set.add(handler)
      return () => set.delete(handler)
    },
  }

  function addAgent(id, ownTools = []) {
    const agent = {
      id,
      ownTools,
      session: { id, requestHeader: () => undefined },
      model: { current: () => undefined },
      ctx: {},
      roots: [],
      registeredToolDefs: [],
    }
    restrictions.set(agent, [])
    const applyRestriction = (filter) => {
      if (filter === null || typeof filter !== 'object') throw new Error('tools.restrict() expects a filter object')
      if (filter.allow === undefined && filter.deny === undefined) throw new Error('tools.restrict({}) is a no-op')
      if ([...(filter.allow ?? []), ...(filter.deny ?? [])].includes('run_code')) throw new Error('tools.restrict() cannot name "run_code"')
      const compiled = {
        ...(filter.allow !== undefined ? { allow: new Set(filter.allow) } : {}),
        ...(filter.deny !== undefined ? { deny: new Set(filter.deny) } : {}),
      }
      restrictions.get(agent).push(compiled)
      let disposed = false
      const dispose = () => {
        if (disposed) return
        disposed = true
        const index = restrictions.get(agent).indexOf(compiled)
        if (index !== -1) restrictions.get(agent).splice(index, 1)
      }
      if (activeInjection !== null && activeInjection.agent === agent) activeInjection.disposers.push(dispose)
      return dispose
    }
    const visible = () => visibleFor(agent)
    agent.ctx.tools = {
      setRoot(root) {
        agent.roots.push(root)
        const source = {
          get: (name) => visible().find((definition) => definition.name === name),
          getAll: () => visible(),
        }
        const remove = typeof root.include === 'function' ? root.include(source) : undefined
        return () => {
          if (typeof remove === 'function') remove()
        }
      },
      register(definition) {
        agent.registeredToolDefs.push(definition)
        return () => {
          const index = agent.registeredToolDefs.indexOf(definition)
          if (index !== -1) agent.registeredToolDefs.splice(index, 1)
        }
      },
      restrict: (filter) => applyRestriction(filter),
      getAll: (scope) => toolsService.getAll(scope ?? agent),
      get: (name, scope) => toolsService.get(name, scope ?? agent),
      getRegistration: (name, scope) => toolsService.getRegistration(name, scope ?? agent),
      visible: (scope) => toolsService.visible(scope ?? agent),
      names: (scope) => toolsService.names(scope ?? agent),
    }
    agent.ctx.inject = (_names, run) => {
      const injection = { agent, disposers: [] }
      const previous = activeInjection
      activeInjection = injection
      try {
        run(agent.ctx)
      } finally {
        activeInjection = previous
      }
      return {
        dispose() {
          for (const dispose of injection.disposers.splice(0)) { try { dispose() } catch { /* ignore */ } }
        },
      }
    }
    agentsList.push(agent)
    return agent
  }

  function unload() {
    for (const entry of [...effects].reverse()) entry.dispose()
    effects.length = 0
  }

  return {
    ctx, routes, warnings, sections, listeners, effects, registered, agentsList, toolsService, services, addAgent, unload,
    get globalRegisterCalls() { return globalRegisterCalls },
    restrictionCount(agent) { return restrictionsOf(agent).length },
    denied(agent) {
      const out = new Set()
      for (const restriction of restrictionsOf(agent)) for (const name of restriction.deny ?? []) out.add(name)
      return [...out].sort()
    },
  }
}

test('plugin registers the panel route even when rules are empty or the toolbox is disabled', async () => {
  for (const config of [
    { enabled: true, mode: 'auto', rules: [], keep: [] },
    { enabled: false, mode: 'auto', rules: [{ match: 'docker_*' }], keep: [] },
    { enabled: true },
  ]) {
    const host = createHost({ tools: [tool('docker_ps', 'Docker ps'), tool('read_file', 'Read a file')] })
    const agent = host.addAgent('a1', [tool('docker_ps', 'Docker ps'), tool('read_file', 'Read a file')])
    apply(host.ctx, config)

    assert.equal(host.routes.length, 1)
    const route = host.routes[0]
    assert.equal(route.kind, 'prefix')
    assert.equal(route.path, '/toolbox-api')
    assert.equal(route.auth, 'required')
    assert.equal(typeof route.handler, 'function')
    // No prompt section, runtime or agent wrapping for inactive stow configs;
    // the disable-by-preset half is independent and registers its listeners.
    assert.equal(host.sections.length, 0)
    assert.deepEqual([...host.listeners.keys()].sort(), ['agent/created', 'agent/disposed', 'tools/change'])
    assert.equal(host.effects.length, 5) // route + 3 disable listeners + disable unload effect
    assert.equal(agent.roots.length, 0)
    assert.deepEqual(agent.registeredToolDefs, [])
    assert.equal(host.globalRegisterCalls, 0)

    const state = await request(route.handler, { method: 'GET', path: '/state' })
    assert.equal(state.status, 200)
    assert.equal(state.body.ok, true)
    assert.deepEqual(state.body.config, normalizeConfig(config))
    assert.deepEqual(state.body.catalog.map((entry) => entry.name), ['docker_ps', 'read_file'])
    assert.equal(state.body.matchedCount, config.enabled === false ? 1 : 0)
    assert.deepEqual(state.body.warnings, [])

    // No configEditor in this host → persistence must fail honestly (409/500 JSON).
    const post = await request(route.handler, {
      method: 'POST',
      path: '/config',
      body: { enabled: true, mode: 'auto', rules: [], keep: [] },
    })
    assert.ok(post.status === 409 || post.status === 500)
    assert.equal(post.body.ok, false)
    assert.equal(typeof post.body.error, 'string')
    assert.equal('config' in post.body, false)

    // The handler refuses requests the Host did not admit (peer null or absent).
    for (const peer of [null, undefined]) {
      const forbidden = await request(route.handler, { method: 'GET', path: '/state', peer })
      assert.equal(forbidden.status, 403)
      assert.deepEqual(forbidden.body, { ok: false, error: 'forbidden' })
    }

    host.unload()
    assert.equal(host.routes.length, 0)
    for (const set of host.listeners.values()) assert.equal(set.size, 0)
    assert.equal(host.effects.length, 0)
  }
})

test('plugin POST /config persists through configEditor; a reapplied row serves the saved config and live catalog', async () => {
  const edits = []
  let stored = { enabled: false, mode: 'auto', rules: [], keep: [], note: 'keep me' }
  const configEditor = {
    async edit(entry, change) {
      const next = change({ ...stored })
      edits.push({ entry, next })
      stored = next
    },
  }
  const host = createHost({
    tools: [tool('docker_ps', 'Docker ps'), tool('read_file', 'Read a file')],
    configEditor,
  })
  host.addAgent('a1', [tool('docker_ps', 'Docker ps'), tool('read_file', 'Read a file')])
  apply(host.ctx, { enabled: false, mode: 'auto', rules: [], keep: [] })

  const before = await request(host.routes[0].handler, { method: 'GET', path: '/state' })
  assert.equal(before.status, 200)
  assert.deepEqual(before.body.config, { enabled: false, mode: 'auto', rules: [], keep: [] })
  assert.deepEqual(before.body.catalog.map((entry) => entry.name), ['docker_ps', 'read_file'])
  assert.deepEqual(before.body.warnings, [])

  const post = await request(host.routes[0].handler, {
    method: 'POST',
    path: '/config',
    body: {
      enabled: true,
      mode: 'proxy',
      rules: [{ match: ' docker_* ', summary: ' Docker tools ', mode: 'lazy' }],
      keep: [' docker_start '],
    },
  })
  assert.equal(post.status, 200)
  assert.deepEqual(post.body, {
    ok: true,
    config: {
      enabled: true,
      mode: 'proxy',
      rules: [{ match: 'docker_*', summary: 'Docker tools', mode: 'lazy' }],
      keep: ['docker_start'],
    },
  })
  assert.equal(edits.length, 1)
  assert.equal(edits[0].entry, host.ctx.fiber.entry)
  assert.deepEqual(stored, {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*', summary: 'Docker tools', mode: 'lazy' }],
    keep: ['docker_start'],
    note: 'keep me',
  })

  // The Host restarts the row after a configEditor edit; simulate that and re-read state.
  host.unload()
  apply(host.ctx, stored)
  assert.equal(host.routes.length, 1)
  assert.equal(host.sections.length, 1)
  const after = await request(host.routes[0].handler, { method: 'GET', path: '/state' })
  assert.equal(after.status, 200)
  assert.deepEqual(after.body.config, {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*', summary: 'Docker tools', mode: 'lazy' }],
    keep: ['docker_start'],
  })
  // The wrapped agent's unfiltered root still lists stowed tools alongside visible ones.
  assert.deepEqual(after.body.catalog.map((entry) => entry.name), ['docker_ps', 'read_file'])
  assert.equal(after.body.matchedCount, 1)
  assert.deepEqual(after.body.warnings, [])
  host.unload()
  assert.equal(host.routes.length, 0)
})

test('plugin POST /config reports a rejected configEditor write as 409 JSON without fake success', async () => {
  const host = createHost({
    tools: [tool('docker_ps', 'Docker ps')],
    configEditor: { async edit() { throw new Error('schema rejected the row') } },
  })
  host.addAgent('a1', [tool('docker_ps', 'Docker ps')])
  apply(host.ctx, { enabled: true, mode: 'auto', rules: [], keep: [] })

  const response = await request(host.routes[0].handler, {
    method: 'POST',
    path: '/config',
    body: { enabled: true, mode: 'auto', rules: [], keep: [] },
  })
  assert.equal(response.status, 409)
  assert.equal(response.body.ok, false)
  assert.match(response.body.error, /schema rejected the row/)
  assert.equal('config' in response.body, false)
  host.unload()
})

test('enabled config with rules keeps existing behavior; unload removes route, section, listeners and control tools', () => {
  const host = createHost({ tools: [tool('docker_ps', 'Docker ps'), tool('read_file', 'Read a file')] })
  const agent = host.addAgent('a1', [tool('read_file', 'Read a file')])
  apply(host.ctx, { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }] })

  assert.equal(host.routes.length, 1)
  assert.equal(host.sections.length, 1)
  assert.equal(host.sections[0].name, 'toolbox:catalog')
  assert.equal(host.sections[0].order, 3100)
  assert.equal(host.sections[0].interpolate, false)
  // 2 stow listeners + 3 from the disable-by-preset half (agent/created, agent/disposed, tools/change)
  assert.deepEqual([...host.listeners.keys()].sort(), ['agent/created', 'agent/disposed', 'session/event', 'system-prompt/assemble', 'tools/change'])
  assert.equal(host.effects.length, 12) // route + 4 disable effects + section + SDK filter + 4 stow listeners + release
  assert.equal(host.restrictionCount(agent), 1)
  assert.deepEqual(host.denied(agent), ['docker_ps'])
  assert.deepEqual(agent.registeredToolDefs.map((definition) => definition.name).sort(), ['toolbox_call', 'toolbox_open'])
  assert.equal(host.globalRegisterCalls, 0)
  // Control tools exist only on the wrapped agent's own layer, never the global registry.
  assert.ok(host.registered.every((definition) => definition.name !== 'toolbox_open' && definition.name !== 'toolbox_call'))

  host.unload()
  assert.equal(host.routes.length, 0)
  assert.equal(host.sections.length, 0)
  for (const set of host.listeners.values()) assert.equal(set.size, 0)
  assert.deepEqual(agent.registeredToolDefs, [])
  assert.equal(host.restrictionCount(agent), 0)
  assert.equal(host.effects.length, 0)
})

test('a throwing webServer.register only warns; mount and the toolbox still work', () => {
  const host = createHost({
    tools: [tool('docker_ps', 'Docker ps')],
    webServer: { register() { throw new Error('duplicate prefix') } },
  })
  host.addAgent('a1', [tool('docker_ps', 'Docker ps')])
  assert.doesNotThrow(() => apply(host.ctx, { enabled: true, mode: 'auto', rules: [{ match: 'docker_*' }] }))
  assert.equal(host.routes.length, 0)
  assert.ok(host.warnings.some((line) => /^toolbox: registering \/toolbox-api failed \(duplicate prefix\)/.test(line)))
  assert.equal(host.sections.length, 1)
  assert.equal(host.listeners.size, 5) // stow (created/disposed/tools+session+assemble) + disable half
  assert.equal(host.effects.length, 12)
  assert.doesNotThrow(() => host.unload())
})

test('a missing webServer or a throwing ctx.inject only warns and never breaks the rest of apply', async () => {
  const host = createHost({ tools: [tool('docker_ps', 'Docker ps')] })
  const originalGet = host.ctx.get
  host.ctx.get = (name) => (name === 'webServer' ? undefined : originalGet(name))
  delete host.services.webServer
  assert.doesNotThrow(() => apply(host.ctx, { enabled: true, mode: 'auto', rules: [{ match: 'docker_*' }] }))
  assert.equal(host.routes.length, 0)
  assert.ok(host.warnings.some((line) => /webServer service is unavailable/.test(line)))
  assert.equal(host.sections.length, 1)
  host.unload()

  // Fake/older context without ctx.inject: direct registration still works when webServer exists.
  const host2 = createHost({ tools: [tool('docker_ps', 'Docker ps')] })
  delete host2.ctx.inject
  assert.doesNotThrow(() => apply(host2.ctx, { enabled: true, rules: [] }))
  assert.equal(host2.routes.length, 1)
  const state = await request(host2.routes[0].handler, { method: 'GET', path: '/state' })
  assert.equal(state.status, 200)
  assert.deepEqual(state.body.catalog.map((entry) => entry.name), ['docker_ps'])
  host2.unload()
  assert.equal(host2.routes.length, 0)

  // A throwing inject is a warning too; the toolbox still registers its section/listeners.
  const host3 = createHost({ tools: [tool('docker_ps', 'Docker ps')] })
  host3.ctx.inject = () => { throw new Error('inject boom') }
  assert.doesNotThrow(() => apply(host3.ctx, { enabled: true, mode: 'auto', rules: [{ match: 'docker_*' }] }))
  assert.equal(host3.routes.length, 0)
  assert.ok(host3.warnings.some((line) => /could not register the toolbox HTTP API \(inject boom\)/.test(line)))
  assert.equal(host3.sections.length, 1)
  host3.unload()
})
