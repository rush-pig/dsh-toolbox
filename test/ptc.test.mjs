import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/plugin.js'
import { createRuntime } from '../src/runtime.js'
import { createToolboxTools } from '../src/tools.js'
import { normalizeConfig } from '../src/rules.js'
import { buildPanelState } from '../src/panel-state.js'
import { createPtcHost } from './ptc-host.mjs'
import { requestRoute } from './disable-host.mjs'

function sectionText(assembly, name) {
  return assembly.sections.find((section) => section.name === name)?.text
}

test('PTC stow filters SDK declarations while keeping bindings; toolbox_open only injects usage docs', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('p1')
  apply(h.ctx, { enabled: true, mode: 'auto', rules: [{ match: 'docker_*' }] })

  assert.equal(h.setRootCalls.length, 0)
  assert.deepEqual(h.directTools(agent), ['run_code'])
  assert.deepEqual(h.ownTools(agent), ['toolbox_open'])
  assert.equal(h.restrictionCount(agent), 0)
  assert.deepEqual(h.denied(agent), [])
  const bindings = h.programTools(agent)
  for (const name of ['read_file', 'memory_status', 'docker_ps', 'docker_run', 'toolbox_open']) {
    assert.ok(bindings.includes(name), name)
  }
  assert.match(h.rawSdkText(agent), /docker_ps/)

  const before = await h.assemble(agent)
  const sdk = sectionText(before, 'tools:sdk')
  assert.match(sdk, /## Writing code for run_code/)
  assert.match(sdk, /tools\.read_file:/)
  assert.match(sdk, /tools\.toolbox_open:/)
  assert.doesNotMatch(sdk, /docker_ps|docker_run/)
  const catalog = sectionText(before, 'toolbox:catalog')
  assert.match(catalog, /# Stowed tools/)
  assert.match(catalog, /- `docker_ps`:/)
  assert.match(catalog, /- `docker_run`:/)
  assert.match(catalog, /omitted from the SDK/)
  assert.match(catalog, /tools\.toolbox_open/)
  assert.match(catalog, /inspect\(await tools\.toolbox_open/)

  let changes = 0
  const offChange = h.ctx.on('tools/change', () => { changes += 1 })
  const openTool = h.ownTool(agent, 'toolbox_open')
  const docs = await openTool.execute({ name: 'docker_ps' }, { agent })
  assert.match(docs, /inspect\(await tools\.docker_ps/)
  assert.match(docs, /omitted from the SDK/)
  assert.doesNotMatch(docs, /next step/i)
  assert.doesNotMatch(docs, /Do not call it in the same/)
  assert.doesNotMatch(docs, /toolbox_call/)
  assert.match(docs, /program binding validates this projected schema/)
  assert.equal(changes, 0)
  assert.deepEqual(h.denied(agent), [])
  assert.ok(h.programTools(agent).includes('docker_ps'))
  assert.equal(sectionText(await h.assemble(agent), 'tools:sdk'), sdk)
  const again = await openTool.execute({ name: 'docker_ps' }, { agent })
  assert.equal(again, docs)
  await assert.rejects(openTool.execute({ name: 'read_file' }, { agent }), /already directly available/)
  await assert.rejects(openTool.execute({ name: 'nope' }, { agent }), /Unknown tool/)
  await assert.rejects(openTool.execute({ name: 'toolbox_call' }, { agent }), /control tool/)
  assert.equal(h.ownTool(agent, 'toolbox_call'), undefined)
  assert.deepEqual(h.directTools(agent), ['run_code'])
  offChange()
  h.unload()

  const unloaded = await h.assemble(agent)
  assert.match(sectionText(unloaded, 'tools:sdk'), /docker_ps/)
  assert.deepEqual(h.ownTools(agent), [])
})

test('PTC dynamic tools are refreshed into the catalog and filtered from the SDK without tools/change', async () => {
  const h = createPtcHost({
    presets: [{ id: 'ptc', name: 'Agent', root: 'ptc', tools: ['docker_ps'], dynamicTools: ['web_search'] }],
  })
  const agent = h.addAgent('dyn', { presetId: 'ptc' })
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }, { match: 'web_search' }] })

  assert.doesNotMatch(sectionText(await h.assemble(agent), 'tools:sdk'), /docker_ps/)
  assert.doesNotMatch(h.catalogText(agent), /web_search/)
  h.setAgentTools(agent, ['web_search']) // 不触发 tools/change
  assert.ok(h.programTools(agent).includes('web_search'))
  assert.match(h.catalogText(agent), /- `web_search`: /)
  assert.doesNotMatch(sectionText(await h.assemble(agent), 'tools:sdk'), /web_search/)

  h.addPresetTool('ptc', 'docker_late', { emitChange: false })
  assert.match(h.catalogText(agent), /docker_late/)
  assert.doesNotMatch(sectionText(await h.assemble(agent), 'tools:sdk'), /docker_late/)

  h.addPresetTool('ptc', 'docker_event', { emitChange: true })
  assert.doesNotMatch(sectionText(await h.assemble(agent), 'tools:sdk'), /docker_event/)
  h.unload()
})

