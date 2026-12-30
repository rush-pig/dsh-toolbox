/**
 * 两个控制工具的原始 ToolDefinition 对象（不 import 任何宿主包）。
 * toolbox_open 返回完整用法；toolbox_call 仅在 proxy 模式下代理调度原工具。
 */

export const OPEN_TOOL_NAME = 'toolbox_open'
export const CALL_TOOL_NAME = 'toolbox_call'

const NO_OUTPUT_TEXT = 'Tool completed with no output.'

/**
 * @param {import('./runtime.js').ToolboxRuntime} runtime
 * @returns {{ openTool: object, callTool: object }}
 */
export function createToolboxTools(runtime) {
  const openTool = {
    name: OPEN_TOOL_NAME,
    description:
      'Open a stowed tool to get its full usage: the complete description and the JSON Schema of its parameters. ' +
      'Stowed tools are omitted from full declarations; the "Stowed tools" catalog in the system prompt lists only their names and short summaries. ' +
      'Call toolbox_open with the exact tool name, then follow the "How to call" instructions it returns. ' +
      'In PTC mode the tool\'s binding stays callable inside `run_code`: call `inspect(await tools.toolbox_open({ name: "..." }))` to show the usage, then in a later `run_code` step call the tool as `inspect(await tools.<name>({...}))` with arguments matching the returned schema, even though its TypeScript declaration is omitted to save context; if the binding is missing or the tool changed, call toolbox_open again. ' +
      'In native lazy mode the tool becomes available on the next step: call it directly then, never in the same step or batch as toolbox_open. ' +
      'In native proxy mode the tool stays unavailable directly: call it through toolbox_call with its name and arguments. ' +
      'toolbox_open itself is always directly available and does not need to be opened.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: {
          type: 'string',
          description: 'Exact tool name from the stowed tools catalog.',
        },
      },
      required: ['name'],
    },
    host: 'independent',
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined || agent === null) {
        throw new Error(`${OPEN_TOOL_NAME} requires a calling agent context.`)
      }
      return runtime.open(agent, args?.name)
    },
  }

  const callTool = {
    name: CALL_TOOL_NAME,
    description:
      'Call a stowed tool that is available only in proxy mode. Use this only for tools whose toolbox_open instructions say to use toolbox_call. ' +
      'Always call toolbox_open first to read the tool\'s full description and parameter schema. ' +
      'Pass the exact tool name in "tool" and an arguments object matching that schema in "arguments"; omit "arguments" or pass {} when the tool takes no arguments. ' +
      'The original tool\'s approval, guards, wrapping and timeout pipeline still apply, and its content blocks are returned unchanged. ' +
      'Do not use toolbox_call for toolbox_open, toolbox_call, directly visible tools, or lazy-mode tools: call those directly as instructed.',
    parameters: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          description: 'Exact name of a stowed tool whose toolbox_open instructions say to call it through toolbox_call.',
        },
        arguments: {
          type: 'object',
          additionalProperties: true,
          description: 'Arguments object matching the tool\'s parameter schema. Omit it or pass {} when the tool takes no arguments.',
        },
      },
      required: ['tool'],
    },
    host: 'independent',
    output: {
      schema: {},
      render: (_args, value) => (Array.isArray(value?.content)
        ? value.content
        : [{ type: 'text', text: NO_OUTPUT_TEXT }]),
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (agent === undefined || agent === null) {
        throw new Error(`${CALL_TOOL_NAME} requires a calling agent context.`)
      }
      return runtime.call(agent, args?.tool, args?.arguments ?? {}, exec)
    },
  }

  return { openTool, callTool }
}
