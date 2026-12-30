import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/plugin.js'
import { MAX_BODY_BYTES } from '../src/api.js'
import { createDisableHost, requestRoute } from './disable-host.mjs'

const STOW_INACTIVE_CONFIGS = [
  { enabled: false, mode: 'auto', rules: [{ match: 'docker_*' }], keep: [], note: 'keep me' },
  { enabled: true, mode: 'auto', rules: [], keep: [], note: 'keep me' },
  { enabled: true, mode: 'proxy', rules: [], keep: ['read_file'], note: 'keep me' },
]

test('one /toolbox-api prefix; the disable API and restrictor work while stow is disabled or has no rules', async () => {
  for (const config of STOW_INACTIVE_CONFIGS) {
    const h = createDisableHost({ tools: ['read_file'], config: { ...config } })
    const a = h.addAgent('a1', { presetId: 'standard' })
    apply(h.ctx, { ...config })

    // Exactly ONE prefix route for the whole row — no /tool-disable-api.
    assert.equal(h.routes.length, 1)
    assert.equal(h.routes[0].path, '/toolbox-api')
    assert.equal(h.routes[0].kind, 'prefix')
    assert.equal(h.routes[0].auth, 'required')
    assert.ok(h.routes.every((route) => route.path !== '/tool-disable-api'))

    // Stow stays inactive, but the disable half (default disableEnabled: true)
    // registers its listeners and unload effect. 5 effects = route + 3 listeners
    // + disable unload; stow's section/section-listener/release are absent.
    assert.equal(h.sections.length, 0)
    assert.equal(h.rootOf(a), undefined)
    assert.deepEqual([...h.listeners.keys()].sort(), ['agent/created', 'agent/disposed', 'tools/change'])
    assert.equal(h.effects.length, 5)

    const route = h.routes[0]
    const get = await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })
    assert.equal(get.status, 200)
    const doc = get.body
    assert.equal(doc.ok, true)
    assert.equal(doc.enabled, true) // schema default, even though apply() was called with no disableEnabled
    assert.deepEqual(Object.keys(doc), ['ok', 'enabled', 'buckets', 'presets', 'fallback', 'warnings'])
    assert.deepEqual(doc.buckets, {}) // raw own buckets: empty before any disable edit
    assert.deepEqual(doc.presets.map((preset) => preset.id), ['standard', 'minimal'])
    assert.equal(doc.presets[0].name, 'Standard')
    assert.equal(doc.presets[0].description, 'Standard tools')
    assert.deepEqual(doc.presets[0].tools.map((entry) => entry.name), ['docker_ps', 'docker_run', 'read_file'])
    const dockerPs = doc.presets[0].tools.find((entry) => entry.name === 'docker_ps')
    assert.equal(dockerPs.description, 'docker_ps tool')
    assert.equal(dockerPs.disabled, false)
    assert.equal(dockerPs.chars, JSON.stringify({
      name: 'docker_ps', description: 'docker_ps tool', parameters: { type: 'object', properties: {} },
    }).length)
    assert.ok(doc.presets[0].tools.every((entry) => typeof entry.chars === 'number' && entry.chars > 0 && typeof entry.disabled === 'boolean'))
    assert.deepEqual(doc.fallback.tools.map((entry) => entry.name), ['read_file'])
    assert.equal(doc.fallback.tools[0].disabled, false)
    assert.deepEqual(doc.fallback.disabled, [])
    assert.deepEqual(doc.warnings, [])
    assert.equal(h.leases.length, 0) // every preset scope lease was released

    const post = await requestRoute(route.handler, {
      method: 'POST',
      path: '/disable/state',
      body: { presetId: 'standard', disabled: ['docker_ps'] },
    })
    assert.equal(post.status, 200)
    assert.equal(post.body.ok, true)
    assert.equal(post.body.enabled, true)
    assert.equal(post.body.presets[0].tools.find((entry) => entry.name === 'docker_ps').disabled, true)
    assert.equal(post.body.presets[0].tools.find((entry) => entry.name === 'docker_run').disabled, false)
    // The POST answer is the same document shape, including the raw own buckets.
    assert.deepEqual(post.body.buckets, { standard: ['docker_ps'] })
    assert.deepEqual(post.body.warnings, [])

    // Live: restricted in the Agent scope (model tool list hides it).
    assert.deepEqual(h.denied(a), ['docker_ps'])
    assert.equal(h.restrictCalls.length, 1)
    assert.deepEqual(h.restrictCalls[0].deny, ['docker_ps'])
    assert.ok(!h.visible(a).includes('docker_ps'))
    assert.ok(h.visible(a).includes('docker_run'))
    assert.ok(h.visible(a).includes('read_file'))

    // Persisted RMW: only disabled (+ missing disableEnabled) changed.
    assert.equal(h.edits.length, 1)
    assert.deepEqual(h.stored(), {
      ...config,
      disableEnabled: true,
      disabled: { standard: ['docker_ps'] },
    })

    const after = await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })
    assert.equal(after.status, 200)
    assert.equal(after.body.presets[0].tools.find((entry) => entry.name === 'docker_ps').disabled, true)

    h.unload()
    assert.deepEqual(h.denied(a), []) // unload lifts every restriction
    assert.equal(h.routes.length, 0)
    assert.equal(h.sections.length, 0)
    for (const set of h.listeners.values()) assert.equal(set.size, 0)
    assert.equal(h.effects.length, 0)
  }
})

