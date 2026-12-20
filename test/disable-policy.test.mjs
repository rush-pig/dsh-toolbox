import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DisabledState,
  FALLBACK_KEY,
  RESERVED_TOOL,
  missingNames,
  sameNames,
  sanitizeDisabledMap,
  sanitizeToolList,
} from '../src/disable-state.js'
import { createRestrictor, presetIdOf } from '../src/disable-policy.js'
import { createDisableHost } from './disable-host.mjs'

// ---------------------------------------------------------------------------
// Pure deny-table helpers
// ---------------------------------------------------------------------------

test('sanitizeToolList trims, drops blanks/non-strings/duplicates and the reserved run_code, preserving order', () => {
  assert.equal(RESERVED_TOOL, 'run_code')
  assert.deepEqual(sanitizeToolList(undefined), [])
  assert.deepEqual(sanitizeToolList(null), [])
  assert.deepEqual(sanitizeToolList('docker_ps'), [])
  assert.deepEqual(sanitizeToolList({ 0: 'docker_ps' }), [])
  assert.deepEqual(
    sanitizeToolList([' docker_ps ', 'docker_ps', '', '   ', 42, null, ['x'], 'run_code', ' run_code ', 'docker_run', 'docker_ps', '__proto__']),
    ['docker_ps', 'docker_run', '__proto__'],
  )
  // Not the reserved transport by any other spelling → kept.
  assert.deepEqual(sanitizeToolList(['run_code2', 'Run_Code', 'run-code']), ['run_code2', 'Run_Code', 'run-code'])
})

test('sanitizeDisabledMap keeps non-empty buckets only and tolerates malformed input', () => {
  assert.equal(sanitizeDisabledMap(null).size, 0)
  assert.equal(sanitizeDisabledMap([]).size, 0)
  assert.equal(sanitizeDisabledMap('standard').size, 0)
  const map = sanitizeDisabledMap({
    standard: ['docker_ps', '', 'docker_ps', 'run_code'],
    empty: ['', '   ', 'run_code', 42],
    notArray: 'docker_ps',
    '*': [' read_file '],
    nullish: null,
  })
  assert.deepEqual([...map.keys()], ['standard', '*'])
  assert.deepEqual(map.get('standard'), ['docker_ps'])
  assert.deepEqual(map.get(FALLBACK_KEY), ['read_file'])
})

test('missingNames / sameNames compare name lists without order sensitivity', () => {
  assert.deepEqual(missingNames(['a', 'b', 'c'], ['b', 'd']), ['a', 'c'])
  assert.equal(sameNames(['a', 'b'], ['b', 'a']), true)
  assert.equal(sameNames(['a', 'b'], ['a']), false)
  assert.equal(sameNames(['a', 'a'], ['a', 'b']), false)
  assert.equal(sameNames(null, ['a']), false)
})

test('DisabledState sanitizes on init/set, removes empty buckets and returns defensive copies', () => {
  const state = new DisabledState()
  state.replaceAll({
    standard: [' docker_ps ', 'docker_ps', 'run_code', '', 'docker_run'],
    minimal: [],
    broken: 'not-an-array',
    '*': ['read_file', 'docker_ps'],
  })
  assert.deepEqual(state.keys().sort(), ['*', 'standard'])
  assert.deepEqual(state.namesFor('standard'), ['docker_ps', 'docker_run'])
  assert.deepEqual(state.namesFor('minimal'), [])
  assert.deepEqual(state.namesFor('missing'), [])
  assert.equal(state.hasName('standard', 'docker_ps'), true)
  assert.equal(state.hasName('standard', 'read_file'), false)
  assert.equal(state.hasName('*', 'read_file'), true)

  // namesFor returns fresh copies; mutating them cannot corrupt the table.
  const copy = state.namesFor('standard')
  copy.push('injected')
  assert.deepEqual(state.namesFor('standard'), ['docker_ps', 'docker_run'])

  // set() returns the sanitized list and drops the key for an empty result.
  assert.deepEqual(state.set('standard', [' docker_run ', 'docker_run', 'run_code', 7]), ['docker_run'])
  assert.deepEqual(state.keys().sort(), ['*', 'standard'])
  assert.deepEqual(state.set('standard', []), [])
  assert.equal(state.hasName('standard', 'docker_run'), false)
  assert.deepEqual(state.keys(), ['*'])
  assert.deepEqual(state.set('custom', [' x ', 'x', '']), ['x'])
  assert.deepEqual(state.namesFor('custom'), ['x'])
})

