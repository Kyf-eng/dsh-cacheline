# `dsh-cacheline` v2 UI 升级方案与新会话交接文档

> 本文档承接已完成并提交的 v1（`main` 分支 `190db04`，186/186 测试全绿，已安装至本机 DSH `0.2.2-rc.5` Desktop），用于全新会话零损耗启动 **v2 前端视觉与交互全面重设计**。
> 完整交互参考草稿已备份至：`docs/reference/cache-panel-demo.html`。

---

## 1. 铁律与模型调度（严格沿用，禁止降档）

- **沟通风格**：全程说人话，向用户汇报时把技术/评审结论翻译成通俗日常中文。
- **模型调度规则**：
  - **Claude（前端 & UI/UX）**：
    - 较复杂前端/交互/响应式架构：`claude-fable-5-2`，`effort: "high"`
    - 常规前端编码、样式重写与前端 Review：`claude-opus-5-5`，`effort: "xhigh"`
  - **Codex（后端 / 协议 / Review）**：
    - 一般后端与协议补字段：`gpt-6.2-sol`，`reasoning_effort: "max"`
    - 深度交叉 Review / 复杂系统验收：`gpt-6.2-astra`，`reasoning_effort: "max"`
- **执行通道要求（用户已明确指示）**：
  - 大块编码或深度评审**不要走 180 秒超时的 MCP**，直接在后台运行本机 CLI：
    - Claude：`/Users/fky/.local/bin/claude -p --model <model> --effort <effort> --permission-mode auto < prompt.md`
    - Codex：`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex exec --sandbox <workspace-write|read-only> -m <model> -c model_reasoning_effort="max" -C /Users/fky/Developer/dsh-intelligenceUI ...`
- **工程红线（v2 同样 100% 不可突破）**：
  1. **绝不造假命中率与省钱额**：服务商缓存命中与净省金额严格来自真实 `usage` 与已核实费率（无上报/未核实显示 `—` 或老实标注）；本地逐字节匹配永远单独展示并明确标明“本地估算，不代表服务商计费”。
  2. **高风险片段防误动**：批准记录继续绑定 `(sectionName, sourcePlugin, reviewedRiskLevel, reviewedRiskReasons)`；高风险指令永不静默重排，撤销继续使用宿主的 scoped `undoToken`。
  3. **真实 DSH `0.2.2-rc.5` 兼容与隔离**：
     - React 组件绝不直接碰 Cordis `ctx`（全部通过 `inject.ts` 注入）；
     - 严格遵守 DSH `0.2.2-rc.5` 原生原语签名（`DisclosureRow` 受控、`Button` 无 `loading`、`Tag` 无 `size`、`SegmentedControl` 点击已选项不触发 `onChange`、`PropsLocale` 仅注入 `t`）；
     - 所有样式统一映射 `--dsw-*` 变量（亮/暗双主题兼容、零十六进制硬编码色、`check:client` 门禁全绿、`.dshcl_<6hex>_*` 隔离前缀、单份内联 CSS、卸载零样式泄漏）。

---

## 2. 用户已拍板的 v2 产品决策

对照 `docs/reference/cache-panel-demo.html` 顶部注释，以下 3 项已获用户明确批准：

1. **「提示词编译」右上角开关 = 编译总开关**：
   - 关闭时等效切到 `observe-only`（只做对比统计、发出去的提示词保持原样），下方三选一控件视觉降噪（`opacity: 0.45`）；
   - 打开时恢复用户上次选用的激活模式（`safe-context-only` 或 `with-approved-overrides`，默认 `safe-context-only`）；
   - 原 v1 的「保留尾部指令优先权（`preserveSuffixPrecedence`）」移入左下角「设置」弹窗的高级编译设置中，不再占据主视图。
2. **「临时加时锁」时长预设一键顺手开启**：
   - 点击 `15 分钟 / 30 分钟 / 1 小时 / 一直保持` 任意一档时，**未开锁状态直接打开加时锁并按该时长生效**；已开锁状态切换时长或点续期立即按新时长重设过期时间；
   - 底层依然严格受防反亏止损上限、缓存过期拦截、并发上限和熔断保护兜底；想停用时直接拨关右上角开关即可。
3. **点击「批准挪到最后」的分级风险确认**：
   - **低风险片段**：一键直接批准并自动切换到 `with-approved-overrides` 模式（与草稿一致的丝滑体验），横幅切换为「已批准 + 撤销」；
   - **中/高风险片段**（尤其命中 `imperative-rule` / `directive-language` / `positional-reference` 等）：弹出清晰的风险确认提示后再提交，守住不误改指令的红线；
   - **不可移动片段**（`complete-section` / `protected-anchor` / `instruction-section`）或已删除片段：不提供误导性批准按钮，如实解释原因。

---

## 3. 视觉体系与 3 页签改造蓝图

以 `docs/reference/cache-panel-demo.html` 为视觉与信息架构蓝本，完成向 DSH 原生体验的升级：