test('disableEnabled:false at mount applies nothing and registers no disable listeners, but reads/writes the kept table through the API', async () => {
  const config = {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*' }],
    keep: [],
    disableEnabled: false,
    disabled: { '*': ['read_file'] },
    note: 'keep me',
  }
  const h = createDisableHost({
    config: { ...config },
    presets: [
      { id: 'standard', name: 'Standard', description: 'Standard tools', tools: ['docker_ps', 'docker_info', 'docker_run'] },
      { id: 'minimal', name: 'Minimal', description: '', tools: [] },
    ],
  })
  const a = h.addAgent('a1', { presetId: 'standard' })
  apply(h.ctx, config)

  // No warmup restriction, no agent/created|disposed|tools/change listeners,
  // no disable unload effect: only stow is wired.
  assert.equal(h.restrictCalls.length, 0)
  assert.deepEqual(h.denied(a), [])
  assert.deepEqual([...h.listeners.keys()].sort(), ['agent/created', 'agent/disposed', 'session/event', 'system-prompt/assemble', 'tools/change'])
  assert.equal(h.effects.length, 8) // route + section + SDK filter + 4 stow listeners (incl. tools/change + session/event) + stow release
  assert.equal(h.restrictionCount(a), 1) // stow applied its own restriction
  // Stow works; the retained disabled table is NOT applied because the master switch is off.
  assert.ok(!h.visible(a).includes('docker_ps'))
  assert.ok(h.visible(a).includes('read_file'))
  assert.ok(!h.visible(a).includes('docker_run')) // hidden by stow rules (keep is [])

  const route = h.routes[0]
  const get = await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })
  assert.equal(get.status, 200)
  assert.equal(get.body.enabled, false) // read-only live state of the master switch
  assert.deepEqual(get.body.fallback.disabled, ['read_file'])
  assert.equal(get.body.fallback.tools.find((entry) => entry.name === 'read_file').disabled, true)
  assert.equal(get.body.presets.find((preset) => preset.id === 'standard').tools.find((entry) => entry.name === 'docker_ps').disabled, false)

  const post = await requestRoute(route.handler, {
    method: 'POST',
    path: '/disable/state',
    body: { presetId: '*', disabled: ['read_file', 'docker_ps'] },
  })
  assert.equal(post.status, 200)
  assert.equal(post.body.ok, true)
  assert.equal(post.body.enabled, false)
  assert.deepEqual(post.body.fallback.disabled, ['read_file', 'docker_ps'])
  assert.equal(post.body.fallback.tools.find((entry) => entry.name === 'read_file').disabled, true)
  // The write succeeded and persisted, but still nothing was restricted live.
  assert.equal(h.restrictCalls.length, 0)
  assert.deepEqual(h.denied(a), [])
  assert.ok(h.visible(a).includes('read_file'))
  assert.equal(h.stored().disabled['*'].join(','), 'read_file,docker_ps')
  assert.equal(h.stored().disableEnabled, false)
  assert.equal(h.stored().enabled, true) // stow's enabled was NOT overwritten
  assert.equal(h.stored().mode, 'proxy')
  assert.deepEqual(h.stored().rules, [{ match: 'docker_*' }])
  assert.equal(h.stored().note, 'keep me')

  h.unload()
  assert.equal(h.effects.length, 0)
  assert.equal(h.routes.length, 0)
})

