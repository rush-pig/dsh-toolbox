/**
 * Unified one-list settings support (Host side):
 *  - GET /disable/state `buckets` = raw own in-memory deny buckets;
 *  - POST /config optional `disabled` map (validated, sanitized, written in the
 *    same configEditor edit as the stow fields, applied live after the save);
 *  - legacy legacy `/config` calls without `disabled` stay byte-compatible.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/plugin.js'
import { createToolboxApiRouter } from '../src/api.js'
import { HttpError } from '../src/http.js'
import { parseDisabledMap, parsePanelConfig, savePanelConfig } from '../src/panel-state.js'
import { createDisableHost, requestRoute } from './disable-host.mjs'

const STOW = {
  enabled: true,
  mode: 'proxy',
  rules: [{ match: 'docker_*' }],
  keep: ['docker_run'],
}

const PRESETS = [
  { id: 'standard', name: 'Standard', description: 'Standard tools', tools: ['docker_ps', 'docker_info', 'docker_run'] },
  { id: 'minimal', name: 'Minimal', description: '', tools: ['docker_ps', 'docker_info'] },
]

const STOW_STATE = {
  ok: true,
  config: { enabled: true, mode: 'auto', rules: [], keep: [] },
  catalog: [],
  matchedCount: 0,
  warnings: [],
}

/** A fake host with a stow+disable config, one standard Agent, and the plugin applied. */
function unifiedHost(config) {
  const h = createDisableHost({ tools: ['read_file'], presets: PRESETS, config: { ...config } })
  const a = h.addAgent('a1', { presetId: 'standard' })
  apply(h.ctx, { ...config })
  return { h, a, route: h.routes[0] }
}

function makeEditor(initial) {
  const edits = []
  let stored = initial
  const entry = { id: 'entry-1', options: { config: initial } }
  const ctx = {
    get: (name) => (name === 'configEditor'
      ? {
          async edit(target, change) {
            const next = change(stored === undefined ? undefined : { ...stored })
            edits.push({ entry: target, current: stored, next })
            stored = next
          },
        }
      : undefined),
    fiber: { entry },
  }
  return { ctx, edits, stored: () => stored }
}

// ---------------------------------------------------------------------------
// parseDisabledMap / parsePanelConfig
// ---------------------------------------------------------------------------

test('parseDisabledMap strictly validates values, trims/sanitizes, drops reserved/empty buckets and merges trimmed keys', () => {
  const input = {
    ' standard ': [' docker_ps ', 'docker_ps', '', '   ', 'run_code', 'docker_run'],
    '*': [' read_file '],
    minimal: ['run_code', '', '   '],
    empty: [],
  }
  const parsed = parseDisabledMap(input)
  assert.deepEqual(parsed, { standard: ['docker_ps', 'docker_run'], '*': ['read_file'] })
  assert.equal('minimal' in parsed, false) // sanitized empty → bucket is not persisted
  assert.equal('empty' in parsed, false)
  assert.deepEqual(Object.keys(parsed), ['standard', '*']) // object-key order = first insertion after trim
  // Fresh arrays: the caller's body is not mutated or shared.
  assert.equal(input[' standard '].length, 6)
  parsed.standard.push('mutated')
  assert.deepEqual(input[' standard '], [' docker_ps ', 'docker_ps', '', '   ', 'run_code', 'docker_run'])

  // Raw keys that trim to the same preset id are merged and de-duplicated.
  assert.deepEqual(
    parseDisabledMap({ ' standard ': ['docker_ps'], standard: ['docker_run', 'docker_ps'] }),
    { standard: ['docker_ps', 'docker_run'] },
  )
  // A JSON "__proto__" key stays an own data property, not a prototype mutation.
  const protoKeyed = parseDisabledMap(JSON.parse('{"__proto__":["x"]}'))
  assert.equal(Object.hasOwn(protoKeyed, '__proto__'), true)
  assert.deepEqual(Object.getOwnPropertyDescriptor(protoKeyed, '__proto__').value, ['x'])
  assert.equal(Object.getPrototypeOf(protoKeyed), Object.prototype)

  const rejects = (value, pattern) => {
    assert.throws(() => parseDisabledMap(value), (error) => {
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 400)
      assert.match(error.message, pattern)
      return true
    })
  }
  for (const value of [null, undefined, [], 'standard', 42, true]) {
    rejects(value, /body\.disabled must be a JSON object/)
  }
  for (const value of ['docker_ps', null, 42, true, {}]) {
    rejects({ standard: value }, /body\.disabled\["standard"\] must be an array of tool names/)
  }
  for (const item of [42, null, {}, ['x'], true]) {
    rejects({ standard: ['docker_ps', item] }, /body\.disabled\["standard"\] must contain strings only/)
  }
  rejects({ '': ['docker_ps'] }, /keys must be non-empty strings/)
  rejects({ '   ': ['docker_ps'] }, /keys must be non-empty strings/)
  rejects({ '\t': [] }, /keys must be non-empty strings/)
})