test('PTC dynamic tools disappear from the catalog and SDK when withdrawn without a tools/change event', async () => {
  const h = createPtcHost({
    presets: [{ id: 'ptc', root: 'ptc', tools: ['docker_ps'], dynamicTools: ['fixture'] }],
  })
  const agent = h.addAgent('a', { presetId: 'ptc' })
  apply(h.ctx, { enabled: true, rules: [{ match: 'fixture' }] })
  assert.doesNotMatch(h.catalogText(agent), /fixture/)
  h.setAgentTools(agent, ['fixture'])
  assert.match(h.catalogText(agent), /fixture/)
  assert.doesNotMatch(sectionText(await h.assemble(agent), 'tools:sdk'), /fixture/)
  h.setAgentTools(agent, [])
  assert.doesNotMatch(h.catalogText(agent), /fixture/)
  assert.doesNotMatch(sectionText(await h.assemble(agent), 'tools:sdk'), /fixture/)
  await assert.rejects(h.ownTool(agent, 'toolbox_open').execute({ name: 'fixture' }, { agent }), /Unknown tool/)
  h.unload()
})

test('PTC stow keeps catalog renders stable without installing restrictions or emitting tools/change', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('stable')
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }] })
  let changes = 0
  const off = h.ctx.on('tools/change', () => { changes += 1 })
  assert.equal(h.restrictionCount(agent), 0)
  assert.match(h.catalogText(agent), /docker_ps/)
  assert.match(h.catalogText(agent), /docker_ps/)
  const first = sectionText(await h.assemble(agent), 'tools:sdk')
  const second = sectionText(await h.assemble(agent), 'tools:sdk')
  assert.equal(first, second)
  assert.equal(changes, 0)
  assert.equal(h.restrictionCount(agent), 0)
  off()
  h.unload()
})

test('PTC runtime dispose/reload reuses the record and never installs stow restrictions', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('a')
  const store = new WeakMap()
  const warnings = []
  const config = normalizeConfig({ mode: 'proxy', rules: [{ match: 'docker_*' }] })
  const runtime = createRuntime({ ctx: h.ctx, config, warn: (line) => warnings.push(line), records: store })
  runtime.attachControlTools(createToolboxTools(runtime))
  const record = runtime.installAgent(agent)
  assert.ok(record)
  assert.equal(record.kind, 'ptc')
  assert.equal(h.restrictionCount(agent), 0)
  assert.equal(h.setRootCalls.length, 0)
  assert.equal(await runtime.modeFor(agent, { mode: 'proxy' }), 'lazy')
  await assert.rejects(runtime.call(agent, 'docker_ps', {}, { agent }), /PTC mode/)
  const docs = await runtime.open(agent, 'docker_ps')
  assert.match(docs, /await tools\.docker_ps/)
  assert.doesNotMatch(docs, /next step/i)
  assert.ok(h.programTools(agent).includes('docker_ps'))
  assert.equal(record.active.size, 0)
  assert.equal(h.restrictionCount(agent), 0)

  runtime.disposeAll()
  assert.equal(record.owner, null)
  assert.equal(record.bypass, true)
  assert.deepEqual(h.ownTools(agent), [])
  assert.equal(h.restrictionCount(agent), 0)
  const runtime2 = createRuntime({ ctx: h.ctx, config, warn: (line) => warnings.push(line), records: store })
  runtime2.attachControlTools(createToolboxTools(runtime2))
  const second = runtime2.installAgent(agent)
  assert.equal(second, record)
  assert.deepEqual(h.ownTools(agent), ['toolbox_open'])
  assert.equal(h.restrictionCount(agent), 0)
  assert.deepEqual(warnings, [])
})

test('PTC unload removes the SDK filter and re-apply refilters with the new rules', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('c')
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }] })
  let sdk = sectionText(await h.assemble(agent), 'tools:sdk')
  assert.doesNotMatch(sdk, /docker_ps/)
  assert.match(sdk, /tools\.read_file:/)
  h.unload()
  sdk = sectionText(await h.assemble(agent), 'tools:sdk')
  assert.match(sdk, /tools\.docker_ps:/)
  apply(h.ctx, { enabled: true, rules: [{ match: 'read_file' }] })
  sdk = sectionText(await h.assemble(agent), 'tools:sdk')
  assert.match(sdk, /tools\.docker_ps:/)
  assert.doesNotMatch(sdk, /tools\.read_file:/)
  h.unload()
})

