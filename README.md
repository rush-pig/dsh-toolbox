# dsh-toolbox

一个插件管理模型可见的工具，每个工具有三态：

- **可见**：正常提供给模型。
- **收起**：收进工具箱省上下文。模型在 Stowed tools 目录里只看到名字和摘要，需要时先用 `toolbox_open` 取完整用法，再按模式调用原工具。
- **禁用**：按会话模式（Agent 预设）彻底隐藏。宿主的 `tools.restrict({ deny })` 让它从模型工具列表消失，不出现在工具箱目录里，也不能通过 `toolbox_open` / `toolbox_call` 取回。

原来的 `dsh-tool-disable` 已并入本插件。

## 安装与迁移

本包是 Host + Client 的 DSH bundle。安装后只需启用 `toolbox` 一行；不要同时启用旧的 `dsh-tool-disable`。

从旧插件迁移：

1. 在工具箱面板里按原来每个预设的禁用名单设置好「禁用」并保存；
2. 停用 `dsh-tool-disable`；
3. 确认 profile 中 `toolbox.config.disabled` 与旧 `tool-disable.config.disabled` 一致。

旧插件的 `enabled` 对应本插件的 `disableEnabled`，不要混用；本插件顶层的 `enabled` 仍是「收起工具」的总开关。旧插件目录与配置可以保留作回滚。

**从旧版升级**：旧版会给 Agent 选一个自定义根来收起工具，而 DSH 的根选择不会被后装的插件撤销（dispose 也不会回退）。升级后仍在运行的旧 Agent 会继续被这个旧根挡住，无法在同一会话内切到 PTC；请重启 Host 或新建会话重建 Agent，仅重载插件不够。新会话由 DSH 直接选根：原生根用 `tools.restrict`，PTC 根过滤 SDK 声明。

## 面板

打开 **设置 → 工具箱** 或插件详情页。页面只有「基本设置」和「可用工具」：

- 工具行左侧显示工具名、紧挨名称的字符数（如 `1,164 字符`）和 Host 根据**工具原始描述**自动生成的一句话摘要，右侧是三段式选择：**可见 / 收起 / 禁用**。字符数是模型可见定义（名称 + 描述 + 参数）的长度，悬停可看统计口径；没有有效统计时不显示。
- 「禁用作用域」选择实际预设时，列出该预设的工具；选择「全局兜底（所有预设）」时，列出全局工具与所有预设工具的并集。
- 实际预设下的「禁用」= 该预设自己的名单或 `"*"` 名单命中；选「可见 / 收起」会清掉该工具的禁用。若它来自 `"*"`，面板会先确认，因为会同时影响所有预设。
- 收起是全局设置，对所有预设生效。收起走 `rules` / `keep`，禁用走 `disabled` 名单；禁用优先于收起。
- 顶部统计当前作用域的「共 N 个 · 可见 x · 收起 y · 禁用 z」，不随搜索变化；搜索匹配工具名、摘要、原始描述。
- 所有改动先进入同一个草稿，点顶部或底部的「保存并生效」一起保存；有未保存更改时刷新会确认。成功后写回 profile、立即应用到当前 Host，并刷新工具目录。
- 面板不提供自定义描述、规则、keep 或预设名单的文本框；这些高级字段仍可手写 YAML。

关闭「启用工具箱」只暂停「收起」，「禁用」仍独立生效；`disableEnabled: false` 则暂停「禁用」。两者都不会删除配置：列表继续显示已配置的三态，可继续编辑，总开关重新打开后恢复生效。

## 配置

profile 中 `id: toolbox` 的配置示例：

```yaml
enabled: true                 # 收起工具总开关
mode: auto                    # 全局默认：auto | lazy | proxy
rules: []                     # 收起规则；空 = 不收起任何工具
keep: []                      # 永远保持可见，优先于 rules
disableEnabled: true          # 禁用工具总开关（仅 YAML）
disabled:                     # 预设 id（或 "*" 全局兜底）→ 禁用工具名
  standard:
    - pwsh
    - schedule_create
  "*":
    - enter_worktree
    - exit_worktree
```

高级收起规则也可以写成：