test('parsePanelConfig: optional disabled is returned cleaned only when supplied; legacy bodies keep their old shape', () => {
  const base = {
    enabled: true,
    mode: ' proxy ',
    rules: [{ match: ' docker_* ', summary: ' Docker ', mode: 'lazy' }, { match: 'docker_info', summary: null, mode: '' }],
    keep: [' docker_run ', '  '],
  }
  const legacy = parsePanelConfig(JSON.parse(JSON.stringify(base)))
  const expectedLegacy = {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*', summary: 'Docker', mode: 'lazy' }, { match: 'docker_info' }],
    keep: ['docker_run'],
  }
  assert.deepEqual(legacy, expectedLegacy)
  assert.equal('disabled' in legacy, false)
  // `disabled: undefined` is the same as absent for direct callers.
  assert.equal('disabled' in parsePanelConfig({ ...base, disabled: undefined }), false)

  const unified = parsePanelConfig({
    ...base,
    disabled: { standard: [' read_file ', 'run_code', 'read_file', ''], '*': ['docker_run'], empty: ['run_code'] },
  })
  assert.deepEqual(unified, {
    ...expectedLegacy,
    disabled: { standard: ['read_file'], '*': ['docker_run'] },
  })
  assert.equal('empty' in unified.disabled, false)
  // An explicitly empty map is kept as `{}` (it clears the persisted table).
  assert.deepEqual(parsePanelConfig({ ...base, disabled: {} }).disabled, {})

  for (const disabled of [null, [], 'x', { standard: 'docker_ps' }, { standard: ['docker_ps', 42] }, { '': ['x'] }]) {
    assert.throws(() => parsePanelConfig({ ...base, disabled }), (error) => {
      assert.ok(error instanceof HttpError)
      assert.equal(error.status, 400)
      assert.match(error.message, /disabled/)
      return true
    })
  }
  // Existing fields are still validated first.
  assert.throws(() => parsePanelConfig({ ...base, enabled: 'yes', disabled: [] }), /body\.enabled must be a boolean/)
})

// ---------------------------------------------------------------------------
// Router: POST /config with the optional disabled map
// ---------------------------------------------------------------------------