test('PTC mode: only the disable subsystem restricts bindings; stow still filters the SDK', async () => {
  const config = { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }], disabled: { ptc: ['docker_ps'] } }
  const h = createPtcHost({ config })
  h.ctx.fiber.entry.options.config = config
  const agent = h.addAgent('a')
  apply(h.ctx, config)

  assert.equal(h.restrictionCount(agent), 1)
  assert.ok(!h.programTools(agent).includes('docker_ps'))
  assert.ok(h.programTools(agent).includes('docker_run'))
  const sdk = sectionText(await h.assemble(agent), 'tools:sdk')
  assert.doesNotMatch(sdk, /docker_ps|docker_run/)
  assert.match(sdk, /tools\.read_file:/)
  assert.doesNotMatch(h.catalogText(agent), /- `docker_ps`/)
  assert.match(h.catalogText(agent), /- `docker_run`/)

  const state = await requestRoute(h.routes[0].handler, { method: 'GET', path: '/disable/state' })
  assert.equal(state.status, 200)
  const ptcRow = state.body.presets.find((preset) => preset.id === 'ptc')
  assert.ok(ptcRow)
  const names = ptcRow.tools.map((entry) => entry.name)
  for (const name of ['read_file', 'memory_status', 'docker_ps', 'docker_run']) {
    assert.ok(names.includes(name), name)
  }
  assert.ok(!names.includes('run_code'))
  assert.equal(ptcRow.tools.find((entry) => entry.name === 'docker_ps').disabled, true)

  const panel = buildPanelState(h.ctx, config)
  const panelNames = panel.catalog.map((entry) => entry.name)
  for (const name of ['docker_run', 'read_file', 'memory_status']) {
    assert.ok(panelNames.includes(name), name)
  }
  assert.ok(!panelNames.includes('toolbox_open'))
  assert.ok(!panelNames.includes('run_code'))

  const post = await requestRoute(h.routes[0].handler, { method: 'POST', path: '/disable/state', body: { presetId: 'ptc', disabled: [] } })
  assert.equal(post.status, 200)
  assert.equal(h.restrictionCount(agent), 0)
  assert.ok(h.programTools(agent).includes('docker_ps'))
  assert.match(h.catalogText(agent), /- `docker_ps`/)
  assert.doesNotMatch(sectionText(await h.assemble(agent), 'tools:sdk'), /docker_ps|docker_run/)
  const docs = await h.ownTool(agent, 'toolbox_open').execute({ name: 'docker_ps' }, { agent })
  assert.match(docs, /await tools\.docker_ps/)
  h.unload()
})

test('PTC toolbox_open rejects a tool the disable subsystem blocks', async () => {
  const config = { enabled: true, rules: [{ match: 'docker_*' }], disabled: {} }
  const h = createPtcHost({ config })
  h.ctx.fiber.entry.options.config = config
  const agent = h.addAgent('a')
  apply(h.ctx, config)
  const openTool = h.ownTool(agent, 'toolbox_open')
  const post = await requestRoute(h.routes[0].handler, { method: 'POST', path: '/disable/state', body: { presetId: 'ptc', disabled: ['docker_ps'] } })
  assert.equal(post.status, 200)
  await assert.rejects(openTool.execute({ name: 'docker_ps' }, { agent }), /not available for this agent right now/)
  assert.ok(!h.programTools(agent).includes('docker_ps'))
  assert.equal(h.restrictionCount(agent), 1)
  h.unload()
})

test('legacy disabled.cordis bucket gets a migration warning', async () => {
  const config = { enabled: false, mode: 'auto', rules: [], keep: [], disabled: { cordis: ['docker_ps'] } }
  const h = createPtcHost({ config })
  h.ctx.fiber.entry.options.config = config
  apply(h.ctx, config)
  const state = await requestRoute(h.routes[0].handler, { method: 'GET', path: '/disable/state' })
  assert.equal(state.status, 200)
  assert.ok(state.body.warnings.some((line) => /"cordis" disabled bucket/.test(line) && /"standard"/.test(line)))
  h.unload()
})

test('PTC agent disposal releases control tools without restrictions', () => {
  const h = createPtcHost()
  const agent = h.addAgent('gone')
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }] })
  assert.deepEqual(h.ownTools(agent), ['toolbox_open'])
  assert.equal(h.restrictionCount(agent), 0)
  h.disposeAgent(agent)
  assert.deepEqual(h.ownTools(agent), [])
  assert.equal(h.restrictionCount(agent), 0)
  h.unload()
})

