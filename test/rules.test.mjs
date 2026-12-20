import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RESERVED_NAMES,
  MODES,
  isReservedName,
  normalizeConfig,
  matchesPattern,
  resolveRule,
  isHiddenByConfig,
  autoSummary,
  summaryFor,
} from '../src/rules.js'

test('导出常量：MODES 与 RESERVED_NAMES', () => {
  assert.deepEqual(MODES, ['auto', 'lazy', 'proxy'])
  for (const name of ['toolbox_open', 'toolbox_call', 'run_code']) {
    assert.equal(RESERVED_NAMES.has(name), true)
    assert.equal(isReservedName(name), true)
  }
  assert.equal(isReservedName('docker_info'), false)
  assert.equal(isReservedName('Toolbox_open'), false)
  assert.equal(isReservedName(''), false)
  assert.equal(isReservedName(undefined), false)
  assert.equal(isReservedName(123), false)
})

test('normalizeConfig：默认值以及非对象、非法字段的防御', () => {
  const defaults = { enabled: true, mode: 'auto', rules: [], keep: [] }
  assert.deepEqual(normalizeConfig(), defaults)
  assert.deepEqual(normalizeConfig(null), defaults)
  assert.deepEqual(normalizeConfig('not-an-object'), defaults)
  assert.deepEqual(normalizeConfig(42), defaults)
  assert.deepEqual(
    normalizeConfig({ enabled: false, mode: 'nope', rules: 'not-array', keep: 'not-array' }),
    { enabled: false, mode: 'auto', rules: [], keep: [] },
  )
  // enabled 不是布尔值时回退为默认的 true，返回类型始终是 boolean。
  assert.equal(typeof normalizeConfig({ enabled: 'yes' }).enabled, 'boolean')
  assert.equal(normalizeConfig({ enabled: 'yes' }).enabled, true)
})

test('normalizeConfig：去空白、过滤空 pattern、summary/mode 省略与非法 mode 回退', () => {
  const raw = {
    mode: '  lazy  ',
    rules: [
      null,
      'bad-rule',
      { match: '  docker_*  ', summary: '  Docker 管理  ', mode: ' proxy ' },
      { match: '   ', summary: '空 pattern' },
      { match: 'docker_info', summary: '   ', mode: 'auto' },
      { match: 'tools_?', mode: 'invalid' },
      { match: 'exact', summary: 42, mode: '   ' },
      { match: 42 },
    ],
    keep: [' docker_start ', '', '   ', 7, 'logs_*'],
  }
  assert.deepEqual(normalizeConfig(raw), {
    enabled: true,
    mode: 'lazy',
    rules: [
      { match: 'docker_*', summary: 'Docker 管理', mode: 'proxy' },
      { match: 'docker_info', mode: 'auto' },
      { match: 'tools_?' },
      { match: 'exact' },
    ],
    keep: ['docker_start', 'logs_*'],
  })

  assert.equal(normalizeConfig({ mode: '  proxy  ' }).mode, 'proxy')
  assert.equal(normalizeConfig({ mode: 'PROXY' }).mode, 'auto')
  assert.equal(normalizeConfig({ mode: 'bogus' }).mode, 'auto')
  assert.equal(normalizeConfig({ mode: 42 }).mode, 'auto')
  assert.deepEqual(normalizeConfig({ rules: [{ match: ' a ', summary: ' s ', mode: 'auto' }] }).rules, [
    { match: 'a', summary: 's', mode: 'auto' },
  ])
})

test('matchesPattern：精确名、通配（含空串与换行）和大小写', () => {
  assert.equal(matchesPattern('docker_info', 'docker_info'), true)
  assert.equal(matchesPattern('docker_info', 'docker_info2'), false)
  assert.equal(matchesPattern('docker_info', 'docker'), false)
  assert.equal(matchesPattern('docker_*', 'docker_info'), true)
  assert.equal(matchesPattern('docker_*', 'docker_info_extra'), true)
  assert.equal(matchesPattern('docker_*', 'docker_'), true)
  assert.equal(matchesPattern('docker_*', 'docker'), false)
  assert.equal(matchesPattern('*', ''), true)
  assert.equal(matchesPattern('*', 'anything'), true)
  assert.equal(matchesPattern('*', 'line1\nline2'), true)
  assert.equal(matchesPattern('a*b', 'ab'), true)
  assert.equal(matchesPattern('a*b', 'a\nxxb'), true)
  assert.equal(matchesPattern('a**b', 'ab'), true)
  assert.equal(matchesPattern('*_info', 'docker_info'), true)
  assert.equal(matchesPattern('Docker_*', 'docker_info'), false)
  assert.equal(matchesPattern('工具_*', '工具_搜索'), true)
  assert.equal(matchesPattern('工具_*', '工具'), false)
  assert.equal(matchesPattern('', ''), true)
  assert.equal(matchesPattern('', 'x'), false)
  // 非字符串防御。
  assert.equal(matchesPattern(undefined, 'x'), false)
  assert.equal(matchesPattern('*', undefined), false)
})