test('POST /config accepts the optional disabled map, returns it cleaned, and keeps the legacy response/behaviour when absent', async () => {
  const saved = []
  const handler = createToolboxApiRouter({
    buildState: () => STOW_STATE,
    saveConfig: async (next) => { saved.push(next) },
  })
  const stowBody = { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*', summary: 'Docker' }], keep: ['docker_run'] }

  // Legacy call: response has exactly the old { ok, config:{enabled,mode,rules,keep} } shape.
  const legacy = await requestRoute(handler, { method: 'POST', path: '/config', body: stowBody })
  assert.equal(legacy.status, 200)
  assert.deepEqual(legacy.body, { ok: true, config: stowBody })
  assert.equal('disabled' in legacy.body.config, false)
  assert.deepEqual(saved[0], stowBody)
  assert.equal('disabled' in saved[0], false)

  // Unified call: the cleaned disabled map is part of the returned config and reaches the writer.
  const unified = await requestRoute(handler, {
    method: 'POST',
    path: '/config',
    body: {
      ...stowBody,
      disabled: { ' standard ': [' read_file ', 'read_file', 'run_code', ''], '*': [' docker_run '], empty: ['run_code', '  '] },
    },
  })
  assert.equal(unified.status, 200)
  const expectedConfig = { ...stowBody, disabled: { standard: ['read_file'], '*': ['docker_run'] } }
  assert.deepEqual(unified.body, { ok: true, config: expectedConfig })
  assert.deepEqual(saved[1], expectedConfig)
  assert.equal('empty' in saved[1].disabled, false)

  // Invalid disabled values are 400 and never reach the writer.
  for (const disabled of [null, [], 'x', 5, { standard: 'docker_ps' }, { standard: ['docker_ps', 42] }, { '': ['read_file'] }, { '   ': [] }]) {
    const response = await requestRoute(handler, { method: 'POST', path: '/config', body: { ...stowBody, disabled } })
    assert.equal(response.status, 400, JSON.stringify(disabled))
    assert.equal(response.body.ok, false)
    assert.match(response.body.error, /disabled/)
  }
  assert.equal(saved.length, 2)

  // The pre-existing required fields still fail exactly as before, disabled or not.
  for (const body of [
    { ...stowBody, enabled: 'yes', disabled: [] },
    { ...stowBody, mode: 'fast' },
    { ...stowBody, rules: 'x' },
    { ...stowBody, keep: 'x' },
    { enabled: true, mode: 'auto', rules: [] },
  ]) {
    const response = await requestRoute(handler, { method: 'POST', path: '/config', body })
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.ok, false)
  }
  assert.equal(saved.length, 2)

  // Non-JSON content-type is still rejected with 415 before any validation/write.
  const plain = await requestRoute(handler, {
    method: 'POST',
    path: '/config',
    body: { ...stowBody, disabled: { '*': ['read_file'] } },
    headers: { 'content-type': 'text/plain' },
  })
  assert.equal(plain.status, 415)
  assert.equal(saved.length, 2)

  // GET /state is untouched by the new optional field.
  const state = await requestRoute(handler, { method: 'GET', path: '/state' })
  assert.equal(state.status, 200)
  assert.deepEqual(state.body, STOW_STATE)
})

// ---------------------------------------------------------------------------
// savePanelConfig: one edit writes stow fields + disabled, keeps the rest
// ---------------------------------------------------------------------------

test('savePanelConfig writes the cleaned disabled map together with the stow fields, preserving disableEnabled and unknown fields', async () => {
  const initial = {
    enabled: false,
    mode: 'auto',
    rules: [],
    keep: [],
    disableEnabled: true,
    disabled: { standard: ['docker_ps'] },
    note: 'keep me',
    extra: { a: 1 },
  }
  const { ctx, edits } = makeEditor(initial)
  const unifiedConfig = {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*' }],
    keep: ['docker_run'],
    disabled: { standard: ['read_file'], '*': ['docker_run'] },
  }
  await savePanelConfig(ctx, unifiedConfig)
  assert.equal(edits.length, 1)
  assert.equal(edits[0].entry, ctx.fiber.entry)
  assert.deepEqual(edits[0].next, {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*' }],
    keep: ['docker_run'],
    disabled: { standard: ['read_file'], '*': ['docker_run'] },
    disableEnabled: true,
    note: 'keep me',
    extra: { a: 1 },
  })

  // disabled:{} clears the persisted table; disableEnabled:false stays false.
  const cleared = makeEditor({
    enabled: false, mode: 'auto', rules: [], keep: [], disableEnabled: false, disabled: { '*': ['read_file'] },
  })
  await savePanelConfig(cleared.ctx, { enabled: false, mode: 'auto', rules: [], keep: [], disabled: {} })
  assert.deepEqual(cleared.edits[0].next, {
    enabled: false, mode: 'auto', rules: [], keep: [], disabled: {}, disableEnabled: false,
  })

  // Legacy save without disabled preserves the current table and disableEnabled.
  const legacy = makeEditor({
    enabled: true, mode: 'proxy', rules: [], keep: [], disableEnabled: true, disabled: { standard: ['docker_ps'] }, note: 'n',
  })
  await savePanelConfig(legacy.ctx, { enabled: false, mode: 'auto', rules: [], keep: [] })
  assert.deepEqual(legacy.edits[0].next, {
    enabled: false, mode: 'auto', rules: [], keep: [], disableEnabled: true, disabled: { standard: ['docker_ps'] }, note: 'n',
  })

  // A row without disableEnabled does not get the volatile field invented by the save.
  const bare = makeEditor({ enabled: true, mode: 'auto', rules: [], keep: [] })
  await savePanelConfig(bare.ctx, { enabled: true, mode: 'auto', rules: [], keep: [], disabled: { '*': ['read_file'] } })
  assert.deepEqual(bare.edits[0].next, {
    enabled: true, mode: 'auto', rules: [], keep: [], disabled: { '*': ['read_file'] },
  })
  assert.equal('disableEnabled' in bare.edits[0].next, false)
})

