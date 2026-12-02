# `dsh-cacheline` 项目规划与交接文档

> 本文档用于在全新会话中零损耗承接项目上下文。前期完整调研与 `/grill-me` 决策记录见原会话 `8363367d-7331-4516-91f2-8807aa534468`。

---

## 1. 团队角色、沟通要求与模型调度铁律

- **你的角色**：本项目的**总代理（主代理）**，统一与用户交接、把控架构与验收、调度 Codex MCP 和 Claude MCP。
- **沟通风格（铁律）**：**全程说人话**！尤其在转述 Codex 的技术分析、排查结果或报错时，务必把硬核底层术语翻译成通俗易懂的日常中文再向用户汇报。
- **模型调度规则（用户明确指定，严格遵守）**：
  - **Claude MCP（`claude_claude-mcp`，负责前端 & UI/UX）**：
    - 常规前端编码：`model: "claude-opus-5-5"`, `effort: "xhigh"`
    - 较复杂前端/交互架构：`model: "claude-fable-5-2"`, `effort: "high"`
  - **Codex MCP（`codex_codex-mcp`，负责后端 / Research / Review）**：
    - 一般后端编码：`model: "gpt-6.2-sol"`, `reasoning_effort: "max"`
    - Review / Research / 复杂系统问题：`model: "gpt-6.2-astra"`, `reasoning_effort: "max"`

---

## 2. 本机已核实环境

- **工作目录**：`/Users/fky/Developer/dsh-intelligenceUI`（Git 仓库已就绪，Phase 0～4 全部完成；当前 **186/186** 测试全绿）
- **OS**：macOS
- **Node**：`v24.21.0`
- **pnpm**：`12.18.0`
- **已安装 DSH**：`/usr/local/bin/dsh` — 版本 **`0.2.2-rc.5`**（Electron + CLI 打包版本）

---

## 3. 产品定位与已拍板设计决策

**项目名称**：`dsh-cacheline`（按**直接可开源 + 上架 DSH 插件市场**的标准开发，含 `dsh.bundle` 清单、完整测试与中英双语文档）

**一句话定位**：面向 DeepSeek Harness（DSH）的**多插件提示词保缓存编译器 + 内鬼定位 X 光台 + 防反亏静默续命引擎**。

| 决策项 | 已拍板方案 |
| :--- | :--- |
| **目标模型商** | **多模型通吃**：DeepSeek、Anthropic（Claude）、OpenAI、自定义中转站全支持；按模型商自动适配 TTL、显式缓存断点（如 Anthropic `cache_control`）与价格表，支持用户手动覆盖中转站参数。 |
| **缓存续命（Keepalive）执行方式** | **后台静默续命**：复用上一轮逐字节完全一致的前缀（System + Tools + 历史消息），仅在末尾附极短探测并设 `max_tokens: 1`、`stream: false`；绕过 Agent 工具循环，用完即焚，**绝不写入聊天记录或会话历史**。 |
| **续命防反亏刹车** | **智能省钱守卫**：① 缓存 token 达门槛（默认 ≥ 15k）且为短 TTL 服务商才自动待命（DeepSeek 官方长缓存默认关闭自动续命，可手动开）；② 数学止损封顶（默认最多连续续 3 次，费用严格低于过期重写成本）；③ 感知窗口活跃/电脑休眠自动停；④ 一键**“临时加时锁”**手动强制续命。 |
| **多会话并发控制** | **聚焦保护**：默认只自动保「当前正在看的 1 个活跃会话」；后台会话默认不续，除非手动点过“加时锁”；全局并发硬上限默认 3 个会话（可配置）。 |
| **前缀编译力度** | **分级自动编译**：① 100% 语义安全的优化全自动（工具顺序 & JSON Schema 键名确定性规范化、明确静态/动态片段分道到稳态前区与动态尾区、自动在交界处打显式缓存断点）；② 拿不准语义优先级的第三方黑盒插件**不擅自改动**，标红报出“第几号 token 被哪个插件炸了”，由用户一键放行移至动态尾区（支持秒级撤销）。 |
| **前端界面（v1）** | **极简状态胶囊 + 抽屉式“缓存 X 光诊断台”**：输入框/顶栏一颗药丸（命中率 % + TTL 倒计时圆环 + 一键加时锁 + 已省金额）；点开抽屉含 3 个页签（① 前缀 X 光色块条与抓内鬼 + 一键修复；② 续命控制与净省钱账本；③ 插件缓存健康榜）；同时提供 `/cacheline` 命令兼容纯终端。 |
| **底层架构分层** | **原生 DSH 插件 + 两层硬解耦**（pnpm workspace）：`packages/core`（纯 TS、零 DSH 依赖，可独立单测与未来跨工具复用）+ `packages/dsh-plugin`（极薄 Cordis 宿主层 `host/` + React 前端 `client/`，严格遵守 DSH 铁律：React 组件零直接访问 Cordis `ctx`，状态与动作经由 Inject Factory 传入）。 |