test('matchesPattern：正则元字符全部按字面量处理', () => {
  assert.equal(matchesPattern('a.b', 'a.b'), true)
  assert.equal(matchesPattern('a.b', 'axb'), false)
  assert.equal(matchesPattern('a+b', 'a+b'), true)
  assert.equal(matchesPattern('a+b', 'aaab'), false)
  assert.equal(matchesPattern('(x)', '(x)'), true)
  assert.equal(matchesPattern('(x)', 'x'), false)
  assert.equal(matchesPattern('[a]', '[a]'), true)
  assert.equal(matchesPattern('[a]', 'a'), false)
  assert.equal(matchesPattern('a?', 'a?'), true)
  assert.equal(matchesPattern('a?', 'a'), false)
  assert.equal(matchesPattern('$^', '$^'), true)
  assert.equal(matchesPattern('a{2}', 'a{2}'), true)
  assert.equal(matchesPattern('a{2}', 'aa'), false)
  assert.equal(matchesPattern('x|y', 'x|y'), true)
  assert.equal(matchesPattern('x|y', 'x'), false)
  assert.equal(matchesPattern('a\\b', 'a\\b'), true)
  assert.equal(matchesPattern('a\\b', 'ab'), false)
  // 通配符与元字符混用：`*` 仍然是通配，其余按字面量。
  assert.equal(matchesPattern('v1.0.*', 'v1.0.2'), true)
  assert.equal(matchesPattern('v1.0.*', 'v1x0.2'), false)
})

test('resolveRule：无匹配与非法输入', () => {
  assert.deepEqual(resolveRule([], 'x'), { matched: false, summary: undefined, mode: undefined })
  assert.deepEqual(resolveRule(undefined, 'x'), { matched: false, summary: undefined, mode: undefined })
  assert.deepEqual(resolveRule('bad', 'x'), { matched: false, summary: undefined, mode: undefined })
  assert.deepEqual(resolveRule([{ match: 'other_*', summary: 'Other', mode: 'proxy' }], 'docker_info'), {
    matched: false,
    summary: undefined,
    mode: undefined,
  })
  assert.deepEqual(resolveRule([{ match: 'a', mode: 'bogus', summary: '  ' }], 'a'), {
    matched: true,
    summary: undefined,
    mode: undefined,
  })
})

test('resolveRule：按顺序叠加，summary 取最后非空，mode 取最后显式值（含 auto）', () => {
  const rules = [
    { match: 'docker_*', summary: 'Docker 容器', mode: 'proxy' },
    { match: 'docker_info', summary: '  Docker 信息  ' },
    { match: '*_info', mode: 'lazy' },
    { match: 'docker_info', summary: '   ', mode: 'auto' },
    { match: 'docker_info', summary: '' },
  ]
  assert.deepEqual(resolveRule(rules, 'docker_info'), {
    matched: true,
    summary: 'Docker 信息',
    mode: 'auto',
  })

  // 后续规则没有提供值时，保留之前的值。
  assert.deepEqual(resolveRule([{ match: 'a', summary: 'First', mode: 'lazy' }, { match: 'a' }], 'a'), {
    matched: true,
    summary: 'First',
    mode: 'lazy',
  })

  // 显式 auto 覆盖前值；非匹配规则不参与叠加。
  assert.deepEqual(
    resolveRule(
      [
        { match: 'x*', summary: 'X', mode: 'proxy' },
        { match: 'y*', summary: 'Y', mode: 'lazy' },
        { match: 'x*', mode: 'auto' },
      ],
      'x1',
    ),
    { matched: true, summary: 'X', mode: 'auto' },
  )
})

test('isHiddenByConfig：保留名与 keep 永远可见，规则按整体匹配', () => {
  const config = {
    mode: 'proxy',
    rules: [{ match: '*', summary: 'all', mode: 'proxy' }],
    keep: ['docker_start', 'logs_*'],
  }
  assert.equal(isHiddenByConfig(config, 'toolbox_open'), false)
  assert.equal(isHiddenByConfig(config, 'toolbox_call'), false)
  assert.equal(isHiddenByConfig(config, 'run_code'), false)
  assert.equal(isHiddenByConfig(config, 'docker_start'), false)
  assert.equal(isHiddenByConfig(config, 'logs_tail'), false)
  assert.equal(isHiddenByConfig(config, 'docker_info'), true)
  assert.equal(isHiddenByConfig(config, 'unknown_tool'), true)

  // 区分大小写；keep 中的首尾空白先被规范化。
  const exact = { rules: [{ match: 'Docker_*' }, { match: 'docker_build' }], keep: ['  docker_*  '] }
  assert.equal(isHiddenByConfig(exact, 'Docker_info'), true)
  assert.equal(isHiddenByConfig(exact, 'docker_info'), false)
  assert.equal(isHiddenByConfig(exact, 'docker_build'), false)
  // keep 的 docker_* 匹配不到大写的 Docker_build；规则 Docker_* 则命中它。
  assert.equal(isHiddenByConfig(exact, 'Docker_build'), true)

  // 非法输入按空配置处理，不抛异常。
  assert.equal(isHiddenByConfig({ rules: 'bad', keep: 'bad' }, 'docker_info'), false)
  assert.equal(isHiddenByConfig(null, 'docker_info'), false)
})