// ---------------------------------------------------------------------------
// Plugin-level unified save
// ---------------------------------------------------------------------------

test('unified POST /config writes stow fields + disabled in one edit, returns the cleaned config, applies the table live and it survives a remount', async () => {
  const config = { ...STOW, disableEnabled: true, disabled: { standard: ['docker_ps'] }, note: 'keep me' }
  const { h, a, route } = unifiedHost(config)
  assert.deepEqual(h.denied(a), ['docker_ps'])

  const body = {
    enabled: true,
    mode: 'lazy',
    rules: [{ match: ' docker_* ', summary: ' Docker ' }],
    keep: [' docker_run ', '  '],
    disabled: {
      ' standard ': [' read_file ', 'read_file', '', 'run_code', 'docker_info'],
      '*': ['docker_run', 'docker_run'],
      empty: ['run_code', '  '],
      bad: [],
    },
  }
  const res = await requestRoute(route.handler, { method: 'POST', path: '/config', body })
  assert.equal(res.status, 200)
  const expectedConfig = {
    enabled: true,
    mode: 'lazy',
    rules: [{ match: 'docker_*', summary: 'Docker' }],
    keep: ['docker_run'],
    disabled: { standard: ['read_file', 'docker_info'], '*': ['docker_run'] },
  }
  assert.deepEqual(res.body, { ok: true, config: expectedConfig })

  // One configEditor edit for the whole row; disableEnabled + unknown fields ride along.
  assert.equal(h.edits.length, 1)
  assert.equal(h.edits[0].entry, h.ctx.fiber.entry)
  assert.deepEqual(h.stored(), {
    enabled: true,
    mode: 'lazy',
    rules: [{ match: 'docker_*', summary: 'Docker' }],
    keep: ['docker_run'],
    disableEnabled: true,
    disabled: { standard: ['read_file', 'docker_info'], '*': ['docker_run'] },
    note: 'keep me',
  })

  // Live without a remount: own bucket ∪ "*" denies read_file/docker_info/docker_run; docker_ps is allowed again.
  assert.deepEqual(h.denied(a).sort(), ['docker_info', 'docker_run', 'read_file'])
  assert.ok(!h.visible(a).includes('read_file'))
  assert.ok(!h.visible(a).includes('docker_info'))
  assert.ok(!h.visible(a).includes('docker_run'))
  assert.ok(!h.visible(a).includes('docker_ps')) // allowed again, but stowed by the docker_* rule

  // GET disable state: raw own buckets only (no inheritance expansion, empty buckets dropped).
  const doc = (await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })).body
  assert.deepEqual(doc.buckets, { standard: ['read_file', 'docker_info'], '*': ['docker_run'] })
  assert.equal(doc.enabled, true)
  const standard = doc.presets.find((preset) => preset.id === 'standard')
  assert.equal(standard.tools.find((entry) => entry.name === 'read_file').disabled, true)
  assert.equal(standard.tools.find((entry) => entry.name === 'docker_info').disabled, true)
  assert.equal(standard.tools.find((entry) => entry.name === 'docker_ps').disabled, false)
  const minimal = doc.presets.find((preset) => preset.id === 'minimal')
  assert.equal(minimal.tools.find((entry) => entry.name === 'docker_info').disabled, false) // "*" is docker_run only
  assert.equal(minimal.tools.find((entry) => entry.name === 'read_file').disabled, false) // read_file is not in "*" here
  assert.deepEqual(doc.fallback.disabled, ['docker_run'])
  assert.equal(doc.fallback.tools.find((entry) => entry.name === 'read_file').disabled, false)

  // Stow catalog reflects the live restriction: only docker_ps survives in the inherited source.
  const text = h.sections.find((section) => section.name === 'toolbox:catalog').text({ scope: a })
  assert.match(text, /docker_ps/)
  assert.doesNotMatch(text, /docker_info/)
  assert.doesNotMatch(text, /read_file/)
  assert.doesNotMatch(text, /docker_run/)

  // Simulate the real host restarting the row for the ordinary stow-field changes.
  h.unload()
  apply(h.ctx, h.stored())
  assert.equal(h.routes.length, 1)
  assert.equal(h.edits.length, 1) // a remount itself writes nothing
  assert.deepEqual(h.denied(a).sort(), ['docker_info', 'docker_run', 'read_file'])
  const afterRemount = (await requestRoute(h.routes[0].handler, { method: 'GET', path: '/disable/state' })).body
  assert.deepEqual(afterRemount.buckets, { standard: ['read_file', 'docker_info'], '*': ['docker_run'] })
  assert.equal(afterRemount.enabled, true)
  const textAfterRemount = h.sections.find((section) => section.name === 'toolbox:catalog').text({ scope: a })
  assert.match(textAfterRemount, /docker_ps/)
  assert.doesNotMatch(textAfterRemount, /docker_info/)

  h.unload()
  assert.deepEqual(h.denied(a), []) // unload lifts every restriction
})