test('PTC mode ignores proxy config and injects direct-call instructions', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('proxy-config')
  apply(h.ctx, { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }] })
  const openTool = h.ownTool(agent, 'toolbox_open')
  const docs = await openTool.execute({ name: 'docker_run' }, { agent })
  assert.match(docs, /await tools\.docker_run/)
  assert.match(docs, /inspect\(await tools\.docker_run/)
  assert.match(docs, /omitted from the SDK/)
  assert.doesNotMatch(docs, /next step/i)
  assert.doesNotMatch(docs, /toolbox_call/)
  assert.equal(h.restrictionCount(agent), 0)
  h.unload()
})

test('PTC SDK filter leaves an unrecognized SDK format untouched', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('fallback')
  const custom = '## Writing code for run_code\n\nAvailable `run_code` tool `docker_ps`:\n\nno signature here'
  h.setSdkOverride(() => custom)
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }] })
  const sdk = sectionText(await h.assemble(agent), 'tools:sdk')
  assert.equal(sdk, custom)
  assert.ok(h.programTools(agent).includes('docker_ps'))
  h.unload()
})

test('PTC keeps an Agent-own tool that matches a stow rule declared and out of the catalog', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('own')
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }] })
  agent.ctx.tools.register({
    name: 'docker_custom',
    description: 'Custom own tool',
    parameters: { type: 'object', properties: {} },
  })
  const sdk = sectionText(await h.assemble(agent), 'tools:sdk')
  assert.match(sdk, /tools\.docker_custom:/)
  assert.doesNotMatch(h.catalogText(agent), /docker_custom/)
  await assert.rejects(
    h.ownTool(agent, 'toolbox_open').execute({ name: 'docker_custom' }, { agent }),
    /Unknown tool/,
  )
  h.unload()
})

test('PTC keeps an Agent-own same-name tool overriding a stowed inherited tool', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('shadow')
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }] })
  agent.ctx.tools.register({
    name: 'docker_ps',
    description: 'Own docker_ps override',
    parameters: { type: 'object', properties: {} },
  })
  const sdk = sectionText(await h.assemble(agent), 'tools:sdk')
  assert.match(sdk, /tools\.docker_ps:/)
  assert.match(sdk, /Own docker_ps override/)
  assert.doesNotMatch(sdk, /tools\.docker_run:/)
  assert.doesNotMatch(h.catalogText(agent), /- `docker_ps`/)
  assert.match(h.catalogText(agent), /- `docker_run`/)
  await assert.rejects(
    h.ownTool(agent, 'toolbox_open').execute({ name: 'docker_ps' }, { agent }),
    /already directly available/,
  )
  h.unload()
})

test('PTC open docs project canonical escalation fields out of a confining binding schema', async () => {
  const rich = {
    name: 'docker_exec',
    description: 'Run inside a container.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        sandbox_permissions: {
          type: 'string',
          enum: ['workspace-write', 'danger-full-access'],
          description: 'The narrowest wider sandbox mode for a one-shot retry of the exact command the sandbox just denied; the retry asks the user for approval.',
        },
        justification: {
          type: 'string',
          description: 'Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access. Use the language of the user’s current request.',
        },
      },
      required: ['command', 'sandbox_permissions', 'justification'],
    },
  }
  const custom = {
    name: 'docker_raw',
    description: 'Has a custom same-named field.',
    parameters: {
      type: 'object',
      properties: {
        sandbox_permissions: { type: 'string', enum: ['custom'], description: 'not the canonical field' },
        justification: { type: 'string', description: 'also custom' },
      },
      required: ['sandbox_permissions', 'justification'],
    },
  }
  const h = createPtcHost({ presets: [{ id: 'ptc', root: 'ptc', tools: [rich, custom] }] })
  h.services.ptcRuntime = { sandboxMode: 'workspace-write' }
  const agent = h.addAgent('confine')
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }] })
  const docs = await h.ownTool(agent, 'toolbox_open').execute({ name: 'docker_exec' }, { agent })
  assert.match(docs, /"command"/)
  assert.doesNotMatch(docs, /"sandbox_permissions"/)
  assert.doesNotMatch(docs, /"justification"/)
  assert.match(docs, /"required": \[\n    "command"\n  \]/)
  const customDocs = await h.ownTool(agent, 'toolbox_open').execute({ name: 'docker_raw' }, { agent })
  assert.match(customDocs, /"sandbox_permissions"/)
  assert.match(customDocs, /"justification"/)
  h.unload()
})
