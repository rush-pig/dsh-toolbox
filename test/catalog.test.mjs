import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCatalogText, renderToolDocs } from '../src/catalog.js'

const sampleEntries = [
  { name: 'zeta', summary: 'Last alphabetically' },
  { name: '工具', summary: '中文工具摘要' },
  { name: 'Beta', summary: 'Upper case name' },
  { name: 'alpha', summary: 'Lower case name' },
  { name: '\u{1F600}', summary: 'Astral code point' },
  { name: '\uE000', summary: 'BMP private use code point' },
  { name: 'docker_info', summary: 'Docker 容器信息' },
]

test('buildCatalogText：空数组返回空串，非法条目被忽略', () => {
  assert.equal(buildCatalogText([]), '')
  assert.equal(buildCatalogText(null), '')
  assert.equal(buildCatalogText(undefined), '')
  assert.equal(buildCatalogText([null, {}, { name: 42 }, { summary: 'no name' }]), '')
})

test('buildCatalogText：按 name 的 Unicode 码点排序（不是 UTF-16 码元），不改动入参', () => {
  const snapshot = structuredClone(sampleEntries)
  const text = buildCatalogText(sampleEntries)

  // 不改动调用方的数组和条目。
  assert.deepEqual(sampleEntries, snapshot)

  const lines = text.split('\n').filter((line) => line.startsWith('- '))
  const expectedOrder = ['Beta', 'alpha', 'docker_info', 'zeta', '工具', '\uE000', '\u{1F600}']
  // 若使用默认 Array#sort，U+1F600 的代理项会排在 U+E000 之前；码点排序应相反。
  assert.deepEqual(
    lines,
    expectedOrder.map((name) => {
      const entry = sampleEntries.find((candidate) => candidate.name === name)
      return `- \`${name}\`: ${entry.summary}`
    }),
  )
})

test('buildCatalogText：目录只含摘要，并明确说明先 toolbox_open、再按提示调用', () => {
  const text = buildCatalogText([
    { name: 'docker_info', summary: 'Docker 容器信息' },
    { name: 'docker_logs', summary: '查看容器日志' },
  ])

  assert.ok(text.startsWith('# Stowed tools\n'))
  // 已收起、只有名字和摘要（没有完整描述和参数 Schema）。
  assert.ok(text.includes('stowed to save context'))
  assert.ok(
    text.includes(
      'only their names and short summaries, not their full descriptions or parameter schemas',
    ),
  )
  // 首次使用必须先取完整用法，再按打开后的提示决定直接调用还是 toolbox_call。
  assert.ok(text.includes('Before first use, call `toolbox_open` with the tool name to get its full usage.'))
  assert.ok(
    text.includes(
      'follow the instructions returned by `toolbox_open`: call the tool directly, or use `toolbox_call`, as instructed.',
    ),
  )
  assert.ok(text.includes('- `docker_info`: Docker 容器信息'))
  assert.ok(text.includes('- `docker_logs`: 查看容器日志'))
  // 不写死任何具体工具名或摘要：换一批条目，头部说明不变。
  const other = buildCatalogText([{ name: 'alpha', summary: 'Alpha summary' }])
  assert.ok(other.includes('- `alpha`: Alpha summary'))
  assert.equal(other.includes('docker_'), false)
  assert.equal(other.replace('- `alpha`: Alpha summary', '').trim(), text.split('\n').slice(0, 5).join('\n').trim())
})

test('buildCatalogText：PTC 目录说明声明已从 SDK 省略，绑定仍可调用，用法由 toolbox_open 注入', () => {
  const text = buildCatalogText([{ name: 'docker_info', summary: 'Docker 容器信息' }], { programmatic: true })
  assert.ok(text.includes('their TypeScript declarations are omitted from the SDK as well'))
  assert.ok(text.includes('Their program bindings remain available inside `run_code`.'))
  assert.ok(text.includes('call `inspect(await tools.toolbox_open({ name: "<tool>" }))` inside a `run_code` program'))
  assert.ok(text.includes('then, in a later `run_code` step, call the tool as `inspect(await tools.<name>({...}))` with arguments matching the schema returned by `toolbox_open`.'))
  assert.ok(text.includes('If the binding is missing or the tool changed, call `toolbox_open` again.'))
  assert.equal(/next step/i.test(text), false)
  assert.equal(/toolbox_call/.test(text), false)
})