test('legacy POST /config without disabled keeps its old response shape and leaves the persisted/live disabled table untouched', async () => {
  const config = { ...STOW, disableEnabled: true, disabled: { standard: ['docker_ps'] }, note: 'keep me' }
  const { h, a, route } = unifiedHost(config)
  const body = { enabled: true, mode: 'lazy', rules: [{ match: 'docker_*' }], keep: ['docker_run'] }

  const res = await requestRoute(route.handler, { method: 'POST', path: '/config', body })
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { ok: true, config: body })
  assert.equal('disabled' in res.body.config, false)
  assert.equal(h.edits.length, 1)
  assert.deepEqual(h.stored(), {
    enabled: true,
    mode: 'lazy',
    rules: [{ match: 'docker_*' }],
    keep: ['docker_run'],
    disableEnabled: true,
    disabled: { standard: ['docker_ps'] },
    note: 'keep me',
  })

  // The live table was not replaced: the same restriction remains.
  assert.deepEqual(h.denied(a), ['docker_ps'])
  const doc = (await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })).body
  assert.deepEqual(doc.buckets, { standard: ['docker_ps'] })

  // Remounting from the persisted config still carries the old disabled table.
  h.unload()
  apply(h.ctx, h.stored())
  assert.deepEqual(h.denied(a), ['docker_ps'])
  const remounted = (await requestRoute(h.routes[0].handler, { method: 'GET', path: '/disable/state' })).body
  assert.deepEqual(remounted.buckets, { standard: ['docker_ps'] })
  h.unload()
})

test('invalid disabled is 400 before any write; a rejected configEditor edit is 409 and does not apply the disabled table live', async () => {
  const config = { ...STOW, disableEnabled: true, disabled: { standard: ['docker_ps'] } }
  const { h, a, route } = unifiedHost(config)
  const base = { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }], keep: ['docker_run'] }
  const restrictCallsBefore = h.restrictCalls.length

  for (const disabled of [null, [], 'x', 5, { standard: 'docker_ps' }, { standard: [42] }, { '': ['read_file'] }, { '  ': [] }]) {
    const res = await requestRoute(route.handler, { method: 'POST', path: '/config', body: { ...base, disabled } })
    assert.equal(res.status, 400, JSON.stringify(disabled))
    assert.equal(res.body.ok, false)
    assert.match(res.body.error, /disabled/)
  }
  assert.equal((await requestRoute(route.handler, { method: 'POST', path: '/config', body: { ...base, enabled: 'yes', disabled: [] } })).status, 400)
  assert.equal(h.edits.length, 0)
  assert.equal(h.restrictCalls.length, restrictCallsBefore)
  assert.deepEqual(h.denied(a), ['docker_ps'])
  assert.deepEqual((await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })).body.buckets, { standard: ['docker_ps'] })

  // The editor rejects the unified write → 409, ok:false, no fake success, and NO live apply.
  h.setEditorError(new Error('schema rejected the row'))
  const failed = await requestRoute(route.handler, {
    method: 'POST', path: '/config', body: { ...base, disabled: { standard: ['read_file'] } },
  })
  assert.equal(failed.status, 409)
  assert.equal(failed.body.ok, false)
  assert.match(failed.body.error, /schema rejected the row/)
  assert.equal('config' in failed.body, false)
  assert.equal(h.edits.length, 0)
  assert.equal(h.restrictCalls.length, restrictCallsBefore)
  assert.deepEqual(h.denied(a), ['docker_ps'])
  assert.deepEqual((await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })).body.buckets, { standard: ['docker_ps'] })
  assert.deepEqual(h.stored(), { ...config })

  // Once the editor works, the same save succeeds and takes effect live.
  h.setEditorError(undefined)
  const ok = await requestRoute(route.handler, {
    method: 'POST', path: '/config', body: { ...base, disabled: { standard: ['read_file'] } },
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body.config.disabled, { standard: ['read_file'] })
  assert.deepEqual(h.denied(a), ['read_file'])
  assert.deepEqual(h.stored().disabled, { standard: ['read_file'] })
  h.unload()
})

