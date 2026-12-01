# DSH `0.2.2-rc.5` 真实接口摸底备忘录（Phase 0）

> 调研来源：Codex (`gpt-6.2-astra`, `reasoning_effort: "max"`, `sandbox: "read-only"`) 实地检查本机 `/usr/local/bin/dsh`（`0.2.2-rc.5`）完整解包源码与清单。
> 适用阶段：Phase 1～4 架构与编码的唯一真实接口基准。

---

## 1. 本机安装路径与运行时底座

- **CLI 入口**：`/usr/local/bin/dsh` → `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`
- **解包源码与包目录**：`/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/@deepseek-ai/`
- **核心依赖版本**：
  - `@deepseek-ai/cordis`: `4.1.0`
  - `@deepseek-ai/schemastery`: `3.19.0`
  - `react` / `react-dom`: `^18.2.0`
  - UI 组件库为 **`@deepseek-ai/dsh-client-ui-primitives`**（注意：并不存在 `@soffits/dsh-ui-kit`）
  - 槽位契约库为 **`@deepseek-ai/dsh-client-ui-slots`** + **`@deepseek-ai/dsh-client-ui-renderer/client`**

---

## 2. 插件打包规范（`package.json.dsh`、`cordis.patch.yml` 与本地调试）

### 2.1 `package.json.dsh` 清单结构
源码位于 `@deepseek-ai/dsh-package-manifest/src/types.ts`（同一包允许同时声明 `bundle` 和 `client` 多种角色）：

```ts
interface DshManifest {
  manifestVersion?: 1
  bundle?: {
    platforms?: string[]          // 如 ['darwin', 'linux', 'win32']，省略表示全平台
    patch: string | string[]      // 唯一必填项，如 './cordis.patch.yml'
    listedByDefault?: boolean     // 默认 true，控制插件市场/列表是否默认可见
  }
  profile?: { bundles?: string[] }
  client?: {
    platform: string              // Web / Desktop 统一为 'web'
    inject?: string[]             // 声明依赖的「包名」（非 Cordis 服务名）
    immediately?: boolean         // 可选：是否提前至第一阶段加载
    external?: string[]           // 非基线的外部模块精确请求路径
  }
}
```

### 2.2 入口导出与 `cordis.patch.yml`
- **Host 入口**：普通 npm 主入口 `exports["."].default = "./lib/index.js"`（没有 `dsh.host` 字段）。
- **Client 入口**：`exports["./client"].default = "./lib/client.js"` + `dsh.client.platform = "web"`。
- **`cordis.patch.yml`**（参考官方 `dsh-experimental-cot-translation-bundle`）：
  ```yaml
  - insert:
      - id: cacheline
        name: 'dsh-cacheline'
  ```

### 2.3 本地安装与热重载
- 本地打包好的插件安装命令：
  ```sh
  /usr/local/bin/dsh plugin --profile "$PROFILE" add /absolute/path/to/dsh-cacheline
  ```
- 主目录解析顺序：显式配置 → `$DSH_HOME` → `~/.dsh`。
- 启用/禁用通过 `setBundleEnabled`（更新 profile `package.json` 的 `dsh.profile.bundles`）与 `setPluginEnabled`（写入 `cordis.patch.yml` 的 `disabled`）管理。
- **注意**：修改本地 `link:` 代码后需要重新 build 并重启/重载进程（配置 HMR 不会自动重编译 `.ts`）。

### 2.4 Cordis 4.1.0 写法与零泄漏清理
- 插件导出：`name`、`inject`（Cordis 服务名数组）、`Config`（TS 类型 + 同名 `@deepseek-ai/schemastery` schema）、`apply(ctx, config)`。
- **推荐清理范式（参考 `dsh-command-compact`）**：
  使用生成器版 `ctx.effect(function* () { yield drainInFlight; yield unregister }, 'cacheline:...')`——卸载时按**逆序**执行，先注销钩子/定时器，再等待/中止所有在途续命请求，天然避免竞态泄漏。

---

## 3. System Prompt 与 Tools 组装管道

### 3.1 `ctx.systemPrompt`（`@deepseek-ai/dsh-system-prompt`）
- 核心方法：`section()`、`context()`、`variable()`、`tools()`、`assemble()`、`refreshContext()`、`renderPrompt()`。
- 关键事件：
  ```ts
  'system-prompt/assemble'(
    this: Scoped<SystemPrompt>,
    assembly: PromptPresentation,
    context: AssembleContext,
    next: () => Promise<PromptPresentation>,
  ): Promise<PromptPresentation>
  'system-prompt/change'(): void
  ```