```yaml
rules:
  - match: "docker_*"           # 精确名或含 * 的 glob
    summary: "Docker 容器管理"    # 可选；模型侧目录摘要
    mode: proxy                  # 可选；覆盖全局 mode
  - match: "docker_info"
    mode: lazy
keep: ["docker_start"]
```

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 仅控制收起；`false` 时暂停收起，配置保留 |
| `mode` | `auto` / `lazy` / `proxy` | `auto` | 收起的全局模式 |
| `rules[].match` | string | 必填 | 工具名或含 `*` 的 glob；按顺序叠加，命中即收起 |
| `rules[].summary` | string | 无 | 只影响模型侧工具箱目录的一句话摘要；不写则由工具描述自动生成 |
| `rules[].mode` | `auto` / `lazy` / `proxy` | 无 | 覆盖全局 `mode` |
| `keep` | string[] | `[]` | 精确名或 glob；命中的工具永不收起 |
| `disableEnabled` | boolean | `true` | 仅控制禁用；`false` 时撤销/不施加限制，`disabled` 保留；改动后需重载插件行 |
| `disabled` | Record<string, string[]> | `{}` | 预设 id 或 `"*"` → 彻底禁用的工具名；`"*"` 被所有预设继承 |

`rules` 叠加：任何 `match` 命中即收纳；摘要取最后一条非空 `summary`，模式取最后一条显式 `mode`，都没有则用全局 `mode`。面板里的「收起 / 可见」只增删精确工具名规则或 keep：普通精确规则可直接撤销；通配或带自定义 `summary` / `mode` 的规则保留，用精确 keep 保护可见性，尽量不破坏高级配置。删除命中目标的通配 `keep` 时，会给当前其他命中的工具补精确 keep，未来新注册工具不再受被删通配项保护。

`disabled` 与 `rules` / `keep` 相互独立；面板保存 `disabled` 时不会清空 `rules` / `keep`，保存收起设置也不会丢禁用名单。`run_code`、空名、重复项会被清理；未知或当前不存在的工具名会保留在配置里，Host 在应用限制时跳过并给出警告（这类残留项无法从面板清除，只能改 YAML）。

## 禁用工具的边界

- 限制注册在每个 live Agent 自己的作用域，只过滤它继承的层（预设/全局工具）。Agent 自己注册的委派/控制工具不受禁用影响，也不在本面板按预设/全局兜底展示的目录里。
- 一个 Agent 的名单 = 所属预设自己的名单 ∪ `"*"`，不会因预设自己有名单就跳过全局兜底。
- `run_code` 是 PTC 呈现入口，不能禁用。
- 被禁用的工具不会出现在模型工具列表、Stowed tools 目录，也不能被 `toolbox_open` / `toolbox_call` 打开或代理。
- 切换禁用名单立即热更新 live Agents；保存统一配置时，若同时改了普通字段导致插件行重载，新实例会从持久化配置重建同一份名单。
- 支持 DSH 原生工具模式和 PTC 智能体模式（DSH 0.4.1 起默认）。禁用名单在两种模式下都通过 Agent 作用域的 `tools.restrict({ deny })` 生效；PTC 下禁用面板从注册层列出程序可调用的工具，不再只看到 `run_code`。
- PTC 下 Agent 自己层注册的工具不受 `restrict` 影响；`run_code` 不能禁用，也不出现在禁用目录里。

## 模式（原生根）

| 模式 | 工具声明 | 调用方式 |
| --- | --- | --- |
| `lazy` | `toolbox_open` 返回完整用法并把工具名从 deny 移除 | 下一步重新出现在声明里，直接调用 |
| `proxy` | 始终隐藏；`toolbox_call` 调用期间临时解除本插件的 deny（其他限制仍生效） | 用 `toolbox_call({ tool, arguments })` 间接调用原工具（仅原生根） |

`auto` 按每个工具的模型路由能力选择：声明了 `toolUpdate` 选 `lazy`，否则 `proxy`。规则级显式 `mode` 优先于全局；全局显式 `lazy` / `proxy` 时强制生效。`lazy` 在支持 `toolUpdate` 的路由上靠原生 `defer_loading` + tool-addition 保持提示词前缀；强制用在旧路由上会改变前缀、缓存失效。`proxy` 不改工具声明，任意路由都保留前缀。插件行重载或配置修改、会话中途新增 MCP 工具都可能让缓存失效。