test('unified save can clear buckets ({} written, restrictions lifted) and preserves an existing disableEnabled:false', async () => {
  // Clearing through sanitized-empty buckets.
  {
    const config = { ...STOW, disableEnabled: true, disabled: { standard: ['docker_ps'], '*': ['read_file'] } }
    const { h, a, route } = unifiedHost(config)
    assert.deepEqual(h.denied(a).sort(), ['docker_ps', 'read_file'])

    const body = {
      enabled: true,
      mode: 'proxy',
      rules: [{ match: 'docker_*' }],
      keep: ['docker_run'],
      disabled: { standard: ['run_code', '  '], '*': [] },
    }
    const res = await requestRoute(route.handler, { method: 'POST', path: '/config', body })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.config.disabled, {})
    assert.deepEqual(h.stored().disabled, {})
    assert.deepEqual(h.denied(a), [])

    const doc = (await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })).body
    assert.deepEqual(doc.buckets, {})
    assert.ok(doc.presets.find((preset) => preset.id === 'standard').tools.every((entry) => entry.disabled === false))
    assert.deepEqual(doc.fallback.disabled, [])
    // With nothing disabled the stow half is the only gate: read_file visible, docker_run kept, docker_* stowed & catalogued.
    assert.ok(h.visible(a).includes('read_file'))
    assert.ok(h.visible(a).includes('docker_run'))
    const text = h.sections.find((section) => section.name === 'toolbox:catalog').text({ scope: a })
    assert.match(text, /docker_ps/)
    assert.match(text, /docker_info/)
    h.unload()
  }

  // disableEnabled:false is not in the POST /config body contract: it must be preserved, not flipped.
  {
    const config = { ...STOW, disableEnabled: false, disabled: { standard: ['docker_ps'] } }
    const h = createDisableHost({ tools: ['read_file'], presets: PRESETS, config: { ...config } })
    const a = h.addAgent('a1', { presetId: 'standard' })
    apply(h.ctx, { ...config })
    assert.deepEqual(h.denied(a), [])
    const route = h.routes[0]

    const body = {
      enabled: true,
      mode: 'proxy',
      rules: [{ match: 'docker_*' }],
      keep: ['docker_run'],
      disabled: { standard: ['read_file'], '*': ['docker_info'] },
    }
    const res = await requestRoute(route.handler, { method: 'POST', path: '/config', body })
    assert.equal(res.status, 200)
    assert.equal('disableEnabled' in res.body.config, false)
    assert.equal(h.stored().disableEnabled, false)
    assert.deepEqual(h.stored().disabled, { standard: ['read_file'], '*': ['docker_info'] })
    const doc = (await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })).body
    assert.equal(doc.enabled, false)
    assert.deepEqual(doc.buckets, { standard: ['read_file'], '*': ['docker_info'] })
    assert.deepEqual(h.denied(a), []) // master switch still off → nothing applied
    assert.equal(h.restrictCalls.length, 0)
    h.unload()
  }
})

