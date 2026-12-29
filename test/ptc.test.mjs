import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../src/plugin.js'
import { createRuntime } from '../src/runtime.js'
import { createToolboxTools } from '../src/tools.js'
import { normalizeConfig } from '../src/rules.js'
import { buildPanelState } from '../src/panel-state.js'
import { createPtcHost } from './ptc-host.mjs'
import { requestRoute } from './disable-host.mjs'

test('PTC root: stow hides tools through a scoped restriction and toolbox_open activates for the next step', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('p1')
  apply(h.ctx, { enabled: true, mode: 'auto', rules: [{ match: 'docker_*' }] })

  assert.equal(h.setRootCalls.length, 0)
  assert.deepEqual(h.directTools(agent), ['run_code'])
  assert.deepEqual(h.ownTools(agent), ['toolbox_open'])
  const bindings = h.programTools(agent)
  assert.ok(bindings.includes('read_file'))
  assert.ok(bindings.includes('toolbox_open'))
  assert.ok(!bindings.includes('docker_ps'))
  assert.ok(!bindings.includes('docker_run'))
  assert.deepEqual(h.denied(agent), ['docker_ps', 'docker_run'])

  const catalog = h.catalogText(agent)
  assert.match(catalog, /# Stowed tools/)
  assert.match(catalog, /docker_ps/)
  assert.match(catalog, /docker_run/)
  assert.match(catalog, /tools\.toolbox_open/)
  assert.match(catalog, /run_code/)

  const openTool = h.ownTool(agent, 'toolbox_open')
  const snapshots = []
  const offChange = h.ctx.on('tools/change', () => snapshots.push(h.denied(agent)))
  const docs = await openTool.execute({ name: 'docker_ps' }, { agent })
  assert.match(docs, /next step/i)
  assert.match(docs, /run_code/)
  assert.match(docs, /await tools\.docker_ps/)
  assert.match(docs, /Do not call it in the same/)
  assert.match(docs, /generated TypeScript SDK declaration is authoritative/)
  assert.doesNotMatch(docs, /toolbox_call/)
  assert.ok(h.programTools(agent).includes('docker_ps'))
  assert.deepEqual(h.denied(agent), ['docker_run'])
  // 换遮罩时先挂新再撤旧：任何 tools/change 时刻都仍有 docker_run 被 deny。
  assert.ok(snapshots.length >= 2)
  assert.ok(snapshots.every((names) => names.includes('docker_run')))
  offChange()

  const again = await openTool.execute({ name: 'docker_ps' }, { agent })
  assert.match(again, /already active/i)
  assert.doesNotMatch(again, /next step/i)
  await assert.rejects(openTool.execute({ name: 'read_file' }, { agent }), /already directly available/)
  await assert.rejects(openTool.execute({ name: 'nope' }, { agent }), /Unknown tool/)
  await assert.rejects(openTool.execute({ name: 'toolbox_call' }, { agent }), /control tool/)
  // PTC 下不注册 toolbox_call，模型只通过 run_code 调 toolbox_open。
  assert.equal(h.ownTool(agent, 'toolbox_call'), undefined)
  assert.deepEqual(h.directTools(agent), ['run_code'])
  h.unload()
})

test('PTC dynamic tools: proactively denied and refreshed before the SDK renders or on tools/change', () => {
  const h = createPtcHost({
    presets: [
      { id: 'ptc', name: 'Agent', root: 'ptc', tools: ['docker_ps'], dynamicTools: ['web_search'] },
    ],
  })
  const agent = h.addAgent('dyn', { presetId: 'ptc' })
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }, { match: 'web_search' }] })

  // 规则命中的动态工具在尚未对 Agent 可见时就进入 deny，之后被 set 出来也不会漏。
  assert.deepEqual(h.denied(agent), ['docker_ps', 'web_search'])
  h.setAgentTools(agent, ['web_search']) // 不触发 tools/change，模拟 AgentToolRegistry.set
  assert.ok(!h.programTools(agent).includes('web_search'))

  // 晚注册且不触发 tools/change：目录渲染（order 3100）在 SDK（order 5000）前刷新。
  h.addPresetTool('ptc', 'docker_late', { emitChange: false })
  const text = h.catalogText(agent)
  assert.match(text, /docker_late/)
  assert.ok(h.denied(agent).includes('docker_late'))
  assert.ok(!h.programTools(agent).includes('docker_late'))

  // 触发 tools/change 时也同步刷新。
  h.addPresetTool('ptc', 'docker_event', { emitChange: true })
  assert.ok(h.denied(agent).includes('docker_event'))
  assert.ok(!h.programTools(agent).includes('docker_event'))
})