- **实测能力与边界**：
  1. **可安全重排/改写普通 System 段落**：在 `'system-prompt/assemble'` 中 `await next()` 后，可对返回的 `sections` 重新排序（将已放行的动态段挪到尾部），`renderPrompt()` 会按新顺序插值 `{{variables}}` 并以 `\n\n` 拼接。
  2. **边界保护**：带有 `complete: true` 的完整段会在瀑布流之后被还原为唯一段落，必须尊重；同时**不应**擅自将 System 指令移入 `contexts`（那会把角色从 `system` 变成持久化 `user` 快照，可能改变语义）。
  3. **归因边界（重要适配点）**：`ScopedLayers` 是私有的，公开 API **不会**告诉我们每段 `section` 是哪个 Cordis 插件注册的；监听钩子只能看到解析后的 `{ name, text, interpolate? }` 和变量值。
  4. **旁路动态注入（`dsh-time-context` 实证）**：部分内置插件（如时间上下文）不走 `ctx.systemPrompt`，而是在 `'agent/pre-step'` 中往消息流追加带 `source: { kind: 'time-context', form: 'snapshot', sections: [{ name, text }] }` 的用户消息！
  - **应对策略**：归因引擎双管齐下——同时追踪 `system-prompt/assemble` 的 `section.name` 与 `llm/stream` 消息里的 `message.source.kind` / `sections[].name`，精确定位首次变化的**本地字节/字符偏移量 + 段落名/消息来源**；辅以内置常见 DSH 段落名映射表 + 可选贡献者元信息，绝不编造未知来源的插件名。

### 3.2 `ctx.tools`（`@deepseek-ai/dsh-tools`）
- **工具顶层顺序**：DSH 已默认按工具名做区域无关的 code-unit 确定性排序，且支持部署级 `toolOrder`（带 `<unlisted-tools>` 占位符）。
- **嵌套 JSON Schema 键名顺序**：`dsh-tools` 在 `describe()` 后使用 `structuredClone` 拷贝参数，且后续 `llm/stream` 收到的请求是 **deep-frozen** 的，目前没有通用的跨插件嵌套 Schema 改写钩子。
  - **应对策略**：`packages/core` 的 `linker` 仍完整实现确定性工具排序与递归 Schema 键排序（供核心编译/单测/合作工具提供方使用）；在 DSH 宿主层对第三方黑盒工具 Schema 做**变更检测与红牌预警**。

---

## 4. LLM 管道（`ctx.llm`）、真实 `usage` 与静默续命

### 4.1 `ctx.llm` 拦截与请求结构（`@deepseek-ai/dsh-llm`）
```ts
export interface GenerateOptions<Purpose extends string = LlmRequestPurpose> {
  provider: string
  model: string
  reasoningEffort?: ReasoningEffortId
  messages: RequestMessage[]
  system?: string
  tools?: ToolSchema[]
  toolHistory?: ToolHistory
  temperature?: number
  maxTokens?: number
  stop?: string[]
  signal?: AbortSignal
  sessionId?: Branded<'SessionId'>
  purpose?: Purpose
}

// 拦截钩子（可观察请求、包裹 next() 读取 usage/finish，但 next() 不接收替换 options，且 loop 请求已 deep-freeze）
'llm/stream'(
  this: LlmRuntime,
  options: GenerateOptions,
  next: () => AsyncIterable<StreamChunk>,
): AsyncIterable<StreamChunk>
```
- 可通过 `isAgentLoopRequest(options)` 精准识别真实 Agent 对话请求，与我们自己的静默续命探测区分开（续命请求使用自定义 `purpose`，如 `'cacheline-keepalive'`）。
- **重要细节**：Agent Loop 发出的请求通常已把 System Prompt 放在 `messages` 里，重放时切勿重复填写顶层 `system` 字段。