test('the plugin wrapper rejects requests without an admitted peer (403) and the disable POST keeps 415/400/413', async () => {
  const config = { enabled: false, mode: 'auto', rules: [], keep: [] }
  const h = createDisableHost({ config: { ...config } })
  const a = h.addAgent('a1')
  apply(h.ctx, config)
  const route = h.routes[0]

  for (const peer of [null, undefined]) {
    for (const [method, path, body] of [
      ['GET', '/disable/state', undefined],
      ['POST', '/disable/state', { presetId: null, disabled: [] }],
      ['GET', '/state', undefined],
      ['POST', '/config', { enabled: true, mode: 'auto', rules: [], keep: [] }],
    ]) {
      const res = await requestRoute(route.handler, { method, path, body, peer })
      assert.equal(res.status, 403, `${method} ${path} peer=${String(peer)}`)
      assert.deepEqual(res.body, { ok: false, error: 'forbidden' })
    }
  }
  assert.equal(h.edits.length, 0)

  const plain = await requestRoute(route.handler, {
    method: 'POST', path: '/disable/state', body: { presetId: null, disabled: [] }, headers: { 'content-type': 'text/plain' },
  })
  assert.equal(plain.status, 415)
  assert.equal(plain.body.ok, false)

  const bad = await requestRoute(route.handler, { method: 'POST', path: '/disable/state', body: { presetId: 7, disabled: [] } })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.ok, false)

  const big = await requestRoute(route.handler, {
    method: 'POST', path: '/disable/state', body: 'x'.repeat(MAX_BODY_BYTES + 1), headers: { 'content-type': 'application/json' },
  })
  assert.equal(big.status, 413)
  assert.equal(h.edits.length, 0)
  assert.deepEqual(h.denied(a), [])

  // A valid POST without presetId targets the "*" fallback bucket.
  const ok = await requestRoute(route.handler, { method: 'POST', path: '/disable/state', body: { disabled: ['read_file'] } })
  assert.equal(ok.status, 200)
  assert.deepEqual(h.stored().disabled, { '*': ['read_file'] })
  assert.deepEqual(h.denied(a), ['read_file'])
  h.unload()
})

test('a failed persistence write is a 200 warning on the disable route: the live table changes, nothing rolls back', async () => {
  const config = { enabled: false, mode: 'auto', rules: [], keep: [] }
  const h = createDisableHost({ config: { ...config } })
  const a = h.addAgent('a1', { presetId: 'standard' })
  apply(h.ctx, config)
  const route = h.routes[0]

  h.setEditorError(new Error('disk full'))
  const res = await requestRoute(route.handler, {
    method: 'POST', path: '/disable/state', body: { presetId: 'standard', disabled: ['docker_ps'] },
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  const warning = res.body.warnings.find((line) => /persisting it through the config editor failed \(disk full\)/.test(line))
  assert.ok(warning !== undefined, JSON.stringify(res.body.warnings))
  assert.match(warning, /the change applies to the live agents of this host only/)
  assert.equal(res.body.presets.find((preset) => preset.id === 'standard').tools.find((entry) => entry.name === 'docker_ps').disabled, true)
  assert.deepEqual(h.denied(a), ['docker_ps']) // live restriction applied despite the write failure
  assert.equal(h.stored().disabled, undefined) // nothing was persisted
  assert.equal(h.edits.length, 0)

  // GET still shows the live edit: the failure did not roll the table back.
  const get = await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })
  assert.equal(get.status, 200)
  assert.equal(get.body.presets.find((preset) => preset.id === 'standard').tools.find((entry) => entry.name === 'docker_ps').disabled, true)
  assert.deepEqual(h.denied(a), ['docker_ps'])

  // Once the editor recovers, the next edit persists the whole in-memory table.
  h.setEditorError(undefined)
  const ok = await requestRoute(route.handler, {
    method: 'POST', path: '/disable/state', body: { presetId: 'standard', disabled: ['docker_ps', 'docker_run'] },
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body.warnings, [])
  assert.deepEqual(h.stored().disabled, { standard: ['docker_ps', 'docker_run'] })
  assert.deepEqual(h.denied(a).sort(), ['docker_ps', 'docker_run'])
  h.unload()
  assert.deepEqual(h.denied(a), [])
})

test('a host without configEditor still applies the disable edit live and reports the persistence failure as a warning', async () => {
  const config = { enabled: false, mode: 'auto', rules: [], keep: [] }
  const h = createDisableHost({ config: { ...config }, withEditor: false })
  const a = h.addAgent('a1')
  apply(h.ctx, config)
  const route = h.routes[0]

  const res = await requestRoute(route.handler, {
    method: 'POST', path: '/disable/state', body: { presetId: null, disabled: ['read_file'] },
  })
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, true)
  assert.ok(res.body.warnings.some((line) => /configEditor service is unavailable/.test(line)))
  assert.deepEqual(h.denied(a), ['read_file'])
  h.unload()
  assert.deepEqual(h.denied(a), [])
})