test('autoSummary：清理 Markdown 与空白为单行', () => {
  assert.equal(
    autoSummary('  Use   `docker_info`\n to inspect **containers**.  '),
    'Use docker_info to inspect containers.',
  )
  assert.equal(
    autoSummary('# Docker Tools\n\nUse **docker_info** to inspect `containers`.\n\n- Fast\n- Safe'),
    'Docker Tools Use docker_info to inspect containers. Fast Safe',
  )
  assert.equal(
    autoSummary('See [docs](https://example.com/a) and ![logo](img.png).'),
    'See docs and logo.',
  )
  assert.equal(autoSummary('```js\nconst x = 1\n```'), 'const x = 1')
  assert.equal(autoSummary('> quoted _text_ with ~~gone~~ and __bold__'), 'quoted text with gone and bold')
  assert.equal(
    autoSummary('1. First\n2. Second\n\n---\n\nEnd'),
    'First Second End',
  )
  // snake_case 标识符不被当作强调语法破坏。
  assert.equal(
    autoSummary('Pass **--flag** and use the `docker_info` tool; foo_bar_baz stays.'),
    'Pass --flag and use the docker_info tool; foo_bar_baz stays.',
  )
  assert.equal(autoSummary('   '), 'No summary.')
  assert.equal(autoSummary('  \n\t  '), 'No summary.')
  assert.equal(autoSummary('# '), 'No summary.')
  assert.equal(autoSummary(undefined), 'No summary.')
  assert.equal(autoSummary(null), 'No summary.')
  assert.equal(autoSummary(42), 'No summary.')
})

test('autoSummary：超长优先在句号处截断（英文句点与中文句号）', () => {
  assert.equal(autoSummary('First sentence. ' + 'x'.repeat(200)), 'First sentence.')
  assert.equal(autoSummary('第一句。' + '第二句'.repeat(100)), '第一句。')
  assert.equal(autoSummary('One. Two. ' + 'x'.repeat(200)), 'One.')
  // 句号刚好落在长度上限内。
  assert.equal(autoSummary('abcd. efgh', 5), 'abcd.')
  assert.equal(autoSummary('12345.abc', 6), '12345.')
  // 句号超出上限时不能使用，退回截断 + 省略号。
  assert.equal(autoSummary('aaa. ' + 'x'.repeat(100), 3), 'aa…')
  assert.equal(autoSummary('aaaaaaaaaaaaaaaaaaaa. bbbbbbbbbbbbbbbbbbbb', 10), 'aaaaaaaaa…')
  // 句子本身不超长时不截断。
  assert.equal(autoSummary('Short sentence. More.'), 'Short sentence. More.')
})

test('autoSummary：无合适句号时截断并补省略号，长度不超过上限', () => {
  const exact = 'a'.repeat(120)
  assert.equal(autoSummary(exact), exact)
  assert.equal(autoSummary('a'.repeat(121)), 'a'.repeat(119) + '…')

  const summary = autoSummary('a'.repeat(300))
  assert.equal(summary.length, 120)
  assert.equal(summary, 'a'.repeat(119) + '…')

  assert.equal(autoSummary('abcdefghij', 5), 'abcd…')
  assert.equal(autoSummary('abcdefghij', 5).length, 5)
  assert.equal(autoSummary('abcdefghij', 1), '…')
  assert.equal(autoSummary('abcdefghij', 2), 'a…')
  assert.equal(autoSummary('abcdefghij', 0), '')
  // 截断处是空白时先去掉尾部空白，再补省略号。
  assert.equal(autoSummary('ab cdef', 4), 'ab…')
  assert.equal(autoSummary('abcdefghij', 5).length <= 5, true)
})

test('summaryFor：规则摘要优先，空白回退到自动摘要', () => {
  const definition = { description: 'First sentence. ' + 'x'.repeat(200) }
  assert.equal(summaryFor(definition, { summary: '  自定义摘要  ' }), '自定义摘要')
  assert.equal(summaryFor(definition, { summary: 'First. Second.' }), 'First. Second.')
  assert.equal(summaryFor(definition, { summary: '   ' }), 'First sentence.')
  assert.equal(summaryFor(definition, {}), 'First sentence.')
  assert.equal(summaryFor(definition), 'First sentence.')
  assert.equal(summaryFor(definition, null), 'First sentence.')
  assert.equal(summaryFor({ description: '   ' }, { summary: '' }), 'No summary.')
  assert.equal(summaryFor(null, {}), 'No summary.')
  assert.equal(summaryFor(undefined), 'No summary.')
  assert.equal(summaryFor({ description: 'A short line.\nMore' }, { summary: '  keep  me ' }), 'keep  me')

  // 规则摘要不经过 120 字符截断。
  const long = '长'.repeat(150)
  assert.equal(summaryFor(definition, { summary: long }), long)
})
