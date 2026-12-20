import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fieldOf, readSettings, rawEntryConfig } from '../src/disable-settings.js'

const here = dirname(fileURLToPath(import.meta.url))

// The host resolves @deepseek-ai/schemastery through its profile interception.
// Plain `node --test` does not, so for the schema assertion below we resolve
// that one bare specifier to a local extracted copy when one is available
// (override with DSH_SCHEMASTERY_PATH). When none exists the schema test skips;
// every other test here is dependency-free.
const schemasteryPath = [
  process.env.DSH_SCHEMASTERY_PATH,
  resolve(here, '../../.scratch/dsh-extract/node_modules/@deepseek-ai/schemastery/lib/index.mjs'),
].filter((candidate) => typeof candidate === 'string' && candidate.length > 0).find((candidate) => existsSync(candidate))

if (schemasteryPath !== undefined) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/schemastery') {
        return { url: pathToFileURL(schemasteryPath).href, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
  })
}

const volatile = (value) => ({ get: () => value })

test('Config schema: disableEnabled/disabled are volatile with defaults; stow fields stay ordinary', { skip: schemasteryPath === undefined ? 'no local @deepseek-ai/schemastery available for a dynamic import of src/config.js' : false }, async () => {
  const { Config } = await import('../src/config.js')

  const defaults = Config({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.mode, 'auto')
  assert.deepEqual(defaults.rules, [])
  assert.deepEqual(defaults.keep, [])
  // Volatile fields parse into references read with .get().
  assert.equal(typeof defaults.disableEnabled.get, 'function')
  assert.equal(defaults.disableEnabled.get(), true)
  assert.equal(typeof defaults.disabled.get, 'function')
  assert.deepEqual(defaults.disabled.get(), {})

  const parsed = Config({
    enabled: false,
    mode: 'proxy',
    rules: [{ match: 'docker_*' }],
    keep: ['docker_start'],
    disableEnabled: false,
    disabled: { standard: ['docker_ps'], '*': ['web_search'] },
  })
  assert.equal(parsed.enabled, false)
  assert.equal(parsed.mode, 'proxy')
  assert.deepEqual(parsed.keep, ['docker_start'])
  assert.equal(parsed.disableEnabled.get(), false)
  assert.deepEqual(parsed.disabled.get(), { standard: ['docker_ps'], '*': ['web_search'] })

  // Only the two disable fields are volatile: editing them must not remount
  // the row, while editing enabled/mode/rules/keep must.
  assert.equal(Config.dict.disableEnabled.meta.volatile, true)
  assert.equal(Config.dict.disabled.meta.volatile, true)
  for (const key of ['enabled', 'mode', 'rules', 'keep']) {
    assert.notEqual(Config.dict[key]?.meta?.volatile, true, `${key} must stay an ordinary field`)
  }

  // The disable half's master switch is its own field, not the stow `enabled`.
  const onlyStowOff = Config({ enabled: false })
  assert.equal(onlyStowOff.enabled, false)
  assert.equal(onlyStowOff.disableEnabled.get(), true)

  assert.throws(() => Config({ disableEnabled: 'yes' }), /disableEnabled/)
  assert.throws(() => Config({ disabled: { standard: 'docker_ps' } }), /disabled/)
  assert.throws(() => Config({ disabled: { standard: [1] } }), /disabled/)
})

test('fieldOf unwraps volatile references and tolerates throwing getters', () => {
  assert.equal(fieldOf(null, 'x'), undefined)
  assert.equal(fieldOf(undefined, 'x'), undefined)
  assert.equal(fieldOf({ x: 1 }, 'x'), 1)
  assert.equal(fieldOf({ x: volatile(false) }, 'x'), false)
  assert.equal(fieldOf({ x: volatile(undefined) }, 'x'), undefined)
  assert.equal(fieldOf({ get x() { throw new Error('getter boom') } }, 'x'), undefined)
  assert.equal(fieldOf({ x: { get() { throw new Error('ref boom') } } }, 'x'), undefined)
})

test('rawEntryConfig reads only a plain Loader entry config', () => {
  assert.equal(rawEntryConfig(undefined), undefined)
  assert.equal(rawEntryConfig({}), undefined)
  assert.deepEqual(rawEntryConfig({ fiber: { entry: { options: { config: { a: 1 } } } } }), { a: 1 })
  assert.equal(rawEntryConfig({ fiber: { entry: { options: { config: [] } } } }), undefined)
  assert.equal(rawEntryConfig({ fiber: { entry: { options: { get config() { throw new Error('boom') } } } } }), undefined)
})

test('readSettings unwraps volatile fields, defaults disableEnabled to true and tolerates malformed disabled', () => {
  const refs = readSettings({ disableEnabled: volatile(false), disabled: volatile({ standard: ['docker_ps'] }) }, {})
  assert.deepEqual(refs, { enabled: false, disabled: { standard: ['docker_ps'] } })

  // Only an explicit false turns it off; missing / malformed values fail open.
  assert.deepEqual(readSettings({ enabled: false, disabled: { a: ['x'] } }, {}), { enabled: true, disabled: { a: ['x'] } })
  assert.deepEqual(readSettings({ disableEnabled: undefined }, {}), { enabled: true, disabled: {} })
  assert.deepEqual(readSettings({ disableEnabled: 0 }, {}), { enabled: true, disabled: {} })
  assert.deepEqual(readSettings({ disableEnabled: null }, {}), { enabled: true, disabled: {} })
  assert.deepEqual(readSettings(undefined, undefined), { enabled: true, disabled: {} })
  assert.deepEqual(readSettings(volatile(false), {}), { enabled: true, disabled: {} })

  // disabled must be a plain dictionary; anything else reads as {}.
  for (const bad of [null, undefined, [], 'standard', 42, volatile(null)]) {
    assert.deepEqual(readSettings({ disabled: bad }, {}).disabled, {})
  }
  assert.deepEqual(readSettings({ disableEnabled: false }, {}), { enabled: false, disabled: {} })
})

test('readSettings falls back to the raw Loader entry config per missing field', () => {
  const ctx = { fiber: { entry: { options: { config: { enabled: false, disableEnabled: false, disabled: { standard: ['docker_ps'] } } } } } }

  // Neither field present in the parsed config: both come from the raw entry.
  assert.deepEqual(readSettings({}, ctx), { enabled: false, disabled: { standard: ['docker_ps'] } })
  // A volatile ref that yields undefined counts as missing → raw fallback.
  assert.deepEqual(readSettings({ disableEnabled: volatile(undefined), disabled: volatile(undefined) }, ctx), { enabled: false, disabled: { standard: ['docker_ps'] } })

  // Present parsed values win over the raw entry, field by field.
  assert.deepEqual(readSettings({ disableEnabled: true }, ctx), { enabled: true, disabled: { standard: ['docker_ps'] } })
  assert.deepEqual(readSettings({ disabled: { minimal: ['x'] } }, ctx), { enabled: false, disabled: { minimal: ['x'] } })
  assert.deepEqual(readSettings({ disableEnabled: true, disabled: { minimal: ['x'] } }, ctx), { enabled: true, disabled: { minimal: ['x'] } })

  // The raw entry's stow `enabled` must never be mistaken for disableEnabled.
  const stowOnly = { fiber: { entry: { options: { config: { enabled: false, rules: [] } } } } }
  assert.deepEqual(readSettings({}, stowOnly), { enabled: true, disabled: {} })
})