### 4.2 真实 `TokenUsage` 口径（严守不造假红线）
```ts
export interface TokenUsage {
  inputTokens: number        // 仅未命中缓存的输入 token！
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number   // 缓存命中读取 token
  cacheWriteTokens?: number  // 缓存写入创建 token
  reasoningTokens?: number
}
```
- **原生 DeepSeek Messages (`dsh-llm-deepseek`)**：映射 `input_tokens` / `output_tokens` / `cache_read_input_tokens` / `cache_creation_input_tokens`（保留显式 `0`；不解析 Chat Completions 的 `prompt_cache_hit_tokens`）。
- **Anthropic / OpenAI / 自定义中转站 (`dsh-llm-pi-ai`)**：`mapUsage()` 仅在 `cacheRead > 0` 或 `cacheWrite > 0` 时输出对应字段，缺失时**无法区分“真实为 0”还是“中转站未上报”**。
- **命中率计算**：与 DSH 原生 `UsagePill` 保持严格一致：
  `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`；若路由未上报缓存字段，则明确显示“未知 / 未上报”，**绝不填 0 伪造**；若账本无法确认真实价格与缓存回报，自动禁用该路由的自动花钱续命。

### 4.3 Anthropic `cache_control` 断点能力边界
- `dsh-llm-pi-ai` 当前仅暴露配置级 `cacheRetention`（`'none' | 'short' | 'long'`）与协议能力标记（`cacheControlFormat`、`supportsCacheControlOnTools`），其扩展钩子 `'llm-pi-ai/request-headers'` 仅允许改请求头，**不支持任意指定块级 `cache_control` 位置**。
- `dsh-deepseek-llm-api-extensions` 仅允许附加**新的顶层 JSON 字段**，禁止覆盖已有字段（不能覆盖 `stream`、`messages`、`tools`）。
- **应对策略**：`packages/core` 完整实现显式断点规划与 `cache_control` 标注（保持跨宿主纯核心完整能力），在 DSH `0.2.2-rc.5` 宿主层则优先把稳态前区/动态尾区整理干净，并读取/提示当前 provider 的 `cacheRetention` 配置状态。

### 4.4 后台静默续命（Keepalive）真实落地方案
**100% 可行，且 DSH 提供了极佳的原生安全锁！**
1. **快照捕获**：在 `'llm/stream'` 捕获每个 `sessionId` 最新一次 `isAgentLoopRequest(options)` 的完整逻辑输入（`provider`、`model`、`reasoningEffort`、`messages`、`tools`、`toolHistory`，剥离旧 `signal`）。
2. **原生空闲排他锁**：续命前调用 **`agent.runMaintenance(async (signal) => ...)`**（`@deepseek-ai/dsh-agent`）：
   - 同步抢占空闲所有权；若会话正在生成或有其他维护任务，立即抛出异常放弃续命；
   - 期间对外 `agent.status` 保持 `'idle'`，若用户突然发消息，会安全排队等待本次短探测结束；
   - 因此必须给续命探测设置严格超时（如 10～15s），绝不让用户发消息卡顿。
3. **静默最小流探测**：`GenerateOptions` 不支持 `stream: false`，统一直接调用 **`ctx.llm.stream({ ...snapshot, maxTokens: 1, signal, purpose: 'cacheline-keepalive' })`** 并静默消费到终态 `finish`：
   - 绕过 `dsh-agent-loop`，**零写入聊天记录、零触发工具循环、零污染会话日志、零触发 `dsh-llm-retry`**；
   - 鉴权由已注册的 adapter（`resolveAuth` / `resolveApiKey`）自动完成，自动复用用户当前凭据与中转站配置；
   - 默认原样重放捕获的逻辑输入（避免破坏 DSH 日志可重建不变量）；如特定中转站拒绝无追加消息的重放，支持在路由策略中启用极短兜底探测模板；
   - 同时捕获 `throw` 异常与 `{ type: 'finish', reason: 'error' | 'aborted' }`，触发熔断停续。

---

## 5. 会话、活跃聚焦、休眠感知、持久化与 `/cacheline` 命令

- **会话与 Agent 查询**：`ctx.sessions.list()/get()`、`ctx.agents.list()/get()`、`agent.status: 'idle' | 'running'`、`ctx.on('session/event', ...)`（`turn/start`、`turn/end`、`step/start`、`step/end`）、`ctx.on('agent/status', ...)`。
- **窗口聚焦与休眠感知（重要适配点）**：
  - Host 侧无法直接知道用户当前在看哪个会话标签，且 Electron `main.js` 未向插件暴露 `powerMonitor.on('suspend')` 或系统空闲时间。
  - **稳妥方案（客户端租约心跳）**：Client 插件订阅 `ctx.sessions.onScreen`（DSH 原生暴露的当前屏幕会话 ID！）+ 浏览器 `document.visibilityState` + `window` focus/blur，定期向 Host 发送短有效期租约（如每 10s 续签、25s 自动过期）。一旦切走窗口、最小化、关闭前端或 Mac 休眠，心跳中断 → 租约自动过期 → Host 立即停止自动续命！