test('PTC stable catalog refresh keeps the current mask without emitting tools/change', () => {
  const h = createPtcHost()
  const agent = h.addAgent('stable')
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }] })
  let changes = 0
  const off = h.ctx.on('tools/change', () => { changes += 1 })
  assert.match(h.catalogText(agent), /docker_ps/)
  assert.match(h.catalogText(agent), /docker_ps/)
  assert.equal(changes, 0)
  assert.equal(h.restrictionCount(agent), 1)
  off()
  h.unload()
})

test('PTC unload lifts restrictions, reload reuses the record and keeps opened tools active', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('a')
  const store = new WeakMap()
  const warnings = []
  const runtime = createRuntime({ ctx: h.ctx, config: normalizeConfig({ mode: 'proxy', rules: [{ match: 'docker_*' }] }), warn: (line) => warnings.push(line), records: store })
  runtime.attachControlTools(createToolboxTools(runtime))
  const record = runtime.installAgent(agent)
  assert.ok(record)
  assert.equal(record.kind, 'ptc')
  assert.equal(h.setRootCalls.length, 0)
  assert.equal(await runtime.modeFor(agent, { mode: 'proxy' }), 'lazy')
  await assert.rejects(runtime.call(agent, 'docker_ps', {}, { agent }), /PTC mode/)

  const docs = await runtime.open(agent, 'docker_ps')
  assert.match(docs, /run_code/)
  assert.match(docs, /next step/i)
  assert.ok(h.programTools(agent).includes('docker_ps'))
  assert.deepEqual(h.denied(agent), ['docker_run'])

  runtime.disposeAll()
  assert.deepEqual(h.denied(agent), [])
  assert.deepEqual(h.ownTools(agent), [])
  assert.equal(record.owner, null)
  assert.equal(record.bypass, true)
  assert.ok(h.programTools(agent).includes('docker_run'))
  assert.ok(h.programTools(agent).includes('docker_ps'))

  const runtime2 = createRuntime({ ctx: h.ctx, config: normalizeConfig({ mode: 'auto', rules: [{ match: 'docker_*' }] }), warn: (line) => warnings.push(line), records: store })
  runtime2.attachControlTools(createToolboxTools(runtime2))
  const second = runtime2.installAgent(agent)
  assert.equal(second, record)
  assert.deepEqual(h.ownTools(agent), ['toolbox_open'])
  assert.ok(h.programTools(agent).includes('docker_ps'))
  assert.ok(!h.programTools(agent).includes('docker_run'))
  assert.deepEqual(h.denied(agent), ['docker_run'])
  assert.equal(h.setRootCalls.length, 0)
  assert.deepEqual(warnings, [])
})

test('PTC mode: disable catalog and stow panel list program tools instead of only run_code', async () => {
  const config = { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }], disabled: { ptc: ['docker_ps'] } }
  const h = createPtcHost({ config })
  h.ctx.fiber.entry.options.config = config
  const agent = h.addAgent('a')
  apply(h.ctx, config)

  // disable 限制 + stow 限制共存，两个工具都被隐藏。
  assert.equal(h.restrictionCount(agent), 2)
  assert.ok(!h.programTools(agent).includes('docker_ps'))
  assert.ok(!h.programTools(agent).includes('docker_run'))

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

  // 被禁用的工具不在收起目录里，但仍被 stow 规则主动 deny（禁用解除后不闪出来）。
  assert.doesNotMatch(h.catalogText(agent), /- `docker_ps`/)
  assert.match(h.catalogText(agent), /- `docker_run`/)
  assert.ok(h.denied(agent).includes('docker_ps'))

  const panel = buildPanelState(h.ctx, config)
  const panelNames = panel.catalog.map((entry) => entry.name)
  for (const name of ['docker_run', 'read_file', 'memory_status']) {
    assert.ok(panelNames.includes(name), name)
  }
  assert.ok(!panelNames.includes('toolbox_open'))
  assert.ok(!panelNames.includes('run_code'))

  // 通过面板 API 清空 ptc 的禁用：disable 限制撤销，stow 限制继续隐藏。
  const post = await requestRoute(h.routes[0].handler, { method: 'POST', path: '/disable/state', body: { presetId: 'ptc', disabled: [] } })
  assert.equal(post.status, 200)
  assert.equal(h.restrictionCount(agent), 1)
  assert.match(h.catalogText(agent), /- `docker_ps`/)
  assert.ok(!h.programTools(agent).includes('docker_ps'))
  assert.ok(!h.programTools(agent).includes('docker_run'))
  // 曾被 disable 挡住、从未进过快照的定义也能在解除后读回并重新激活。
  const openTool = h.ownTool(agent, 'toolbox_open')
  const docs = await openTool.execute({ name: 'docker_ps' }, { agent })
  assert.match(docs, /next step/i)
  assert.ok(h.programTools(agent).includes('docker_ps'))
  assert.deepEqual(h.denied(agent), ['docker_run'])
  assert.equal(h.restrictionCount(agent), 1)
  h.unload()
})