### 全局壳层与响应式
- **主题映射**：用 `--dsw-alias-bg-base` / `bg-layer-1..3` / `border-l1..l3` / `label-primary..tertiary` / `brand-primary` / `state-*` / `--dsw-focus-ring-*` 等变量精准还原草稿的克制灰阶、细分割线、超大等宽数字（`tabular-nums`）与 6px 极细进度条，同时确保 **亮色主题** 和 **暗色主题** 下对比度均达标。
- **容器查询响应式（`@container`）**：抽屉根容器声明 `container-type: inline-size`：
  - 宽态（`>= 620px`）：完整呈现草稿中的双列命中卡、左右分栏账本卡、三列健康总览卡与宽表格；
  - 窄态（`< 620px`，DSH 默认右侧栏约 `340px–520px`）：平滑切换单列堆叠与紧凑表头/横向可滚表格，零挤压截断。
- **极简顶栏**：左侧会话选择器（「跟随当前会话」+ 活跃会话列表），右侧实时状态圆点（`第 N 轮 · 刚刚更新` / `还没抓到请求` / 断线重连态）；如有连接异常或协议不兼容，在顶栏下方展示简洁状态条。
- **下划线式 3 页签**：`透视` / `保活与账本` / `健康度`（对应中英双语 `zh` / `en`）。
- **同步精修 `StatusPill`**：输入栏胶囊与 v2 抽屉视觉对齐（更克制的字重、等宽数字、统一语义色与状态圆环）。

### 页签 1：透视（`XRayTab`）
1. **顶部双列命中概览卡**：
   - 左：**服务商缓存命中**（大号 `xx.x%` 或 `—`、主色 6px 进度条、`read / total token 从缓存读取`、注脚「计费以服务商返回的数据为准」）；
   - 右：**本地前缀匹配**（大号 `xx.x%` 或 `—`、中性色 6px 进度条、`matched / total 字节和上一轮一字不差`、注脚「只是本地估算，不代表服务商计费」）。
2. **和上一轮对比**：
   - 三行同比例 Flex 布局（顶部计划缓存断点小旗 `1`/`2`/`3` + 中间 28px 分段条 + 底部 `▲ 首个差异` 指针）；
   - 5 项清晰图例：命中前缀 / 首个差异 / 没变，但被连带失效（`collateral`） / 新增或排在末尾 / 计划缓存断点；
   - 行动横幅：指出首个差异段及其导致后续多少连带失效量，提供「批准挪到最后」↔「已批准 + 撤销」（含模式未生效提醒、高风险二次确认、独立归因与不可移动说明）；
   - 若有工具定义漂移（`latestToolDrift.hasDrift`），以精简一行提示呈现，不喧宾夺主。
3. **提示词编译**：
   - 标题 + 右上角「发送前整理提示词」编译总开关 + 3 选 1 分段控件（只看不改 / 只动安全的内容 / 包括你批准的调整）+ 一句话白话解释。
4. **三合一提示词分段表**：
   - 列：`序` / `分段`（主名 + 次级来源/变量摘要 + 行内 `断点 N` / `已批准挪到最后` / `下一轮挪到最后` / `需重审` 标签） / `这一轮`（状态色块 + 命中 / 变了·首个差异 / 没变·被连带失效 / 新增 / 排在末尾） / 长度（字节数或明确标明 `~估算 token`）；
   - 支持点击/键盘与上方对比条联动选中，并保留撤销单个已批准规则的操作入口（例如行内悬停或标签旁小撤销按钮）。

### 页签 2：保活与账本（`KeepaliveLedgerTab`）
1. **缓存有效期卡**：大号倒计时（`3:42` / `已过期` / `服务商自管` / `—`）+ 右上角 `保活中 / 未保活` 状态胶囊 & 有效期来源（如 `有效期 5 分钟 · 内置规则/来自设置`）+ 进度条 + 底栏（`上次请求 HH:MM:SS` 与状态说明）。
2. **临时加时锁**：标题 + 开关 + 一句话说明 + 4 档分段按钮（`15 分钟 / 30 分钟 / 1 小时 / 一直保持`，点击即开启或切换续期；在已选中同档位时仍支持通过显式续期动作或非抑制按钮刷新）+ 状态圆点行。
3. **手动续期 + 熔断保护 + 最近续期**：
   - 连续续期指示格（`pips`，数量与 `keepaliveConfig.maxConsecutiveKeepalives` 同步）+ `已连续续期 X / Y 次` + 阻塞原因或预估单价 + 「立即续期」主按钮（严格读取 `session.manualProbe.eligible`）；
   - 熔断保护单行（`正常` 绿胶囊 / `已熔断` 警告胶囊 + 「重置熔断」按钮）；
   - **最近续期**日志（最多显示最近 4–8 条：时间、`自动`/`手动` 标签、读取 token、本次费用或失败原因）。
4. **账本与 Token 用量**：
   - 范围切换：`本会话` / `全部会话`；
   - 账本卡：左大号「净省」（当 `netSavingsUsd === null` 时显示已核算小计并诚实注明未计价/未上报轮次），右 3 条对比横条（`读缓存省下` / `写缓存多花` / `保活花费`）；
   - Token 用量 2 行表（`对话 N 轮` / `续期 M 次` × `输入 / 输出 / 缓存读取 / 缓存写入`）。