- **持久化存储**：使用 `ctx.storage`（`json` 后端 `kv.open({ name: 'cacheline', version: 1, tables: ['ledger', 'overrides'], hasGlobal: true, layout: 'per-record' })`）或 `ctx.storageDomain`，单文件原子写入（注意 JSON 后端无跨进程文件锁）。
- **斜杠命令 `/cacheline`**：`ctx.commands.register({ name: 'cacheline', description, handler })`，返回 `{ kind: 'success', text }`；**原生支持 Desktop GUI 与交互式 `dsh` CLI**（不进入模型上下文；仅 UI-less/ACP 无人值守模式无斜杠命令界面）。

---

## 6. 前端 UI 插件架构、原生槽位与 Host↔Client 通信

### 6.1 槽位与零 `ctx` 注入范式
- Client 插件导出 `export const inject = ['slots', 'sessions', 'remote', 'sidebarRight', 'sidebarRightTabs', 'locale']` 与 `apply(ctx)`。
- 通过 `ctx.slots.inject(slotName, () => ctx.slots.register({ name, id, order, inject: (sessionId) => ({ hooks, actions }) }, Component))` 向 React 注入只读外部 store (`getSnapshot`/`subscribe`) 和动作闭包——**React 组件彻底零接触 `ctx`**。

### 6.2 推荐落点（精准复用 DSH 原生位置）
- **状态胶囊（Status Pill）**：
  - 发现 DSH `dsh-client-ui-chat` 已在 **`conversation.composer.dock`**（输入框正下方胶囊栏）渲染了原生的 `activity`（order 0）和 `usage`（order 1）胶囊。
  - Cacheline 注册全新 `id: 'cacheline', order: 2` 到 **`conversation.composer.dock`**（与原生 `usage` 胶囊和平共存，补充显示实时 TTL 倒计时圆环、一键加时锁、最新命中率与净省钱额；也支持可选挂载到右上角 `conversation.session.header.utilities`）。
- **X 光诊断台（3 页签抽屉）**：
  - DSH 原生右侧面板已非常成熟（参考 `dsh-client-ui-plan`）：
    1. 用 `ctx.sidebarRightTabs.register({ id: 'dsh-cacheline', kind: 'cacheline', title: ... })` 注册右侧栏页面类型；
    2. 用 `sidebar.right.pane.tab`（key `'dsh-cacheline'`）渲染 3 页签 X 光诊断台正文，用 `sidebar.right.pane.tab.title` 渲染标题栏；
    3. 点击胶囊时调用 **`ctx.sidebarRight.openTab('cacheline')`** 丝滑滑出右侧抽屉！

### 6.3 Host ↔ Client 通信
- **标准推荐通道**：
  - 一元调用 & 动作指令：`@deepseek-ai/dsh-typert-protocol`（`TypertRemoteService` / `@Remote`）挂载到 `dsh-api-gateway`（浏览器经 HTTP POST `api/<namespace>/<method>` 调用），或使用 `ctx.connection.fetch.register(...)` 注册精确 `/api/cacheline/*` 路由。
  - 实时状态推送：`@Remote({ mode: 'stream' })` 走 `/api/remote.mux` WebSocket（配 `RemoteSnapshotStream<Snapshot, Delta>`），或 `ctx.webServer.register(...)` 提供原生 `text/event-stream` SSE。

### 6.4 样式、主题与客户端打包格式
- **UI 组件**：直接复用 `@deepseek-ai/dsh-client-ui-primitives`（`Tag`、`StateDot`、`Switch`、`SegmentedControl`、`Modal`、`Toast` 等）+ CSS Modules，无需引入 Tailwind。
- **主题 CSS 变量**（自动跟随 `body[data-ds-dark-theme]` 浅/深色切换）：
  `--dsw-alias-label-primary`、`--dsw-alias-label-secondary`、`--dsw-alias-bg-layer-1`、`--dsw-alias-border-l2`、`--dsw-alias-state-done-primary`、`--dsw-alias-state-error-primary`、`--dsw-alias-chart-system`、`--dsw-alias-chart-tools`、`--dsw-alias-chart-messages`、`--dsw-radius-sm`、`--dsw-font-family`。
