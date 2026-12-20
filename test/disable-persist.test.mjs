import test from 'node:test'
import assert from 'node:assert/strict'
import { createConfigWriter } from '../src/disable-persist.js'
import { savePanelConfig } from '../src/panel-state.js'

function makeEditor(initial, { failWith } = {}) {
  const edits = []
  let stored = initial
  const entry = { id: 'entry-1', options: { config: initial } }
  const editor = {
    async edit(target, change) {
      if (failWith !== undefined) throw failWith
      const next = change(stored === undefined ? undefined : { ...stored })
      edits.push({ entry: target, current: stored, next })
      stored = next
      entry.options.config = next
    },
  }
  const ctx = {
    get: (name) => (name === 'configEditor' ? editor : undefined),
    fiber: { entry },
  }
  return { ctx, edits, stored: () => stored }
}

test('createConfigWriter edits only disabled (+ missing disableEnabled) and preserves stow fields, unknown fields and other buckets', async () => {
  const current = {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*', summary: 'Docker', mode: 'lazy' }],
    keep: ['docker_start'],
    note: 'keep me',
    nested: { deep: [1, 2, 3] },
    disabled: { minimal: ['read_file'], standard: ['docker_run'] },
  }
  const { ctx, edits } = makeEditor(current)
  const write = createConfigWriter(ctx)
  // The subsystem hands over an already sanitized list; the writer stores a copy.
  const names = ['docker_ps', 'docker_run']
  await write('standard', names, true)
  names.push('mutated-after-write')

  assert.equal(edits.length, 1)
  assert.equal(edits[0].entry, ctx.fiber.entry)
  assert.deepEqual(edits[0].next, {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*', summary: 'Docker', mode: 'lazy' }],
    keep: ['docker_start'],
    note: 'keep me',
    nested: { deep: [1, 2, 3] },
    disableEnabled: true,
    disabled: { minimal: ['read_file'], standard: ['docker_ps', 'docker_run'] },
  })
  assert.notEqual(edits[0].next.disabled, current.disabled) // new dictionary, input untouched
  assert.deepEqual(current.disabled, { minimal: ['read_file'], standard: ['docker_run'] })
  assert.deepEqual(edits[0].next.keep, ['docker_start'])
  assert.equal(edits[0].next.enabled, true)
  assert.equal(edits[0].next.mode, 'proxy')
})

test('createConfigWriter never overwrites an explicit disableEnabled and never touches the stow enabled switch', async () => {
  // `enabled: false` is the STOW switch — a disable write must leave it false.
  const { ctx, edits } = makeEditor({ enabled: false, mode: 'auto', rules: [], keep: [], disableEnabled: false })
  const write = createConfigWriter(ctx)
  await write('*', ['read_file'], true)
  assert.equal(edits[0].next.enabled, false)
  assert.equal(edits[0].next.disableEnabled, false)
  assert.equal(edits[0].next.mode, 'auto')
  assert.deepEqual(edits[0].next.keep, [])
  assert.deepEqual(edits[0].next.disabled, { '*': ['read_file'] })

  const second = makeEditor({ enabled: false, disableEnabled: true })
  await createConfigWriter(second.ctx)('standard', ['docker_ps'], false)
  assert.equal(second.edits[0].next.enabled, false)
  assert.equal(second.edits[0].next.disableEnabled, true) // explicit true wins over the live arg
})

