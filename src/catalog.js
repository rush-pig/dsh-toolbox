/**
 * 目录文本与完整用法文档的纯函数渲染。
 * 输出面向模型，统一使用英文。
 */

/**
 * 按 Unicode 码点比较两个目录条目（不是 UTF-16 码元）。
 * @param {{ name: string }} left
 * @param {{ name: string }} right
 * @returns {number}
 */
function compareByName(left, right) {
  const a = Array.from(left.name)
  const b = Array.from(right.name)
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const diff = a[index].codePointAt(0) - b[index].codePointAt(0)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

/** Program-side accessor for a PTC SDK binding (`tools.name` or `tools["name"]`). */
function bindingAccessor(name) {
  const text = typeof name === 'string' ? name : ''
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text) ? `tools.${text}` : `tools[${JSON.stringify(text)}]`
}

/**
 * 生成提示词里的工具箱目录：只含名字与一句话摘要，按名字码点排序。
 * 空数组（或没有合法条目）返回空串，调用方据此不注册提示词段。
 * @param {Array<{ name: string, summary?: string }>} entries
 * @param {{ programmatic?: boolean }} [options] programmatic=true 时按 PTC 说明调用方式。
 * @returns {string}
 */
export function buildCatalogText(entries, options = {}) {
  if (!Array.isArray(entries)) return ''
  const list = entries.filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.name === 'string')
  if (list.length === 0) return ''

  const sorted = [...list].sort(compareByName)
  const lines = sorted.map((entry) => `- \`${entry.name}\`: ${entry.summary ?? ''}`)

  const header = options?.programmatic === true
    ? [
      '# Stowed tools',
      '',
      'The tools below are stowed to save context. This catalog lists only their names and short summaries, not their full descriptions or parameter schemas; their TypeScript declarations are omitted from the SDK as well.',
      '',
      'Their program bindings remain available inside `run_code`. Before first use, call `inspect(await tools.toolbox_open({ name: "<tool>" }))` inside a `run_code` program to show the tool\'s full usage; then, in a later `run_code` step, call the tool as `inspect(await tools.<name>({...}))` with arguments matching the schema returned by `toolbox_open`. If the binding is missing or the tool changed, call `toolbox_open` again.',
    ]
    : [
      '# Stowed tools',
      '',
      'The tools below are stowed to save context. This catalog lists only their names and short summaries, not their full descriptions or parameter schemas.',
      '',
      'Before first use, call `toolbox_open` with the tool name to get its full usage. Then follow the instructions returned by `toolbox_open`: call the tool directly, or use `toolbox_call`, as instructed.',
    ]

  return [...header, '', ...lines].join('\n')
}

/**
 * 渲染一个工具的完整用法文档（完整描述与参数 Schema 均不截断）。
 * programmatic（PTC 收起）：声明已从 SDK 省略，按注入的说明在后续 run_code 步骤里调用。
 * lazy 且 active=false：明确要求下一步直接调用，不能与 toolbox_open 同批/同步调用。
 * lazy 且 active=true：直接调用。proxy：通过 toolbox_call 并给出示例。
 * 未知 mode 防御式按 proxy 处理，避免返回误导性的“直接调用”提示。
 * @param {{ name?: string, summary?: string, description?: string, parameters?: unknown, mode?: string, active?: boolean }} [definition]
 * @returns {string}
 */
export function renderToolDocs({ name, summary, description, parameters, mode, active, programmatic = false } = {}) {
  const effectiveMode = mode === 'lazy' ? 'lazy' : 'proxy'
  const schemaText = JSON.stringify(parameters ?? {}, null, 2) ?? '{}'

  let howToCall
  if (programmatic === true) {
    const access = bindingAccessor(name)
    howToCall = `This tool's TypeScript declaration is omitted from the SDK to save context, but its binding is available inside \`run_code\`. In a later \`run_code\` step, call it as \`inspect(await ${access}({...}))\` with arguments matching the schema above. If the binding is missing or the tool changed, call \`inspect(await tools.toolbox_open({ name: ${JSON.stringify(name)} }))\` again for the current schema.`
  } else if (effectiveMode === 'lazy') {
    if (active === true) {
      howToCall = `This tool is already active. Call \`${name}\` directly with arguments matching the schema above.`
    } else {
      howToCall = `This tool has been activated for lazy use. On the next step, call \`${name}\` directly with arguments matching the schema above. Do not call it in the same batch or same step as \`toolbox_open\`; it becomes available only on the next step.`
    }
  } else {
    howToCall = [
      `This tool is available only through the \`toolbox_call\` proxy; do not call \`${name}\` directly.`,
      'Invoke `toolbox_call` with the tool name in `tool` and the arguments object in `arguments`, for example:',
      `{"tool":"${name}","arguments":{...}}`,
    ].join('\n')
  }

  return [
    `Tool: ${name}`,
    `Summary: ${summary ?? ''}`,
    '',
    'Description:',
    description ?? '',
    '',
    'Parameters (JSON Schema):',
    schemaText,
    ...(programmatic === true
      ? ['', 'Note: in PTC mode the program binding validates this projected schema; parameters it omits (for example canonical confinement controls) are not accepted through this binding.']
      : []),
    '',
    'How to call:',
    howToCall,
  ].join('\n')
}