5. **底栏与独立「设置」弹窗**：
   - 左下角「设置」按钮打开 DSH 原生 `<Modal>`，集中收纳：
     - 保留尾部指令优先权（`preserveSuffixPrecedence`）；
     - 高级续命参数（最低缓存 token、连续上限、止损比例、并发上限、提前量、熔断阈值等）；
     - 每模型/中转站覆盖编辑器（保留 tri-state `inherit / clear / set`、`verified: false` 明确传值、未核实价格警示、`expectedPolicyRevision` 并发冲突横幅）。
   - 右下角「清零账本」采用草稿中的**内联二次确认**（`清零后找不回来。 [取消] [确认清零]`），并在打开确认时锁定当前范围与 `sessionId`。

### 页签 3：健康度（`HealthBoardTab`）
1. **总览卡**：3 列大数字（跟踪中 `N` 项 / 累计浪费 `X` token / 值得处理 `M` 项 · C 级及以下）+ 等级分布比例横条 + 图例（完整支持 `A / B / C / D / F` 五级，无某级时分布条不占空）。
2. **筛选与排序表**：
   - 工具栏：类型筛选（全部 / 分段 / 工具 / 消息）+ 「隐藏 A 级」勾选框；
   - 排序表头（带方向指示三角）：`评分` / `条目` / `失效次数` / `失效率` / `浪费 token`；
   - 每行含等级徽章 + 派生健康分 + 条目名 + 类型标签 + 简明一行原因（超出省略）+ 次数 + 迷你失效率条 + 浪费 token（价格已核实时附悬浮/次级美元）；点击条目仍可钻取至「透视」页签并定位高亮。

---

## 4. 极少量后端与协议补齐（Wave 1 — Codex `gpt-6.2-sol` max）

不动核心算法，仅在 `packages/dsh-plugin/src/shared/protocol.ts` 和 `packages/dsh-plugin/src/host/{runtime,keepalive-runner}.ts` 中新增纯只读展示字段：

1. **`SessionProbeLogEntry`**（加到 `SessionCachelineView.recentProbes: readonly SessionProbeLogEntry[]`，每会话保留最近 8 条内存环形队列）：
   ```ts
   export interface SessionProbeLogEntry {
     readonly atMs: number
     readonly trigger: 'auto' | 'manual'
     readonly status: 'success' | 'error' | 'aborted'
     readonly cacheReadTokens: number | null
     readonly costUsd: number | null
     readonly error: string | null
   }
   ```
   - 在 `keepalive-runner.ts` / `runtime.ts` 每次续期完成回调中记录一条（自动与手动区分清楚，仅在 `profile.verified && profile.pricing` 时填写 `costUsd`，否则为 `null`）。
2. **`SessionCachelineView.lastTurnAtMs: number | null`**：取自当前会话最近捕获轮次的 `capturedAtMs`，用于 TTL 卡底栏「上次请求 HH:MM:SS」。
3. **`SessionCachelineView.latestUsage: TokenUsage | null`**：取自当前会话最近完成轮次的 `usage`（只包含纯数字 token 桶，不含任何提示词正文），用于透视顶部「服务商缓存命中」的真实分子分母 `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`。
4. 同步更新 `client/validate.ts`、`client-fixtures.ts` 与宿主单测，确保协议 v1 向后兼容且严格校验通过。

---

## 5. 新会话分阶段执行路线

1. **阶段 1（后端轻量补字段）**：派 **Codex (`gpt-6.2-sol`, `max`)** 完成 `recentProbes`、`lastTurnAtMs`、`latestUsage` 与宿主单测，跑通 `pnpm --filter @dsh-cacheline/core test` 及宿主套件。
2. **阶段 2（v2 前端架构与交互规范）**：派 **Claude (`claude-fable-5-2`, `high`)** 对照 `docs/reference/cache-panel-demo.html` 和更新后的 `protocol.ts` 输出 v2 组件拆分、CSS token 映射、容器响应式断点和设置弹窗状态规范。
3. **阶段 3（v2 前端全面实现）**：派 **Claude (`claude-opus-5-5`, `xhigh`)** 后台重写 3 个页签、设置弹窗、抽屉壳层、`StatusPill` 精修、CSS Modules、选择器（含 `collateral` 状态 & 健康分/原因派生）、中英双语文案与全量前端测试。
4. **阶段 4（双模型联合验收 + 重新装入日常 DSH）**：
   - **Codex (`gpt-6.2-astra`, `max`)** + **Claude (`claude-opus-5-5`, `xhigh`)** 双路只读评审，修完全部 P0/P1/P2；
   - 全仓 `pnpm typecheck && pnpm build && pnpm test`（含 `check:client` 纯度/大小/CSS 隔离体检）+ 本机真实 DSH `0.2.2-rc.5` 端到端冒烟；
   - 重打本地持久化包到 `/Users/fky/.dsh/local-packages/dsh-cacheline/` 并通过 `/usr/local/bin/dsh plugin --profile desktop add ...` 覆盖更新到用户日常 DSH Desktop（提醒用户 `⌘Q` 重启生效），并整理提交 `git commit`。