test('DisabledState.denyFor unions the preset bucket with the "*" fallback, de-duplicated, own names first', () => {
  const state = new DisabledState()
  state.replaceAll({
    standard: ['docker_ps', 'read_file', 'docker_run'],
    minimal: ['docker_run'],
    '*': ['read_file', 'web_search'],
  })
  assert.deepEqual(state.denyFor('standard'), ['docker_ps', 'read_file', 'docker_run', 'web_search'])
  assert.deepEqual(state.denyFor('minimal'), ['docker_run', 'read_file', 'web_search'])
  // A preset without its own entry still inherits everything from "*".
  assert.deepEqual(state.denyFor('unknown-preset'), ['read_file', 'web_search'])
  // No composed preset (undefined) / the "*" bucket itself only see the fallback.
  assert.deepEqual(state.denyFor(undefined), ['read_file', 'web_search'])
  assert.deepEqual(state.denyFor(FALLBACK_KEY), ['read_file', 'web_search'])
  // The fallback reaches presets that have their own entry too.
  assert.deepEqual(state.denyFor('minimal').filter((name) => name === 'web_search'), ['web_search'])
})

// ---------------------------------------------------------------------------
// Restrictor against a fake host that models Agent-scope tools.restrict
// ---------------------------------------------------------------------------

function makePolicy({ disabled = {}, enabled = true } = {}) {
  const h = createDisableHost()
  const state = new DisabledState()
  state.replaceAll(disabled)
  const warnings = []
  let on = enabled
  const restrictor = createRestrictor({
    state,
    getPresets: () => h.services.agentPresets,
    getAgents: () => h.services.agents,
    isEnabled: () => on,
    warn: (message) => warnings.push(message),
  })
  return { h, state, warnings, restrictor, setEnabled: (value) => { on = value } }
}

test('presetIdOf reads the composed preset lazily and fails safe', () => {
  const agent = { ctx: {} }
  assert.equal(presetIdOf(agent, () => ({ composedPreset: () => 'standard' })), 'standard')
  assert.equal(presetIdOf(agent, () => ({ composedPreset: () => '' })), undefined)
  assert.equal(presetIdOf(agent, () => ({ composedPreset: () => 42 })), undefined)
  assert.equal(presetIdOf(agent, () => ({ composedPreset: () => { throw new Error('boom') } })), undefined)
  assert.equal(presetIdOf(agent, () => ({})), undefined)
  assert.equal(presetIdOf(agent, () => undefined), undefined)
  assert.equal(presetIdOf(agent, () => { throw new Error('service boom') }), undefined)
  assert.equal(presetIdOf(undefined, () => ({ composedPreset: () => 'standard' })), undefined)
})

