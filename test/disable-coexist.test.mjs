/**
 * Integration of the two halves in ONE `apply()`:
 *   - stow: rules [{ match: 'docker_*' }], keep ['docker_run'], mode 'proxy'
 *   - disable: standard preset hides docker_ps (initially), then read_file via API
 *
 * Fake-host boundary (see test/disable-host.mjs): `tools.restrict` runs in the
 * Agent scope, emits tools/change, and filters what the Agent INHERITS; the
 * toolbox root's `include` source is that live, restriction-filtered view, so
 * a restricted tool is absent from the root's unfiltered list as well. That
 * mirrors the real DSH ScopedLayers behaviour the toolbox relies on (the real
 * host is not loaded here). The assertions cover the plugin-visible contract:
 * restrictor invoked, model tool list, Stow catalog text, toolbox_open /
 * toolbox_call target lookup, hot update, new Agent, disposal and unload.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/plugin.js'
import { createDisableHost, requestRoute } from './disable-host.mjs'

const PRESETS = [
  { id: 'standard', name: 'Standard', description: 'Standard tools', tools: ['docker_ps', 'docker_info', 'docker_run'] },
  { id: 'minimal', name: 'Minimal', description: '', tools: ['docker_info'] },
]

const CONFIG = {
  enabled: true,
  mode: 'proxy',
  rules: [{ match: 'docker_*' }],
  keep: ['docker_run'],
  disableEnabled: true,
  disabled: { standard: ['docker_ps'] },
}

function sectionOf(h) {
  const section = h.sections.find((candidate) => candidate.name === 'toolbox:catalog')
  assert.ok(section, 'the stow catalog prompt section must be registered')
  return section
}

function ownTool(h, agent, name) {
  const definition = h.ownTools(agent).find((entry) => entry.name === name)
  assert.ok(definition, `agent ${agent.id} should own ${name}`)
  return definition
}

test('stow + disable coexist in one apply: the restricted tool is hidden from the model list, absent from the Stow catalog and not openable; hot update restores it', async () => {
  const h = createDisableHost({ tools: ['read_file'], presets: PRESETS, config: { ...CONFIG, disabled: { standard: ['docker_ps'] } } })
  const a = h.addAgent('a1', { presetId: 'standard' })
  apply(h.ctx, { ...CONFIG, disabled: { standard: ['docker_ps'] } })

  // One prefix route, both subsystems wired.
  assert.equal(h.routes.length, 1)
  assert.equal(h.routes[0].path, '/toolbox-api')
  assert.deepEqual([...h.listeners.keys()].sort(), ['agent/created', 'agent/disposed', 'tools/change'])
  assert.equal(h.effects.length, 10) // route + 4 disable effects + section + 3 stow listeners + stow release
  assert.ok(h.rootOf(a), 'stow must have wrapped the existing agent')
  assert.ok(h.sections.some((section) => section.name === 'toolbox:catalog'))

  // The restrictor was called with the preset bucket; docker_ps is restricted live.
  assert.ok(h.restrictCalls.some((call) => call.agent === a && call.deny.includes('docker_ps')))
  assert.deepEqual(h.denied(a), ['docker_ps'])
  // It no longer appears in the inherited layer for this Agent.
  assert.deepEqual(h.inheritedVisible(a).sort(), ['docker_info', 'docker_run', 'read_file'])
  // Model-facing list: stow hides docker_info/docker_ps, keep leaves docker_run, control tools on top.
  const visible = h.visible(a).sort()
  assert.deepEqual(visible, ['docker_run', 'read_file', 'toolbox_call', 'toolbox_open'])
  assert.ok(!visible.includes('docker_ps'))
  assert.ok(!visible.includes('docker_info'))

  // The root's unfiltered view also lost the restricted tool (so it cannot be catalogued/opened).
  const root = h.rootOf(a)
  const unfiltered = root.getAllUnfiltered(a).map((definition) => definition.name).sort()
  assert.ok(!unfiltered.includes('docker_ps'))
  assert.ok(unfiltered.includes('docker_info'))
  assert.ok(unfiltered.includes('docker_run'))
  assert.ok(unfiltered.includes('read_file'))

  // Stow catalog lists the stowed, NOT-disabled tool only.
  const text = sectionOf(h).text({ scope: a })
  assert.match(text, /docker_info/)
  assert.doesNotMatch(text, /docker_ps/)
  assert.doesNotMatch(text, /read_file/)
  assert.doesNotMatch(text, /docker_run/) // kept visible → not stowed

  // toolbox_open / toolbox_call refuse the restricted tool, while stow still works for docker_info.
  const openTool = ownTool(h, a, 'toolbox_open')
  const callTool = ownTool(h, a, 'toolbox_call')
  await assert.rejects(() => openTool.execute({ name: 'docker_ps' }, { agent: a }), /Unknown tool/)
  await assert.rejects(() => callTool.execute({ tool: 'docker_ps', arguments: {} }, { agent: a }), /Unknown tool/)
  const docs = await openTool.execute({ name: 'docker_info' }, { agent: a })
  assert.match(docs, /Tool: docker_info/)
  assert.match(docs, /toolbox_call/)

  // ---- hot update through the disable API: swap the disabled tool ----------
  const route = h.routes[0]
  const post = await requestRoute(route.handler, {
    method: 'POST', path: '/disable/state', body: { presetId: 'standard', disabled: ['read_file'] },
  })
  assert.equal(post.status, 200)
  assert.deepEqual(post.body.warnings, [])
  assert.equal(post.body.enabled, true)
  assert.equal(post.body.presets.find((preset) => preset.id === 'standard').tools.find((entry) => entry.name === 'read_file').disabled, true)
  assert.equal(post.body.presets.find((preset) => preset.id === 'standard').tools.find((entry) => entry.name === 'docker_ps').disabled, false)

  // Live restriction replaced: docker_ps is allowed again (stow-hidden, catalogued); read_file is gone.
  assert.deepEqual(h.denied(a), ['read_file'])
  const afterVisible = h.visible(a).sort()
  assert.deepEqual(afterVisible, ['docker_run', 'toolbox_call', 'toolbox_open'])
  const afterText = sectionOf(h).text({ scope: a })
  assert.match(afterText, /docker_ps/) // stowed again (rule docker_*), so it is catalogued
  assert.match(afterText, /docker_info/)
  assert.doesNotMatch(afterText, /read_file/) // disabled → not in the inherited source at all
  const afterUnfiltered = h.rootOf(a).getAllUnfiltered(a).map((definition) => definition.name)
  assert.ok(!afterUnfiltered.includes('read_file'))
  assert.ok(afterUnfiltered.includes('docker_ps'))

  // docker_ps can be opened again (the restriction was lifted); read_file cannot (restricted).
  const docsAgain = await openTool.execute({ name: 'docker_ps' }, { agent: a })
  assert.match(docsAgain, /Tool: docker_ps/)
  await assert.rejects(() => openTool.execute({ name: 'read_file' }, { agent: a }), /Unknown tool/)
  await assert.rejects(() => callTool.execute({ tool: 'read_file', arguments: {} }, { agent: a }), /Unknown tool/)

  // Persistence RMW: only disabled changed; every stow field + disableEnabled kept.
  assert.deepEqual(h.stored(), { ...CONFIG, disabled: { standard: ['read_file'] } })

  // ---- a new Agent created after the hot update ---------------------------
  const b = h.addAgent('a2', { presetId: 'standard' })
  assert.doesNotThrow(() => h.emit('agent/created', { agent: b }))
  assert.deepEqual(h.denied(b), ['read_file'])
  assert.ok(h.rootOf(b))
  assert.ok(!h.visible(b).includes('read_file'))
  assert.deepEqual(h.visible(b).sort(), ['docker_run', 'toolbox_call', 'toolbox_open'])
  const textB = sectionOf(h).text({ scope: b })
  assert.match(textB, /docker_ps/)
  assert.match(textB, /docker_info/)
  assert.doesNotMatch(textB, /read_file/)

  // ---- disposing an Agent lifts its restriction & forgets the stow record --
  h.disposeAgent(a)
  assert.deepEqual(h.denied(a), [])
  await h.runMicrotasks()

  // ---- unload lifts everything: restrictions, route, section, listeners ----
  h.unload()
  assert.deepEqual(h.denied(b), [])
  await h.runMicrotasks()
  assert.deepEqual(h.denied(b), [])
  assert.equal(h.routes.length, 0)
  assert.equal(h.sections.length, 0)
  for (const set of h.listeners.values()) assert.equal(set.size, 0)
  assert.equal(h.effects.length, 0)
  // The kept root passes everything through again (stow + disable both lifted).
  const visibleAfterUnload = h.visible(b).sort()
  for (const name of ['docker_info', 'docker_ps', 'docker_run', 'read_file']) {
    assert.ok(visibleAfterUnload.includes(name), `after unload ${name} should be visible again, got ${visibleAfterUnload.join(',')}`)
  }
  // No restriction fiber was left behind on the disposed first agent either.
  assert.deepEqual(h.denied(a), [])
})

test('when disableEnabled is false the stow half alone controls visibility in the same apply (no restrictor calls)', () => {
  const config = { ...CONFIG, disableEnabled: false }
  const h = createDisableHost({ tools: ['read_file'], presets: PRESETS, config: { ...config } })
  const a = h.addAgent('a1', { presetId: 'standard' })
  apply(h.ctx, config)

  assert.equal(h.restrictCalls.length, 0)
  assert.deepEqual(h.denied(a), [])
  assert.deepEqual([...h.listeners.keys()].sort(), ['agent/created', 'agent/disposed', 'tools/change']) // stow only
  const visible = h.visible(a).sort()
  assert.deepEqual(visible, ['docker_run', 'read_file', 'toolbox_call', 'toolbox_open'])
  // docker_ps is stowed by the rule now (not restricted): catalogued and openable.
  const text = sectionOf(h).text({ scope: a })
  assert.match(text, /docker_ps/)
  assert.match(text, /docker_info/)
  const openTool = ownTool(h, a, 'toolbox_open')
  return openTool.execute({ name: 'docker_ps' }, { agent: a }).then((docs) => {
    assert.match(docs, /Tool: docker_ps/)
    h.unload()
    assert.equal(h.effects.length, 0)
  })
})