test('renderToolDocs：PTC 模式说明声明已从 SDK 省略，并直接给出 tools.<name> 调用方式', () => {
  const docs = renderToolDocs({
    name: 'docker_info',
    summary: 'Docker 容器信息',
    description: 'Inspect a Docker container.',
    parameters: { type: 'object', properties: {} },
    mode: 'lazy',
    programmatic: true,
  })
  assert.match(docs, /TypeScript declaration is omitted from the SDK to save context/)
  assert.ok(docs.includes('In a later `run_code` step, call it as `inspect(await tools.docker_info({...}))` with arguments matching the schema above.'))
  assert.ok(docs.includes('call `inspect(await tools.toolbox_open({ name: "docker_info" }))` again for the current schema.'))
  assert.equal(/next step/i.test(docs), false)
  assert.equal(/already active/i.test(docs), false)
  assert.ok(docs.includes('program binding validates this projected schema'))
})

test('renderToolDocs：包含全部章节、完整描述与完整 Schema（2 空格缩进）', () => {
  const parameters = {
    type: 'object',
    properties: {
      name: { type: 'string', description: '容器名称' },
      options: {
        type: 'object',
        properties: {
          force: { type: 'boolean', default: false },
          nested: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
        },
      },
    },
    required: ['name'],
    additionalProperties: false,
  }
  const longTail = 'x'.repeat(400)
  const description =
    'First paragraph about the tool.\n\nSecond paragraph keeps `code`, **markdown**, and a long tail: ' +
    longTail +
    '.'
  const docs = renderToolDocs({
    name: 'docker_info',
    summary: 'Docker 容器信息',
    description,
    parameters,
    mode: 'lazy',
    active: true,
  })

  for (const label of ['Tool:', 'Summary:', 'Description:', 'Parameters (JSON Schema):', 'How to call:']) {
    assert.ok(docs.includes(label), `缺少章节：${label}`)
  }
  assert.ok(docs.indexOf('Tool:') < docs.indexOf('Summary:'))
  assert.ok(docs.indexOf('Summary:') < docs.indexOf('Description:'))
  assert.ok(docs.indexOf('Description:') < docs.indexOf('Parameters (JSON Schema):'))
  assert.ok(docs.indexOf('Parameters (JSON Schema):') < docs.indexOf('How to call:'))

  assert.ok(docs.includes('Tool: docker_info'))
  assert.ok(docs.includes('Summary: Docker 容器信息'))
  // 完整 Description：换行、Markdown 与超长尾巴都原样保留，不截断也不清理。
  assert.ok(docs.includes(description))
  assert.ok(docs.includes(longTail))
  // 完整 Schema：与 JSON.stringify(..., null, 2) 逐字一致，不截断。
  const schemaText = JSON.stringify(parameters, null, 2)
  assert.ok(docs.includes('Parameters (JSON Schema):\n' + schemaText))
  assert.ok(docs.includes('\n  "type": "object"'))
  assert.ok(docs.includes('"additionalProperties": false'))
  // 面向模型的说明使用英文。
  assert.ok(docs.includes('This tool is already active. Call `docker_info` directly'))
})

test('renderToolDocs：lazy active=true 直接调用；active=false 要求下一步且不能与 toolbox_open 同批/同步', () => {
  const base = {
    name: 'docker_info',
    summary: 'Docker 容器信息',
    description: 'Inspect a Docker container.',
    parameters: { type: 'object', properties: {} },
    mode: 'lazy',
  }
  const active = renderToolDocs({ ...base, active: true })
  assert.ok(active.includes('already active'))
  assert.ok(active.includes('Call `docker_info` directly'))
  assert.equal(/next step/i.test(active), false)

  const pending = renderToolDocs({ ...base, active: false })
  assert.match(pending, /next step/i)
  assert.ok(pending.includes('call `docker_info` directly'))
  assert.ok(pending.includes('Do not call it in the same batch or same step as `toolbox_open`'))
  assert.notEqual(pending, active)

  // active 缺省时按尚未激活处理。
  assert.equal(renderToolDocs(base), pending)
})