test('restrictor applies each preset bucket plus the fallback in the Agent scope, idempotently and without a tools/change loop', () => {
  const p = makePolicy({ disabled: { standard: ['docker_ps'], '*': ['read_file'] } })
  const a = p.h.addAgent('a1', { presetId: 'standard' })
  const b = p.h.addAgent('b1', { presetId: 'minimal' })
  // Same listener the plugin registers: re-apply on every tools/change echo.
  let listenerCalls = 0
  p.h.ctx.on('tools/change', () => {
    listenerCalls += 1
    if (!p.restrictor.isApplying()) p.restrictor.applyToAll()
  })
  assert.doesNotThrow(() => p.restrictor.applyToAll())
  assert.deepEqual(p.h.denied(a), ['docker_ps', 'read_file'])
  assert.deepEqual(p.h.denied(b), ['read_file']) // minimal's own docker_ps stays visible
  assert.deepEqual(p.h.inheritedVisible(a).sort(), ['docker_run'])
  assert.deepEqual(p.h.inheritedVisible(b).sort(), ['docker_ps'])
  assert.equal(p.h.restrictCalls.length, 2) // one bulk restrict per agent
  assert.equal(listenerCalls, 2) // the restrict echo was seen, but the depth guard skipped it
  assert.deepEqual(p.warnings, [])

  // Idempotent: an identical pass neither lifts nor re-registers.
  p.restrictor.applyToAll()
  p.restrictor.reapply()
  assert.equal(p.h.restrictCalls.length, 2)
  // An external tools/change echo also stays a no-op for a complete apply.
  p.h.emit('tools/change')
  assert.equal(p.h.restrictCalls.length, 2)
  assert.deepEqual(p.h.denied(a), ['docker_ps', 'read_file'])
  assert.deepEqual(p.warnings, [])
})

test('a stale injected tools service is tolerated and every other Agent still gets its restriction', () => {
  const p = makePolicy({ disabled: { standard: ['docker_ps'] } })
  const broken = p.h.addAgent('broken', { presetId: 'standard' })
  broken.ctx.inject = () => { throw new Error('inject boom') }
  const bare = p.h.addAgent('bare', { presetId: 'standard' })
  bare.ctx.inject = (_names, callback) => {
    callback({ tools: {} }) // no restrict()
    return { dispose() {} }
  }
  const good = p.h.addAgent('good', { presetId: 'standard' })
  assert.doesNotThrow(() => p.restrictor.applyToAll())
  assert.deepEqual(p.h.denied(good), ['docker_ps'])
  assert.ok(p.warnings.some((line) => /applying the deny list failed \(inject boom\)/.test(line)))
  assert.ok(p.warnings.some((line) => /exposes no restrict\(\); the deny list was not applied/.test(line)))
})