### 必须守住的工程红线
1. **绝不造假命中率**：真实缓存读写数严格以模型商返回的 `usage` 为准；本地仅计算“前缀一致率”与“首个差异偏移量”用于定位内鬼，在界面明确区分。
2. **续命 4 道安检门**：发送前检查 `未在生成中` + `快照前缀仍为最新` + `未超止损/休眠` + `未超全局并发配额`；中转站报错时自动熔断停续，不刷屏。
3. **热重载/卸载零泄漏**：Cordis `ctx.effect` / dispose 必须彻底清理所有定时器、事件订阅与缓存句柄。

---

## 4. 仓库结构目标

```text
/Users/fky/Developer/dsh-intelligenceUI
├── package.json                  # pnpm workspace 根配置
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── README.md / README.zh-CN.md
├── docs/
│   ├── PLAN.md                   # 本规划与交接文档
│   └── dsh-0.2.2-api-notes.md    # Phase 0 产出：本机 DSH 0.2.2-rc.5 真实接口备忘录
└── packages/
    ├── core/                     # @dsh-cacheline/core
    │   ├── src/
    │   │   ├── types.ts
    │   │   ├── providers.ts      # 多模型 TTL、费率表与探测模板兜底
    │   │   ├── linker.ts         # 稳态/动态分道、工具规范化、显式断点注入
    │   │   ├── blame.ts          # 逐轮前缀 Diff + 精确到插件/偏移量的归因引擎
    │   │   ├── keepalive.ts      # 盈亏止损状态机 + 多会话聚焦保护 & 并发锁
    │   │   └── ledger.ts         # 净省钱账本与插件健康度评级
    │   └── test/                 # Vitest 全量单测
    └── dsh-plugin/               # dsh-cacheline（含 dsh.bundle manifest）
        ├── package.json
        ├── src/
        │   ├── host/             # Cordis apply(ctx)、systemPrompt/llm 钩子、静默续命、/cacheline
        │   ├── client/           # StatusPill、XRayDrawer（3 页签）、Inject Factory
        │   └── shared/           # host <-> client 契约类型
        └── test/
```

---

## 5. 分阶段执行路线与当前进度

- [x] **Phase 0（已完成）：真实接口验明正身**
  - 已由 **Codex (`gpt-6.2-astra`, `reasoning_effort: "max"`, `sandbox: "read-only"`)** 实地核实本机 `/usr/local/bin/dsh`（`0.2.2-rc.5`）完整源码，结果已沉淀至 `docs/dsh-0.2.2-api-notes.md`。
- [x] **Phase 1（已完成）：纯核心引擎 (`packages/core`)**
  - 已初始化 pnpm workspace 与 TypeScript / Vitest 工程；
  - 已由 **Codex (`gpt-6.2-sol`, `max`)** 完成零依赖核心模块 `types` / `providers` / `linker` / `blame` / `keepalive` / `ledger`；
  - 已由 **Codex (`gpt-6.2-astra`, `max`)** 完成两轮深度 Review（共揪出并修复 6 个 P1 + 10 个 P2 边界隐患），45 项 Vitest 单测全部通过，`typecheck` / `build` 零报错。
- [x] **Phase 2（已完成）：DSH 宿主适配层 (`packages/dsh-plugin/src/host`)**
  - 已由 **Codex (`gpt-6.2-sol`, `max`)** 完成 `storage`、`keepalive-runner`、`runtime`、`commands`（`/cacheline` 11 个子命令）、`http-bridge`（4 条 `/api/cacheline/*` 路由含防背压 SSE）与 Cordis 4.1.0 入口 `index.ts`；
  - 已由 **Codex (`gpt-6.2-astra`, `max`)** 对照本机真实 Cordis 4.1.0 / DSH `0.2.2-rc.5` 源码完成深度 Review（揪出并彻底修复 2 个 P0 真实启动崩溃 + 11 个 P1 + 全部 P2 隐患）；
  - 已通过 **58 项单测/集成测试**（`46 core + 12 host`）以及 **本机真实 DSH `0.2.2-rc.5` Cordis `4.1.0` + `dsh-system-prompt` + `dsh-storage-json` + `dsh-commands` 真机挂载 / 热重载 / 零泄漏卸载实测**。
