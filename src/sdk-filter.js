/**
 * PTC stow prompt filter (internal module used by runtime.js).
 *
 * Under a PTC root every visible registration stays callable from a program
 * as `tools.<name>`; the TypeScript declarations in the `tools:sdk` system
 * prompt section are documentation only. PTC stow therefore leaves the
 * registration (and its program binding) in place and removes only the
 * tool's declaration block from that section. `toolbox_open` injects the
 * full usage as a normal tool result, so opening a tool never changes the
 * system prompt.
 *
 * The section format is owned by DSH's PTC SDK renderer. Parsing is strict:
 * if any block does not match the expected shape the section is returned
 * unchanged (declarations stay visible, functionality is preserved).
 */
import { isPtcRecord } from './stow.js'

/** Heading that starts one tool declaration block rendered by DSH. */
const HEADING_LINE = /^Available `run_code` tool `(.+)`:$/gm

/**
 * Recover the tool name from the first line of a signature fence.
 * Rendered as `tools.<identifier>: (...) => ...` or `tools["<name>"]: ...`.
 */
function toolNameFromAccessorLine(line) {
  const identifier = /^tools\.([A-Za-z_$][A-Za-z0-9_$]*):/.exec(line)
  if (identifier !== null) return identifier[1]
  const bracket = /^tools\[("(?:[^"\\]|\\.)*")\]:/.exec(line)
  if (bracket === null) return undefined
  try {
    const name = JSON.parse(bracket[1])
    return typeof name === 'string' && name.length > 0 ? name : undefined
  } catch {
    return undefined
  }
}

/**
 * Split the rendered `tools:sdk` section into its fixed prefix (instructions
 * and shared preamble) plus one block per declared tool.
 *
 * @param {unknown} text
 * @returns {{ prefix: string, blocks: Array<{ name: string, text: string }> } | undefined}
 *   undefined when there are no tool blocks or a block cannot be parsed safely.
 */
export function splitSdkToolBlocks(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined
  // Anchor on the final signature fence of every tool block. A tool
  // description is single-line prose and may itself start with the heading
  // text; only a real signature fence proves where a block ends.
  const records = []
  let cursor = 0
  while (cursor < text.length) {
    const fenceStart = text.indexOf('\n```ts\n', cursor)
    if (fenceStart === -1) break
    const lineStart = fenceStart + '\n```ts\n'.length
    const lineEnd = text.indexOf('\n', lineStart)
    if (lineEnd === -1) return undefined
    const name = toolNameFromAccessorLine(text.slice(lineStart, lineEnd))
    if (name === undefined) {
      cursor = fenceStart + 1
      continue
    }
    const closeStart = text.indexOf('\n```', lineEnd)
    if (closeStart === -1) return undefined
    const closeEnd = closeStart + '\n```'.length
    if (closeEnd !== text.length && text[closeEnd] !== '\n') {
      cursor = closeStart + 1
      continue
    }
    records.push({ name, fenceStart, fenceEnd: closeEnd })
    cursor = closeEnd
  }
  if (records.length === 0) return undefined

  const blocks = []
  let searchFrom = 0
  let prefixEnd
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    HEADING_LINE.lastIndex = searchFrom
    const heading = HEADING_LINE.exec(text)
    if (heading === null || heading.index >= record.fenceStart) return undefined
    const headingName = heading[1].replaceAll('\\`', '`')
    // DSH collapses whitespace in the heading but keeps the exact name in the
    // signature's bracket accessor.
    if (headingName !== record.name && headingName !== record.name.replace(/\s+/g, ' ').trim()) return undefined
    if (index === 0) {
      prefixEnd = heading.index
    } else if (text.slice(searchFrom, heading.index) !== '\n\n') {
      return undefined
    }
    blocks.push({ name: record.name, text: text.slice(heading.index, record.fenceEnd) })
    searchFrom = record.fenceEnd
  }
  if (searchFrom !== text.length) return undefined
  const prefix = text.slice(0, prefixEnd)
  if (!prefix.endsWith('\n\n')) return undefined
  if (prefix + blocks.map((block) => block.text).join('\n\n') !== text) return undefined
  return { prefix, blocks }
}

/**
 * Remove declaration blocks for tools matched by `shouldHide`. The input is
 * returned unchanged when the section is unparseable or nothing is hidden.
 *
 * @param {unknown} text
 * @param {(name: string) => boolean} shouldHide
 * @returns {string}
 */
export function filterSdkText(text, shouldHide) {
  if (typeof text !== 'string') return text
  const parsed = splitSdkToolBlocks(text)
  if (parsed === undefined) return text
  let hidden = 0
  const kept = []
  for (const block of parsed.blocks) {
    let hide = false
    try { hide = typeof shouldHide === 'function' && shouldHide(block.name) === true } catch { hide = false }
    if (hide) hidden += 1
    else kept.push(block.text)
  }
  if (hidden === 0) return text
  if (kept.length === 0) return parsed.prefix.replace(/\n+$/, '')
  return parsed.prefix + kept.join('\n\n')
}

/**
 * Apply the PTC stow filter to one prompt presentation for its Agent.
 * Native Agents, unwrapped Agents and non-PTC presentations pass through.
 */
export function filterPtcAssembly(runtime, assembly, context) {
  try {
    if (assembly === null || typeof assembly !== 'object' || !Array.isArray(assembly.sections)) return assembly
    const agent = runtime.agentForContext(context)
    if (agent === undefined) return assembly
    const record = runtime.controllerFor(agent)
    if (record === undefined || !isPtcRecord(record)) return assembly
    const stow = record.stow
    if (stow === undefined || stow === null) return assembly
    const index = assembly.sections.findIndex((section) => section?.name === 'tools:sdk')
    if (index === -1) return assembly
    const section = assembly.sections[index]
    if (typeof section?.text !== 'string' || section.text.length === 0) return assembly
    const shadowed = stow.shadowed instanceof Set ? stow.shadowed : new Set()
    const shouldHide = (name) => runtime.isHidden(name) === true && !shadowed.has(name)
    const text = filterSdkText(section.text, shouldHide)
    if (text === section.text) return assembly
    const sections = [...assembly.sections]
    sections[index] = { ...section, text }
    return { ...assembly, sections }
  } catch (error) {
    try { runtime.report(`cannot filter the PTC tool SDK (${error instanceof Error ? error.message : String(error)})`) } catch { /* report is best effort */ }
    return assembly
  }
}