test('POST disabled edits replace the list, apply to each live Agent scope immediately, honor the "*" fallback and lift on an empty list', async () => {
  const config = { enabled: false, mode: 'auto', rules: [], keep: [], note: 'keep me' }
  const h = createDisableHost({ config: { ...config } })
  const a = h.addAgent('a1', { presetId: 'standard' })
  const b = h.addAgent('b1', { presetId: 'minimal' })
  apply(h.ctx, config)
  const route = h.routes[0]
  const post = (presetId, disabled) => requestRoute(route.handler, {
    method: 'POST', path: '/disable/state', body: { presetId, disabled },
  })

  let res = await post('standard', ['read_file'])
  assert.equal(res.status, 200)
  assert.deepEqual(h.denied(a), ['read_file'])
  assert.deepEqual(h.denied(b), [])
  assert.ok(!h.visible(a).includes('read_file'))
  assert.ok(h.visible(b).includes('read_file')) // per-Agent scope: standard's bucket does not touch minimal
  assert.deepEqual(h.stored().disabled, { standard: ['read_file'] })
  assert.equal(h.stored().note, 'keep me')

  res = await post('standard', ['read_file', 'docker_run'])
  assert.equal(res.status, 200)
  assert.deepEqual(h.denied(a).sort(), ['docker_run', 'read_file']) // replaced, not accumulated
  assert.ok(!h.visible(a).includes('docker_run'))
  assert.deepEqual(h.denied(b), [])

  res = await post('*', ['read_file'])
  assert.equal(res.status, 200)
  assert.deepEqual(h.denied(a).sort(), ['docker_run', 'read_file']) // own bucket ∪ fallback, de-duplicated
  assert.deepEqual(h.denied(b), ['read_file']) // the fallback is inherited by minimal
  assert.deepEqual(h.stored().disabled, { standard: ['read_file', 'docker_run'], '*': ['read_file'] })

  res = await post('standard', [])
  assert.equal(res.status, 200)
  assert.deepEqual(h.denied(a), ['read_file']) // only the fallback remains
  assert.deepEqual(h.denied(b), ['read_file'])
  assert.equal('standard' in h.stored().disabled, false) // empty list deletes the bucket
  assert.deepEqual(h.stored().disabled, { '*': ['read_file'] })

  res = await post(null, [])
  assert.equal(res.status, 200)
  assert.deepEqual(h.denied(a), [])
  assert.deepEqual(h.denied(b), [])
  assert.deepEqual(h.stored().disabled, {})
  await h.runMicrotasks()
  // tools/change echoes from lifting the restrictions did not re-restrict anyone.
  assert.deepEqual(h.denied(a), [])
  assert.deepEqual(h.denied(b), [])
  assert.equal(h.stored().enabled, false) // the stow switch was never touched
  assert.equal(h.stored().note, 'keep me')
  h.unload()
})

test('run_code is refused with a warning; unknown tool names are skipped without losing the known ones', async () => {
  const config = { enabled: false, mode: 'auto', rules: [], keep: [] }
  const h = createDisableHost({ config: { ...config } })
  const a = h.addAgent('a1')
  apply(h.ctx, config)
  const route = h.routes[0]

  const res = await requestRoute(route.handler, {
    method: 'POST',
    path: '/disable/state',
    body: { presetId: 'standard', disabled: [' docker_ps ', 'docker_ps', 'run_code', 'ghost_tool', 'docker_ps', ''] },
  })
  assert.equal(res.status, 200)
  assert.ok(res.body.warnings.some((line) => /ignored tool name\(s\) this plugin cannot hide: run_code/.test(line)), JSON.stringify(res.body.warnings))
  assert.ok(!res.body.warnings.some((line) => /ghost_tool/.test(line))) // unknown tools are the restrictor's warning, not an "ignored name"
  // Live: the known name is hidden, the unknown one is skipped, never fatal.
  assert.deepEqual(h.denied(a), ['docker_ps'])
  assert.ok(!h.visible(a).includes('docker_ps'))
  assert.ok(h.warnings.some((line) => /restricting 2 tool\(s\) in one call failed/.test(line)))
  assert.ok(h.warnings.some((line) => /the tool "ghost_tool" could not be denied/.test(line)))
  // Persisted list is sanitized: trimmed, de-duplicated, and without run_code.
  assert.deepEqual(h.stored().disabled, { standard: ['docker_ps', 'ghost_tool'] })
  assert.equal(h.stored().run_code, undefined)

  const get = await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })
  assert.equal(get.body.presets.find((preset) => preset.id === 'standard').tools.find((entry) => entry.name === 'docker_ps').disabled, true)
  assert.deepEqual(get.body.fallback.disabled, [])
  h.unload()
})