test('PTC toolbox_open rejects a tool another restriction blocks and rolls back activation', async () => {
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
  assert.deepEqual(h.denied(agent), ['docker_ps', 'docker_run'])
  assert.equal(h.restrictionCount(agent), 2)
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

test('PTC agent disposal releases control tools and restrictions', () => {
  const h = createPtcHost()
  const agent = h.addAgent('gone')
  apply(h.ctx, { enabled: true, rules: [{ match: 'docker_*' }] })
  assert.deepEqual(h.ownTools(agent), ['toolbox_open'])
  assert.equal(h.restrictionCount(agent), 1)
  h.disposeAgent(agent)
  assert.deepEqual(h.ownTools(agent), [])
  assert.equal(h.restrictionCount(agent), 0)
  h.unload()
})

test('PTC mode ignores proxy config for open instructions and still hides via lazy activation', async () => {
  const h = createPtcHost()
  const agent = h.addAgent('proxy-config')
  apply(h.ctx, { enabled: true, mode: 'proxy', rules: [{ match: 'docker_*' }] })
  const openTool = h.ownTool(agent, 'toolbox_open')
  const docs = await openTool.execute({ name: 'docker_run' }, { agent })
  assert.match(docs, /next step/i)
  assert.match(docs, /await tools\.docker_run/)
  assert.doesNotMatch(docs, /toolbox_call/)
  h.unload()
})

test('unreadable dynamic names do not churn on every catalog render, and a throttled probe discovers them', async () => {
  const h = createPtcHost({
    presets: [{ id: 'ptc', root: 'ptc', tools: ['docker_ps'], dynamicTools: ['fixture'] }],
  })
  const agent = h.addAgent('a', { presetId: 'ptc' })
  apply(h.ctx, { enabled: true, rules: [{ match: 'fixture' }] })
  assert.ok(h.denied(agent).includes('fixture'))
  let changes = 0
  const off = h.ctx.on('tools/change', () => { changes += 1 })
  assert.equal(h.catalogText(agent).includes('fixture'), false)
  assert.equal(h.catalogText(agent).includes('fixture'), false)
  assert.equal(changes, 0) // 未读名字被负缓存，不因每步目录渲染反复卸/装 mask
  h.setAgentTools(agent, ['fixture']) // 不触发 tools/change
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 20_000
    assert.match(h.catalogText(agent), /fixture/)
  } finally {
    Date.now = realNow
  }
  assert.ok(h.denied(agent).includes('fixture'))
  // 正缓存同样需要周期重验：set([]) 撤下工具没有事件，TTL 内的目录仍是旧快照，探测后消失。
  h.setAgentTools(agent, [])
  assert.match(h.catalogText(agent), /fixture/)
  const realNow2 = Date.now
  try {
    Date.now = () => realNow2() + 60_000
    assert.doesNotMatch(h.catalogText(agent), /fixture/)
  } finally {
    Date.now = realNow2
  }
  assert.ok(h.denied(agent).includes('fixture'))
  await assert.rejects(h.ownTool(agent, 'toolbox_open').execute({ name: 'fixture' }, { agent }), /Unknown tool/)
  off()
  h.unload()
})

test('explicit toolbox_open reads a newly available dynamic tool without waiting for the probe', async () => {
  const h = createPtcHost({
    presets: [{ id: 'ptc', root: 'ptc', tools: ['docker_ps'], dynamicTools: ['fixture'] }],
  })
  const agent = h.addAgent('a', { presetId: 'ptc' })
  apply(h.ctx, { enabled: true, rules: [{ match: 'fixture' }] })
  h.setAgentTools(agent, ['fixture'])
  const openTool = h.ownTool(agent, 'toolbox_open')
  const docs = await openTool.execute({ name: 'fixture' }, { agent })
  assert.match(docs, /Tool: fixture/)
  assert.ok(h.programTools(agent).includes('fixture'))
  h.unload()
})
