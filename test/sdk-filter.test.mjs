import test from 'node:test'
import assert from 'node:assert/strict'
import { filterSdkText, splitSdkToolBlocks } from '../src/sdk-filter.js'

const PREFIX = [
  '## Writing code for run_code',
  '',
  'Program-only SDK bindings:',
  '',
  '```ts',
  'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
  '```',
  '',
  '',
].join('\n')

const block = (name, access, description) =>
  `Available \`run_code\` tool \`${name}\`:\n\n${description}\n\`\`\`ts\n${access}: (args: {\n  type: "object";\n}) => Promise<{\n  ok: boolean;\n}>\n\`\`\``

const TEXT = PREFIX + [
  block('alpha', 'tools.alpha', 'Alpha tool.'),
  block('weird.name', 'tools["weird.name"]', 'Weird tool.'),
  block('zeta', 'tools.zeta', 'Zeta tool.'),
].join('\n\n')

test('splitSdkToolBlocks: parses the fixed prefix and every tool block unchanged', () => {
  const parsed = splitSdkToolBlocks(TEXT)
  assert.ok(parsed)
  assert.equal(parsed.prefix, PREFIX)
  assert.deepEqual(parsed.blocks.map((entry) => entry.name), ['alpha', 'weird.name', 'zeta'])
  assert.equal(parsed.prefix + parsed.blocks.map((entry) => entry.text).join('\n\n'), TEXT)
})

test('filterSdkText: removes only hidden declarations and preserves the rest byte-for-byte', () => {
  assert.equal(filterSdkText(TEXT, () => false), TEXT)
  const hidden = filterSdkText(TEXT, (name) => name === 'weird.name')
  assert.equal(hidden, PREFIX + [
    block('alpha', 'tools.alpha', 'Alpha tool.'),
    block('zeta', 'tools.zeta', 'Zeta tool.'),
  ].join('\n\n'))
  assert.equal(filterSdkText(TEXT, () => true), PREFIX.replace(/\n+$/, ''))
})

test('splitSdkToolBlocks: a description that starts with the heading text is not a block boundary', () => {
  const trickyDescription = 'Available `run_code` tool `example`: this is prose, not a block start.'
  const tricky = PREFIX + [
    block('alpha', 'tools.alpha', 'Alpha tool.'),
    block('example', 'tools.example', trickyDescription),
    block('zeta', 'tools.zeta', 'Zeta tool.'),
  ].join('\n\n')
  const parsed = splitSdkToolBlocks(tricky)
  assert.ok(parsed)
  assert.deepEqual(parsed.blocks.map((entry) => entry.name), ['alpha', 'example', 'zeta'])
  assert.equal(parsed.prefix + parsed.blocks.map((entry) => entry.text).join('\n\n'), tricky)
  const filtered = filterSdkText(tricky, (name) => name === 'example')
  assert.equal(filtered, PREFIX + [
    block('alpha', 'tools.alpha', 'Alpha tool.'),
    block('zeta', 'tools.zeta', 'Zeta tool.'),
  ].join('\n\n'))
})

test('splitSdkToolBlocks: heading whitespace collapsing does not reject a real multi-space tool name', () => {
  const actual = 'two  spaces'
  const blockText = [
    'Available `run_code` tool `two spaces`:',
    '',
    'Space tool.',
    '```ts',
    `tools[${JSON.stringify(actual)}]: (args: {}) => Promise<unknown>`,
    '```',
  ].join('\n')
  const text = PREFIX + [blockText, block('zeta', 'tools.zeta', 'Zeta tool.')].join('\n\n')
  const parsed = splitSdkToolBlocks(text)
  assert.ok(parsed)
  assert.deepEqual(parsed.blocks.map((entry) => entry.name), [actual, 'zeta'])
  const filtered = filterSdkText(text, (name) => name === actual)
  assert.equal(filtered, PREFIX + block('zeta', 'tools.zeta', 'Zeta tool.'))
})

test('filterSdkText: unsafe or unknown formats return the input unchanged', () => {
  assert.equal(filterSdkText('plain sdk text', () => true), 'plain sdk text')
  assert.equal(filterSdkText('', () => true), '')
  assert.equal(filterSdkText(null, () => true), null)
  const broken = TEXT.replace('```ts\ntools.alpha:', '```js\ntools.alpha:')
  assert.equal(splitSdkToolBlocks(broken), undefined)
  assert.equal(filterSdkText(broken, () => true), broken)
  const mismatched = TEXT.replace('Available `run_code` tool `zeta`:', 'Available `run_code` tool `other`:')
  assert.equal(splitSdkToolBlocks(mismatched), undefined)
  assert.equal(filterSdkText(mismatched, () => true), mismatched)
  // A throwing predicate never breaks prompt assembly.
  assert.equal(filterSdkText(TEXT, () => { throw new Error('boom') }), TEXT)
})