test('apply() unwraps volatile .get() references for disableEnabled/disabled; live ref changes reach the read-only state without a remount', async () => {
  const refs = { enabled: true, disabled: { standard: ['docker_ps'] } }
  const config = {
    enabled: false,
    mode: 'auto',
    rules: [],
    keep: [],
    disableEnabled: { get: () => refs.enabled },
    disabled: { get: () => refs.disabled },
  }
  const h = createDisableHost({ config: {} })
  const a = h.addAgent('a1')
  apply(h.ctx, config)

  // The initial warmup read the dictionary through .get(), so docker_ps is restricted.
  assert.deepEqual(h.denied(a), ['docker_ps'])
  const route = h.routes[0]
  const get = await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })
  assert.equal(get.status, 200)
  assert.equal(get.body.enabled, true)
  assert.equal(get.body.presets.find((preset) => preset.id === 'standard').tools.find((entry) => entry.name === 'docker_ps').disabled, true)

  // A live volatile reference update is visible to the state endpoint (no remount needed).
  refs.enabled = false
  const after = await requestRoute(route.handler, { method: 'GET', path: '/disable/state' })
  assert.equal(after.body.enabled, false)
  assert.equal(after.body.presets.find((preset) => preset.id === 'standard').tools.find((entry) => entry.name === 'docker_ps').disabled, true) // table kept

  // POST re-applies with the live switch (now false → restriction lifted) and
  // persists the new table, filling disableEnabled only because the row lacks it.
  const post = await requestRoute(route.handler, {
    method: 'POST', path: '/disable/state', body: { presetId: 'standard', disabled: ['docker_run'] },
  })
  assert.equal(post.status, 200)
  assert.equal(post.body.ok, true)
  assert.equal(post.body.enabled, false)
  assert.deepEqual(post.body.warnings, [])
  assert.deepEqual(h.denied(a), [])
  assert.deepEqual(h.stored().disabled, { standard: ['docker_run'] })
  assert.equal(h.stored().disableEnabled, false)
  assert.equal(h.stored().enabled, undefined) // the stow field still was not touched
  h.unload()
})

test('GET /disable/state degrades with warnings when agentPresets or tools are missing', async () => {
  {
    const config = { enabled: false, mode: 'auto', rules: [], keep: [] }
    const h = createDisableHost({ config: { ...config }, withPresets: false })
    apply(h.ctx, config)
    const res = await requestRoute(h.routes[0].handler, { method: 'GET', path: '/disable/state' })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.deepEqual(res.body.presets, [])
    assert.ok(res.body.warnings.some((line) => /agentPresets service is unavailable; no preset is listed/.test(line)))
    assert.deepEqual(res.body.fallback.tools.map((entry) => entry.name), ['read_file'])
    assert.equal(typeof res.body.enabled, 'boolean')
    h.unload()
  }
  {
    const config = { enabled: false, mode: 'auto', rules: [], keep: [] }
    const h = createDisableHost({ config: { ...config }, withTools: false })
    apply(h.ctx, config)
    const res = await requestRoute(h.routes[0].handler, { method: 'GET', path: '/disable/state' })
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, true)
    assert.ok(res.body.warnings.some((line) => /tools service is unavailable; the fallback tool list is empty/.test(line)))
    assert.deepEqual(res.body.fallback.tools, [])
    assert.deepEqual(res.body.presets.map((preset) => preset.id), ['standard', 'minimal'])
    for (const preset of res.body.presets) assert.deepEqual(preset.tools, [])
    h.unload()
  }
})