原生根的收起和两种模式下的禁用都通过 Agent 作用域的 `tools.restrict({ deny })` 生效；PTC 根的收起改为只过滤 SDK 声明（见下节），工具箱不替换宿主的根注册表。因此同一会话在原生工具模式与 PTC 智能体模式之间切换会立即生效：`tools/change` 后重新识别当前根，控制工具随之增减（PTC 只注册 `toolbox_open`）。被禁用的工具优先于收起，不会进入收起目录，也不能被 `toolbox_open` / `toolbox_call` 取回。

## PTC 智能体模式

DSH 0.4.1 起 Web 和桌面端默认会话模式是 PTC：模型只直接调用 `run_code`，其他工具由系统提示词里的 TypeScript SDK 声明。工具箱在 PTC Agent 上：

- **收起**：不改注册和限制，程序绑定 `tools.<name>` 始终存在；插件在 `system-prompt/assemble` 阶段把收起工具的 TypeScript 声明从 `tools:sdk` 提示词段里剔除，只留下目录里的名字和摘要。`toolbox_open` 返回完整用法（描述和 JSON Schema）作为普通工具结果注入上下文，不改提示词、不装/撤限制、不改工具声明。`run_code` 只向模型展示 `inspect(...)` 的输出，所以目录和工具说明统一示例为 `inspect(await tools.toolbox_open({ name: "<tool>" }))`，模型随后在后续 `run_code` 步骤里用 `inspect(await tools.<name>({...}))` 调用。打开工具不会更新任何系统提示词段（不会触发整段 `tools:sdk` 重发）；缓存是否命中仍由模型和路由决定。规则里的 `mode` 在 PTC 下不生效（包括显式 `proxy`），不注册 `toolbox_call`。
- **禁用**：仍走 `tools.restrict({ deny })`；面板读取 PTC 预设的工具时改用注册层（`tools.visible` / `getRegistration`）枚举，兼容 0.4.1 的 `run_code` 单一入口。
- **刷新**：`tools/change`（含根切换）、`turn/start`、`step/end` 和每步目录渲染时都会重新计算目录快照；目录段顺序早于 `tools:sdk`，所以每步的 SDK 过滤用的是当前快照。按 Agent 动态增减的工具集合不发 `tools/change`，会在下一次目录渲染/步骤边界刷新；`toolbox_open` 也会现场核验当前定义并拒绝已撤下的工具。
- **边界**：程序绑定不依赖 SDK 声明，所以模型即使没先 `toolbox_open`，理论上也能按名字直接调用收起工具（参数可能不符）；目录会明确提示先读用法。Agent 自己层注册的工具（包括与继承层同名的覆盖）不会被过滤，也不进目录。只隐藏 `tools:sdk` 的声明，工具自带的独立提示词指引（如 read 的 guidance 段）不随收起变化，仍会留在提示词里。`toolbox_open` 的说明按读取时的当前定义生成；PTC 绑定按步骤固定，若读取后工具被替换或移除，下一步调用可能失败，重新 `toolbox_open` 即可。规则、可见工具集合或配置变化时 `tools:sdk` 仍会变一次；若 DSH 的 SDK 文本格式无法识别，插件原样保留声明（功能正常，只是不省上下文）。
- **模式切换**：同一会话可以在原生与 PTC 预设之间切换，控制工具与工具声明由新根接管（旧版已带自定义根的存量 Agent 除外，见「安装与迁移」）。DSH 0.4.1 已移除内置 `cordis` 预设，旧 `disabled.cordis` 名单需要在面板里迁到 `standard`（API 会给出警告）。

## 关闭与卸载

- 关闭收起：关掉「启用工具箱」或设 `enabled: false`。已收纳工具恢复直接可见，收起配置保留。
- 关闭禁用：在 YAML 设 `disableEnabled: false` 并重载；已施加的限制撤销，`disabled` 保留。
- 卸载插件：路由、监听、控制工具和收起/禁用限制都会回收，被包裹 Agent 恢复全部工具，无需重启会话。