test('createConfigWriter removes a bucket on an empty list, keeps the rest, and creates the dictionary when absent', async () => {
  const { ctx, edits } = makeEditor({
    enabled: true, mode: 'auto', rules: [], keep: [],
    disableEnabled: true, disabled: { standard: ['docker_ps'], '*': ['read_file'] },
  })
  const write = createConfigWriter(ctx)
  await write('standard', [], true)
  assert.deepEqual(edits[0].next.disabled, { '*': ['read_file'] })
  assert.equal('standard' in edits[0].next.disabled, false)
  assert.equal(edits[0].next.disableEnabled, true)

  await write('*', [], true)
  assert.deepEqual(edits[1].next.disabled, {})
  assert.equal('*' in edits[1].next.disabled, false)
  assert.equal(edits[1].next.disableEnabled, true)

  // No `disabled` / `disableEnabled` yet, and a malformed dictionary: created fresh.
  const fresh = makeEditor({ enabled: true, mode: 'auto', rules: [], keep: [] })
  await createConfigWriter(fresh.ctx)('standard', ['docker_ps'], true)
  assert.deepEqual(fresh.edits[0].next.disabled, { standard: ['docker_ps'] })
  assert.equal(fresh.edits[0].next.disableEnabled, true)

  const malformed = makeEditor({ enabled: true, disabled: 'nope' })
  await createConfigWriter(malformed.ctx)('standard', ['docker_ps'], false)
  assert.deepEqual(malformed.edits[0].next.disabled, { standard: ['docker_ps'] })
  assert.equal(malformed.edits[0].next.disableEnabled, false)

  // No stored config at all (editor hands back undefined): still a valid RMW result.
  const empty = makeEditor(undefined)
  await createConfigWriter(empty.ctx)('*', ['read_file'], true)
  assert.deepEqual(empty.edits[0].next, { disabled: { '*': ['read_file'] }, disableEnabled: true })
})

test('createConfigWriter rejects with readable errors when it cannot write', async () => {
  await assert.rejects(
    createConfigWriter({ get: () => undefined, fiber: { entry: {} } })('standard', ['docker_ps'], true),
    /configEditor service is unavailable/,
  )
  await assert.rejects(
    createConfigWriter({ get: () => ({ edit() { throw new Error('must not edit') } }), fiber: {} })('standard', ['docker_ps'], true),
    /carries no Loader entry/,
  )
  await assert.rejects(
    createConfigWriter({ get: () => ({ edit: async () => { throw new Error('schema rejected the row') } }), fiber: { entry: {} } })('standard', ['docker_ps'], true),
    /schema rejected the row/,
  )
})

test('savePanelConfig keeps disableEnabled/disabled/unknown fields (stow save cannot wipe the disable half)', async () => {
  const initial = {
    enabled: false,
    mode: 'auto',
    rules: [],
    keep: [],
    disableEnabled: true,
    disabled: { standard: ['docker_ps'], '*': ['read_file'] },
    note: 'keep me',
    disableExtra: { version: 2 },
  }
  const { ctx, edits } = makeEditor(initial)
  await savePanelConfig(ctx, { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }], keep: ['docker_start'] })
  assert.equal(edits.length, 1)
  assert.deepEqual(edits[0].next, {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*' }],
    keep: ['docker_start'],
    disableEnabled: true,
    disabled: { standard: ['docker_ps'], '*': ['read_file'] },
    note: 'keep me',
    disableExtra: { version: 2 },
  })

  // A savePanelConfig that itself keeps the disable fields still leaves them alone.
  const { ctx: ctx2, edits: edits2 } = makeEditor({
    enabled: true, mode: 'auto', rules: [], keep: [], disableEnabled: false, disabled: { standard: ['docker_ps'] },
  })
  await savePanelConfig(ctx2, { enabled: false, mode: 'lazy', rules: [], keep: ['x'] })
  assert.deepEqual(edits2[0].next, {
    enabled: false, mode: 'lazy', rules: [], keep: ['x'], disableEnabled: false, disabled: { standard: ['docker_ps'] },
  })
})

test('interleaved disable writes and stow config saves preserve each other', async () => {
  const { ctx, edits } = makeEditor({ enabled: false, mode: 'auto', rules: [], keep: [] })
  const write = createConfigWriter(ctx)

  await write('standard', ['docker_ps'], true) // fills disableEnabled: true, adds disabled
  await savePanelConfig(ctx, { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }], keep: [] })
  await write('*', ['read_file'], true)
  await write('standard', [], true)

  assert.deepEqual(edits.at(-1).next, {
    enabled: true,
    mode: 'proxy',
    rules: [{ match: 'docker_*' }],
    keep: [],
    disableEnabled: true,
    disabled: { '*': ['read_file'] },
  })
})