test('unknown tool names degrade to one-by-one denies: known names are hidden, the unknown one is reported, and retries stay bounded', async () => {
  const p = makePolicy({ disabled: { standard: ['docker_ps', 'ghost_tool'] } })
  const a = p.h.addAgent('a1', { presetId: 'standard' })

  p.restrictor.applyTo(a)
  // Bulk call is rejected for the unknown name, then docker_ps is denied alone.
  assert.deepEqual(p.h.denied(a), ['docker_ps'])
  assert.equal(p.h.restrictCalls.length, 1)
  assert.equal(p.h.restrictAttempts.length, 3) // bulk, docker_ps, ghost_tool
  assert.ok(p.warnings.some((line) => /restricting 2 tool\(s\) in one call failed \(.*unknown global tool.*ghost_tool/.test(line)))
  assert.ok(p.warnings.some((line) => /the tool "ghost_tool" could not be denied/.test(line)))

  // Wire the same re-apply listener: a tools/change echo retries a PARTIAL
  // apply, but only MAX_PARTIAL_RETRIES times (no endless lift/register loop).
  p.h.ctx.on('tools/change', () => {
    if (!p.restrictor.isApplying()) p.restrictor.applyToAll()
  })
  p.h.emit('tools/change')
  await p.h.runMicrotasks()
  const attemptsAfterRetries = p.h.restrictAttempts.length
  assert.ok(attemptsAfterRetries > 3, 'partial apply should have been retried')
  assert.ok(attemptsAfterRetries <= 12, `retries must be bounded, saw ${attemptsAfterRetries} attempts`)
  assert.deepEqual(p.h.denied(a), ['docker_ps'])

  const warningsAfterRetries = p.warnings.length
  p.h.emit('tools/change')
  await p.h.runMicrotasks()
  assert.equal(p.h.restrictAttempts.length, attemptsAfterRetries) // capped: no further retries
  assert.equal(p.warnings.length, warningsAfterRetries)
  assert.deepEqual(p.h.denied(a), ['docker_ps'])

  // Once the desired list changes, a new partial apply gets fresh retries.
  p.state.set('standard', ['docker_ps', 'ghost_tool', 'docker_run'])
  p.restrictor.reapply()
  await p.h.runMicrotasks()
  assert.deepEqual(p.h.denied(a), ['docker_ps', 'docker_run'])
})

test('isEnabled false lifts existing restrictions and prevents new ones; re-enabling re-applies the retained table', () => {
  const p = makePolicy({ disabled: { '*': ['read_file'] } })
  const a = p.h.addAgent('a1')
  p.restrictor.applyToAll()
  assert.deepEqual(p.h.denied(a), ['read_file'])
  assert.equal(p.h.restrictCalls.length, 1)

  p.setEnabled(false)
  p.restrictor.reapply()
  assert.deepEqual(p.h.denied(a), [])
  p.restrictor.applyTo(a)
  assert.deepEqual(p.h.denied(a), [])
  assert.equal(p.h.restrictCalls.length, 1)

  p.setEnabled(true)
  p.restrictor.reapply()
  assert.deepEqual(p.h.denied(a), ['read_file'])
  assert.equal(p.h.restrictCalls.length, 2)
  assert.deepEqual(p.warnings, [])
})

test('forget lifts one Agent; forgetAll lifts every owned restriction and the tools/change echoes do not re-restrict after unload', async () => {
  const p = makePolicy({ disabled: { standard: ['docker_ps'], '*': ['read_file'] } })
  const a = p.h.addAgent('a1')
  const b = p.h.addAgent('b1')
  p.restrictor.applyToAll()
  assert.deepEqual(p.h.denied(a), ['docker_ps', 'read_file'])
  assert.deepEqual(p.h.denied(b), ['docker_ps', 'read_file'])

  p.restrictor.forget(a)
  assert.deepEqual(p.h.denied(a), [])
  assert.deepEqual(p.h.denied(b), ['docker_ps', 'read_file'])
  assert.doesNotThrow(() => p.restrictor.forget(a))
  assert.doesNotThrow(() => p.restrictor.forget(null))
  await p.h.runMicrotasks()

  p.restrictor.applyTo(a)
  const callsBeforeUnload = p.h.restrictCalls.length
  p.h.ctx.on('tools/change', () => {
    if (!p.restrictor.isApplying()) p.restrictor.applyToAll()
  })
  p.restrictor.forgetAll()
  assert.deepEqual(p.h.denied(a), [])
  assert.deepEqual(p.h.denied(b), [])
  await p.h.runMicrotasks()
  // The dispose echoes reach the listener but the still-recorded complete
  // applies are an idempotent no-op, so nothing is left restricted after unload.
  assert.deepEqual(p.h.denied(a), [])
  assert.deepEqual(p.h.denied(b), [])
  assert.equal(p.h.restrictCalls.length, callsBeforeUnload)
})

test('missing preset/agent services fail open, and a missing preset only loses the preset bucket (the "*" fallback still applies)', () => {
  const h = createDisableHost()
  const state = new DisabledState()
  state.replaceAll({ standard: ['docker_run'], '*': ['read_file'] })
  const warnings = []
  const restrictor = createRestrictor({
    state,
    getPresets: () => { throw new Error('presets boom') },
    getAgents: () => { throw new Error('agents boom') },
    isEnabled: () => true,
    warn: (message) => warnings.push(message),
  })
  assert.doesNotThrow(() => restrictor.applyToAll()) // agents boom → empty list, no throw
  const agent = h.addAgent('a1', { presetId: 'standard' })
  restrictor.applyTo(agent)
  assert.deepEqual(h.denied(agent), ['read_file']) // no preset id → fallback only
  assert.doesNotThrow(() => restrictor.applyTo(null))
  assert.doesNotThrow(() => restrictor.applyTo(undefined))
  assert.doesNotThrow(() => restrictor.applyTo({}))
  assert.deepEqual(warnings, [])
})