test('a save that restarts the row inside configEditor.edit does not re-apply (and leak) the retired instance\'s table', async () => {
  const config = { ...STOW, disableEnabled: true, disabled: { standard: ['docker_ps'] } }
  const { h, a, route } = unifiedHost(config)

  // Simulate the real host for an ordinary-field change: the Loader restarts
  // the row (dispose old effects + apply again with the persisted config)
  // BEFORE configEditor.edit resolves back to the POST /config handler.
  const editorService = h.services.configEditor
  const originalEdit = editorService.edit.bind(editorService)
  let restarts = 0
  editorService.edit = async (entry, change) => {
    await originalEdit(entry, change)
    h.unload()
    apply(h.ctx, h.stored())
    restarts += 1
  }
  const write = (disabled) => requestRoute(route.handler, {
    method: 'POST',
    path: '/config',
    body: { enabled: true, mode: 'lazy', rules: [{ match: 'docker_*' }], keep: ['docker_run'], disabled },
  })

  const first = await write({ standard: ['read_file'] })
  assert.equal(first.status, 200)
  assert.equal(restarts, 1)
  assert.equal(h.routes.length, 1) // the new instance registered its own route on the same ctx
  assert.deepEqual(h.denied(a), ['read_file'])
  // Exactly one restriction per instance: the initial mount (docker_ps) and the
  // restarted instance's warmup (read_file). A retired-instance re-apply would add a third.
  assert.equal(h.restrictCalls.length, 2)
  assert.deepEqual(h.restrictCalls.map((call) => call.deny), [['docker_ps'], ['read_file']])

  // The next save goes through the NEW instance's route. If the retired
  // instance had leaked its read_file fiber above, it would still be denied here.
  const newRoute = h.routes[0]
  assert.notEqual(newRoute, route)
  const second = await requestRoute(newRoute.handler, {
    method: 'POST',
    path: '/config',
    body: { enabled: true, mode: 'lazy', rules: [{ match: 'docker_*' }], keep: ['docker_run'], disabled: { standard: ['docker_run'] } },
  })
  assert.equal(second.status, 200)
  assert.equal(restarts, 2)
  assert.deepEqual(h.denied(a), ['docker_run'])
  // Still one restriction fiber per live instance (initial, first restart, second restart).
  assert.equal(h.restrictCalls.length, 3)
  assert.deepEqual(h.restrictCalls.map((call) => call.deny), [['docker_ps'], ['read_file'], ['docker_run']])
  assert.equal(h.edits.length, 2)
  const doc = (await requestRoute(h.routes[0].handler, { method: 'GET', path: '/disable/state' })).body
  assert.deepEqual(doc.buckets, { standard: ['docker_run'] })
  h.unload()
  assert.deepEqual(h.denied(a), [])
})

// ---------------------------------------------------------------------------
// GET buckets
// ---------------------------------------------------------------------------

test('GET disable/state buckets are the raw own in-memory buckets: no "*" inheritance expansion, stale names kept, sanitized', async () => {
  const config = {
    enabled: false,
    mode: 'auto',
    rules: [],
    keep: [],
    disableEnabled: true,
    disabled: {
      standard: ['docker_ps', 'ghost_tool'],
      '*': [' read_file ', 'run_code', 'read_file', ''],
    },
  }
  const h = createDisableHost({ tools: ['read_file'], presets: PRESETS, config: { ...config } })
  const a = h.addAgent('a1', { presetId: 'standard' })
  apply(h.ctx, { ...config })
  const route = h.routes[0]

  const doc = (await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })).body
  assert.deepEqual(doc.buckets, { standard: ['docker_ps', 'ghost_tool'], '*': ['read_file'] })
  assert.equal('minimal' in doc.buckets, false) // "*" is never expanded into per-preset buckets
  assert.deepEqual(doc.buckets['*'], ['read_file']) // sanitized: trim/dedupe/drop empty/drop run_code

  // Catalog `disabled` flags keep their old meaning: membership in that preset's
  // OWN bucket only (the "*" inheritance is shown by fallback.disabled/buckets,
  // and is what the actual restrictor unions — see h.denied below).
  const minimal = doc.presets.find((preset) => preset.id === 'minimal')
  assert.equal(minimal.tools.find((entry) => entry.name === 'docker_ps').disabled, false)
  assert.equal(minimal.tools.find((entry) => entry.name === 'read_file').disabled, false) // not in minimal's own bucket
  const standard = doc.presets.find((preset) => preset.id === 'standard')
  assert.equal(standard.tools.find((entry) => entry.name === 'docker_ps').disabled, true)
  assert.equal(standard.tools.find((entry) => entry.name === 'read_file').disabled, false) // read_file is only in "*"

  // docker_ps/read_file are restricted; the stale ghost_tool stays in the raw bucket (no data loss).
  assert.deepEqual(h.denied(a).sort(), ['docker_ps', 'read_file'])
  assert.deepEqual(h.stored().disabled, config.disabled) // GET/apply writes nothing

  // POST /disable/state also answers with the raw buckets.
  const post = await requestRoute(route.handler, {
    method: 'POST', path: '/disable/state', body: { presetId: 'standard', disabled: ['docker_run'] },
  })
  assert.equal(post.status, 200)
  assert.deepEqual(post.body.buckets, { standard: ['docker_run'], '*': ['read_file'] })
  assert.deepEqual(h.denied(a).sort(), ['docker_run', 'read_file'])
  h.unload()
})