- **Browser 产物格式（硬要求）**：
  `./lib/client.js` **不能**是带顶层 `import/export` 的普通浏览器 ESM，必须是 classic script，调用：
  ```js
  window.__ModuleLoader__.load({
    id: 'dsh-cacheline',
    factory: require => {
      var module = { exports: {} };
      var exports = module.exports;
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
      // ... CJS body, CSS 通过 <style data-plugin="dsh-cacheline" data-plugin-css="..."> 注入 ...
      return module.exports;
    }
  });
  ```
  样式标签带上 `data-plugin="dsh-cacheline"`，DSH 模块加载器卸载插件时会自动清理 DOM 样式，零残留。

---

## 7. 系统提示词顺序与模型表现保护策略（重要实证结论）

对本机 DSH `0.2.2-rc.5` 全部内置 `systemPrompt.section()` / `systemPrompt.context()` 注册点逐一排查后，确认 DSH 自身在 `dsh-system-prompt/src/index.ts` 中维护了严格的中心化顺序表（`SECTION_ORDERS` 与 `CONTEXT_ORDERS`）：

- **前区（`-1000` ～ `900`）**：`HARNESS_IDENTITY`、`DEPLOYMENT_PERSONA_PREFIX`、`PLAN_POLICY`、`TEAM_POLICY`、`PTC_ONLY`、`FILE_REFERENCE`
- **中区（`1000` ～ `5000`）**：各类 `TOOL_*` 工具规范、`MCP_SERVERS`（`3100`）、`TOOLS_SDK`（`5000`）
- **尾区（`9000` ～ `10200`）**：`DELIVERABLE_FILE_REFERENCES`、`STRUCTURED_OUTPUT`（`9900`）、`HARNESS_SOURCE`、`WEB_SURFACE`、`DEPLOYMENT_PERSONA_SUFFIX`（`10200`）

**关键洞察**：模型对指令存在明显的**位置偏好与就近覆盖效应（recency bias / instruction hierarchy）**。如果为了保缓存而盲目把规则型段落（例如 `plan:policy`、`STRUCTURED_OUTPUT`、`deployment:persona-suffix` 或第三方带强指令约束的段落）乱调顺序，确实可能削弱指令遵循度或反转覆盖优先级。

因此 `packages/core/src/linker.ts` 严格执行以下**不降智保缓存铁律**：
1. **默认保守模式（`safe-context-only`）**：默认**绝不自动移动**任何规则/策略/人格/输出格式段，也**绝不自动移动**未知第三方黑盒段；仅对显式声明为纯事实动态上下文（`volatility: 'dynamic-context'` / `reorderSafe: true`）且不含强指令约束的段落自动后移。
2. **稳定分道 + 尾区锚点保护**：
   - 稳态区内与动态区内分别严格保持原始相对顺序（stable partition，绝不打乱同区段落顺序）；
   - 默认开启 **`preserveSuffixPrecedence: true`**，即使将动态段后移，也会安放在 `STRUCTURED_OUTPUT` / `deployment:persona-suffix` 等高优先级尾锚点**之前**，不抢占最后一条强指令的近因权重；
   - 遇到 `complete: true` 段落时完全跳过重排；绝不擅自把 `system` 段落改塞进 `user` 角色 `contexts`。
3. **语义风险评级（`low` / `medium` / `high`）+ 诊断优先**：
   - 对每个造成缓存失效的段落自动评估移动风险：纯事实状态为 `low`、混合上下文+指引（如部分 `mcp:*`）为 `medium`、含强约束指令/交叉引用（如 `MUST`/`NEVER`/`必须`/`禁止`/`上述`/`以下`）或属核心策略锚点为 `high`；
   - 高风险段标红提示“**不建议移动顺序，建议修复变量或插件本身**”；低/中风险黑盒段交由用户确认放行，并支持一键秒级撤销；
   - 提供全局 **`observe-only`（仅诊断不改顺序）** 开关，零改动即可享受完整 X 光定位与静默续命。