test('renderToolDocs：proxy 明确走 toolbox_call 并给出参数示例，active 不影响提示', () => {
  const base = {
    name: 'docker_info',
    summary: 'Docker 容器信息',
    description: 'Inspect a Docker container.',
    parameters: { type: 'object', properties: {} },
    mode: 'proxy',
  }
  const docs = renderToolDocs({ ...base, active: false })
  assert.ok(docs.includes('`toolbox_call`'))
  assert.ok(docs.includes('available only through the `toolbox_call` proxy'))
  assert.ok(docs.includes('do not call `docker_info` directly'))
  assert.ok(docs.includes('{"tool":"docker_info","arguments":{...}}'))
  // 不应出现“下一步直接调用”的 lazy 提示。
  assert.equal(/next step/i.test(docs), false)
  assert.equal(docs.includes('Call `docker_info` directly'), false)

  assert.equal(renderToolDocs({ ...base, active: true }), docs)
  assert.equal(renderToolDocs({ ...base }), docs)
})

test('renderToolDocs：未知或缺失 mode 防御式按 proxy 处理', () => {
  const base = {
    name: 'docker_info',
    summary: 'Docker 容器信息',
    description: 'Inspect a Docker container.',
    parameters: { type: 'object', properties: {} },
  }
  const proxy = renderToolDocs({ ...base, mode: 'proxy' })
  for (const mode of ['turbo', 'lazyish', 'AUTO', 'auto', '', undefined, null]) {
    const docs = renderToolDocs({ ...base, mode })
    assert.equal(docs, proxy)
    assert.ok(docs.includes('{"tool":"docker_info","arguments":{...}}'))
  }
})

test('renderToolDocs：parameters 缺省为 {}；空参数与 null 也安全', () => {
  const base = { name: 'bare_tool', summary: 'Bare', description: 'Bare description.', mode: 'lazy', active: true }
  const docs = renderToolDocs(base)
  assert.ok(docs.includes('Parameters (JSON Schema):\n{}'))
  assert.ok(renderToolDocs({ ...base, parameters: null }).includes('Parameters (JSON Schema):\n{}'))
  assert.ok(
    renderToolDocs({ ...base, parameters: { type: 'object', properties: { a: { type: 'string' } } } }).includes(
      'Parameters (JSON Schema):\n{\n  "type": "object",\n  "properties": {\n    "a": {\n      "type": "string"\n    }\n  }\n}',
    ),
  )
})

test('renderToolDocs：不截断超长 Schema；名字、描述与 Schema 中的特殊字符原样保留', () => {
  const largeParameters = {
    type: 'object',
    properties: Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`field_${index}`, { type: 'string', description: `Property ${index}` }]),
    ),
  }
  const largeDescription = 'Line with $&, $1, `backticks`, ```fences``` and Unicode 中文。\n\n' + 'Z'.repeat(500)
  const largeDocs = renderToolDocs({
    name: 'large_tool',
    summary: 'Large $& summary',
    description: largeDescription,
    parameters: largeParameters,
    mode: 'proxy',
  })
  assert.ok(largeDocs.includes(largeDescription))
  assert.ok(largeDocs.includes(JSON.stringify(largeParameters, null, 2)))
  assert.ok(largeDocs.includes('Summary: Large $& summary'))

  const trickyName = 'tool.name+$'
  const trickySchema = { type: 'object', properties: { 'x.y': { type: 'string', default: '$&' } } }
  const trickyDocs = renderToolDocs({
    name: trickyName,
    summary: 'Tricky',
    description: 'Tricky description.',
    parameters: trickySchema,
    mode: 'proxy',
  })
  assert.ok(trickyDocs.includes(`Tool: ${trickyName}`))
  assert.ok(trickyDocs.includes(JSON.stringify(trickySchema, null, 2)))
  assert.ok(trickyDocs.includes(`{"tool":"${trickyName}","arguments":{...}}`))
})