- [x] **Phase 3（已完成）：前端胶囊与 X 光诊断台 (`packages/dsh-plugin/src/client`)**
  - 已由 **Claude (`claude-fable-5-2`, `high`)** 完成前端状态管理（SSE 实时流 + 断线重连 + 活跃会话 / 焦点心跳租约）与 X 光色块条/抽屉交互架构设计；
  - 已由 **Claude (`claude-opus-5-5`, `xhigh`)** 实现原生输入框状态胶囊（`conversation.composer.dock`，`id: 'cacheline', order: 2`）、原生右侧 3 页签抽屉（`ctx.sidebarRightTabs` + `sidebar.right.pane.tab` / `tab.title`：前缀 X 光 / 续命与账本 / 健康榜）、零直接 `ctx` 的 Inject Factory、327 条中英双语文案（`zh` / `en` 键完全对齐），以及面向 `window.__ModuleLoader__.load` 的 classic-script 浏览器产物打包器与纯度体检脚本；
  - 恢复并补齐 `packages/dsh-plugin/package.json` 的 `./client` 导出与 `dsh.client` 清单声明。
- [x] **Phase 4（已完成）：跨模型联合验收与开源打包**
  - 已由 **Codex (`gpt-6.2-astra`, `max`)** + **Claude (`claude-opus-5-5`, `xhigh`)** 对照本机真实 DSH `0.2.2-rc.5` 源码完成双路只读深度评审，并在两波修复中彻底根治全部 P0/P1/P2 缺陷（包括过期缓存手动续命止损守卫、风险绑定动态片段放行与作用域撤销、CSS Modules `.dshcl_<hash>_*` 隔离与单份内联、`DisclosureRow` 严格受控属性对齐 rc.5、多标签页焦点 `ownerId+generation` 防误释放、`hostInstanceId+revision+policyRevision` 并发秩序、以及快照提示词脱敏）；
  - 全仓库通过 **`pnpm typecheck` + `pnpm build`（含 `check:client` 纯度/大小/CSS 隔离体检，`lib/client.js` 154,064 B / 17,309 B CSS 76 个隔离类）+ `pnpm test`（186/186 全绿：51 core + 135 dsh-plugin）**；
  - 已补齐根仓库与子包的 MIT `LICENSE` 与中英双语 `README.md` / `README.zh-CN.md`，验证 `@dsh-cacheline/core@0.1.0` 与 `dsh-cacheline@0.1.0` 真实 `pnpm pack` 产物完整（含 `workspace:* -> 0.1.0` 自动重写、必需 peer `@deepseek-ai/dsh-llm`、`cordis.patch.yml`、`lib/host/*`、`lib/client.js`），并通过 **本机真实 DSH `0.2.2-rc.5` 宿主 + 客户端联合端到端挂载 / 实时同步 / 热重载 / 零泄漏卸载冒烟实测**。

---

## 6. 交接运维备忘（供新会话总代理参考）

1. **前序会话记录**：初始调研与 `/grill-me` 见 `8363367d-7331-4516-91f2-8807aa534468`；Phase 0～2 实施与真机冒烟见 `04cd98e5-f734-4449-9c7a-a794e4ed85ac`。
2. **用户补充要求**：调用 MCP 时给足时间、不要为了省时间截断答案（用户不赶时间）；Antigravity MCP 单次传输上限为 3 分钟，因此给 `timeout_seconds: 175` 并在需要时通过 `session_id` + `*_reply` / `fork` 完整续接，绝不降档模型或缩水内容。
3. **本机 DSH 参考源码路径**：`/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/@deepseek-ai/`（重点参考 `dsh-client-ui-chat/src/client/chat/StatsPills.tsx`、`dsh-client-ui-plan/src/client/index.ts`、`dsh-client-ui-plan/lib/client.js`、`dsh-client-ui-theme/src/styles/design-platform.css`、`dsh-client-modules/src/client/manifest.ts`）。
4. **前后端已定案接口**：见 `packages/dsh-plugin/src/shared/routes.ts` 与 `packages/dsh-plugin/src/shared/protocol.ts`（4 条 `/api/cacheline/*` 路由 + `CachelineStateSnapshot` / `FocusHeartbeatPayload` / `CachelineActionPayload`）。
