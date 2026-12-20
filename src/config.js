/**
 * The plugin's config schema.
 *
 * schemastery is loaded through `lib/runtime.js` rather than a bare import:
 * the bare specifier resolves through the host's profile interception in most
 * compositions, and the runtime loader adds the packaged-asar / CLI fallbacks
 * for the cases where it does not. Top-level await is deliberate: the Loader
 * reads the exported `Config` only after this module finished evaluating.
 *
 * The stow fields (`enabled`, `mode`, `rules`, `keep`) are ordinary (not
 * volatile) fields. `configEditor.edit()` on an ordinary field restarts this
 * row, so `apply()` reads the freshly persisted `rules` again and re-declares
 * the tools.
 *
 * The disable-by-preset fields (`disableEnabled`, `disabled`) are `.volatile()`
 * on purpose (same semantics as dsh-tool-disable): the host updates the parsed
 * reference objects in place, so a settings edit reaches the already-mounted
 * row without remounting its fiber. Read them through `.get()` — see
 * src/disable-settings.js. `enabled` above is the STOW master switch; the
 * disable half's master switch is `disableEnabled` and must not be mixed up
 * with it.
 */
import { loadRuntime } from '../lib/runtime.js'

export let Config
{
  const zmod = await loadRuntime('@deepseek-ai/schemastery')
  const z = zmod.default ?? zmod
  // A fresh schema per use: no shared instance between the global field and
  // the per-rule override, so each can carry its own description.
  const Mode = () => z.union([z.const('auto'), z.const('lazy'), z.const('proxy')])
  Config = z.object({
    /** Master switch: false makes the plugin a complete no-op. */
    enabled: z.boolean().default(true).description('Master switch: false makes the toolbox a complete no-op.'),
    /** Global mode for hidden tools: auto | lazy | proxy. */
    mode: Mode().default('auto').description('Global mode for stowed tools: auto picks lazy or proxy per route, lazy activates the tool for the next step, proxy calls it through toolbox_call.'),
    /**
     * Hide rules, applied in order. Empty (the default) hides nothing and
     * registers no extra tool.
     */
    rules: z.array(z.object({
      /** Exact tool name or a glob containing `*`. */
      match: z.string().min(1).required().description('Exact tool name or glob with * (for example "docker_*"); rules apply in order.'),
      /** One-line catalog summary; without it the tool's own description is used. */
      summary: z.string().max(500).description('One-line catalog summary for matched tools; omit to derive it from the tool description.'),
      /** Per-rule override of the global mode; no default. */
      mode: Mode().description('Per-rule mode override (auto, lazy or proxy); omit to inherit the global mode.'),
    })).default([]).description('Hide rules applied in order: any matching rule stows the tool. Empty means the plugin does nothing.'),
    /** Exact names or globs that always stay visible; wins over `rules`. */
    keep: z.array(z.string()).default([]).description('Exact names or globs that always stay visible; keep wins over rules.'),
    /**
     * Master switch of the disable-by-preset half (volatile): false lifts /
     * never applies `tools.restrict({ deny })`, while the `disabled` table is
     * kept. Independent of the stow `enabled` switch above. Default true.
     */
    disableEnabled: z.boolean().default(true).volatile().description('Master switch for hiding disabled tools per preset: false lifts every restriction but keeps the disabled table.'),
    /**
     * Agent-preset id (or the `"*"` fallback) → model-facing tool names that
     * preset must not see (volatile). Unknown keys are ignored; unknown tool
     * names are reported and skipped, never fatal. Independent of stow `rules`.
     */
    disabled: z.dict(z.array(z.string())).default({}).volatile().description('Agent-preset id (or "*" fallback) to tool names hidden from that preset; independent of the stow rules.'),
  })
}
