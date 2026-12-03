# @kyf-eng/dsh-cacheline

English | [简体中文](./README.zh-CN.md)

**Prompt-cache compiler, prefix X-ray blame workbench, and anti-loss silent keepalive engine for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) (`>=0.2.2-rc.5 <0.3.0`).**

When multiple plugins run together in DeepSeek Harness, a single timestamp, dynamic workspace snippet, or shuffled tool schema early in the system prompt can silently bust your entire KV cache on every turn—wasting tokens and increasing time-to-first-token. And on short-TTL providers (such as Anthropic's 5-minute sliding cache), stepping away for six minutes lets a warm 100k-token prefix go cold.

`@kyf-eng/dsh-cacheline` fixes both problems natively inside DSH with strict semantic safety rails and zero fabricated metrics.

![Prefix X-ray blame, one-click move to end, and silent keepalive in DSH Cacheline](https://raw.githubusercontent.com/Kyf-eng/dsh-cacheline/main/docs/media/demo.gif)

---

## Installation

Requires **DeepSeek Harness `>=0.2.2-rc.5 <0.3.0`** (Desktop or Web).

### Option 1: DSH CLI (npm)

1. Quit DeepSeek Harness completely if installing into Desktop.
2. Add the plugin to your profile (`desktop` or `web`):

   ```bash
   dsh plugin --profile desktop add @kyf-eng/dsh-cacheline
   ```

3. Relaunch DeepSeek Harness. You will see the **Cacheline** status pill in the composer dock and **Cacheline** in the right sidebar tabs.

### Option 2: DSH Plugin Market (Discover Tab)

1. In DSH, open **Plugins → Experimental plugins** and enable **Custom plugin indexes**.
2. Switch to the **Discover** tab, click **Add index source**, and paste:

   ```text
   https://kyf-eng.github.io/dsh-cacheline/index.json
   ```

3. Select **Cacheline** (`@kyf-eng/dsh-cacheline`) and click **Install**.

> **Upgrading from local `dsh-cacheline@0.1.0`**: Quit DSH, run `dsh plugin --profile desktop remove dsh-cacheline`, then run `dsh plugin --profile desktop add @kyf-eng/dsh-cacheline`. Persisted ledger totals, approved overrides, and settings are stored under DSH's `'cacheline'` storage domain and are kept intact.

---

## What's Inside (v2 Workbench)

### 1. Tiered Prefix Compiler & Master Switch
- **Master compiler switch (`Tidy the prompt before sending`)**: Toggle prompt compilation on or off in one click. Turning it off switches cleanly to `Observe only` (prompts are sent untouched while X-Ray still diffs every turn); turning it back on restores your last active compile mode (`Safe changes only` or `Include approved changes`).
- **Automatic meaning-preserving canonicalization**: Stabilizes tool ordering and nested JSON Schema key order, moves explicitly safe dynamic context into the tail, and plans provider-appropriate explicit cache breakpoints (e.g., Anthropic `cache_control: { type: "ephemeral" }`).
- **Tiered risk confirmation + scoped Undo**:
  - **Low-risk plain data**: One-click *Approve move to end* immediately enables override mode and provides a one-click *Undo* banner.
  - **Medium / High-risk segments** (imperative `MUST`/`NEVER` rules, guidance wording, positional `above`/`below` references, or mixed MCP blocks): Opens a risk review modal before moving anything, and binds your approval to `(sectionName, sourcePlugin, reviewedRiskLevel, reviewedRiskReasons)`—if a plugin later escalates a segment's risk, the approval automatically pauses for re-review.
  - **Immovable anchors** (`complete` sections, protected anchors, tool instructions): Never moved, with plain-language explanations instead of misleading buttons.

### 2. Responsive 3-Tab Right Sidebar Workbench + Composer Status Pill
- **Composer Dock Status Pill**: Shows live provider-reported hit rate (or `Not reported`—never a fake `0%`), cache lifetime state/countdown, one-click **Overtime Lock**, and verified net savings.
- **Pinned-Header 3-Tab Drawer** (adapts via `@container` between narrow `340–520px` sidebars and wide `>= 620px` panes, with `i` info tooltips keeping headers uncluttered):
  1. **X-Ray (`透视`)**: Side-by-side **Provider-reported hit** (billing truth) vs. **Local prefix match** (byte-level comparison), proportional segment strip with breakpoint flags and first-difference caret, tool schema drift alert, master compiler switch, and unified prompt segment inspector.
  2. **Keepalive & ledger (`保活与账本`)**: Live cache TTL countdown card, **one-click Overtime Lock duration presets** (`15 min`, `30 min`, `1 h`, `Until stopped`), manual **Renew now** with streak pips and pre-send cost quote, circuit-breaker status/reset, **Recent renewals** activity stream, `This session` / `All sessions` net-savings ledger, 2-row token usage table (turns vs. renewals), and inline two-step ledger reset confirmation.
  3. **Health (`健康度`)**: Cross-session contributor overview (`Tracked`, `Wasted so far`, `Worth fixing`), `A–F` grade distribution bar, kind filter + `Hide A grades`, sortable table, and one-click drill-in back to the exact segment in X-Ray.
- **Standalone Settings Modal (`设置`)**: Houses *Keep tail instructions last* (`preserveSuffixPrecedence`), 8 keepalive guard thresholds, and a per-model/relay tri-state override editor (`Inherit / Clear / Custom`) with `Pricing verified` spend gating and `expectedPolicyRevision` concurrency conflict protection.

### 3. Anti-Loss Silent Keepalive Engine
- **Zero chat pollution**: Sends byte-identical `max_tokens: 1`, `stream: false` probes outside the agent tool loop—nothing is ever appended to conversation history.
- **4-gate safety guard**:
  1. Blocks probes while generating, on stale snapshots, or after a sliding cache has already expired.
  2. **Mathematical anti-loss cap**: Requires minimum cached tokens (default `15,000`), verified pricing with a real cache-read discount, max consecutive renewals (default `3`), and strictly caps cumulative renewal spend below cold-cache rebuild cost.
  3. **Multi-tab focus lease**: Auto-keepalive warms only the single active, visible, focused session (`ownerId` + monotonic `generation`) unless **Overtime Lock** is enabled; global concurrency cap defaults to `3`.
  4. **Circuit breaker**: Trips automatically after consecutive upstream failures and cools down safely.
- **Multi-provider profiles**: Built-in profiles for **DeepSeek** (provider-managed cache, auto-keepalive off by default unless locked), **Anthropic** (5-minute sliding TTL + explicit breakpoints), **OpenAI** (implicit prefix caching), and **Custom Relays** (conservative unverified defaults—never guesses official pricing from model names).

### 4. Terminal-First `/cacheline` Command
Full diagnostics and control in CLI / headless sessions:

```text
/cacheline [status]                      Show current session hit rate, TTL, lock, savings, and mode
/cacheline xray                          Inspect latest local byte match, culprit, and tool drift
/cacheline lock [minutes]                Engage Overtime Lock (optional duration in minutes)
/cacheline unlock                        Release Overtime Lock
/cacheline mode <observe|safe|approved>  Switch prompt compiler mode
/cacheline approve <sectionName>         Approve a risk-bound dynamic section override
/cacheline undo <sectionName>            Undo or revoke an approved dynamic section override
/cacheline board                         Show top contributors by cache health grade
/cacheline ping                          Run a guarded manual keepalive renewal
/cacheline reset [session|all]           Clear session or global ledger records
/cacheline help                          Show command help
```

---

## Engineering Redlines

1. **Honest telemetry only**: Provider cache hit rates and USD savings come strictly from provider `usage` fields and verified pricing. Local byte comparisons are always labeled `Local est.`.
2. **Never silently reorder risky instructions**: Ambiguous or directive sections stay in place until explicitly reviewed; approvals re-lock automatically if risk escalates.
3. **Zero-leak Cordis & CSS lifecycle**: Generator-based `ctx.effect` unwinds all listeners, timers, in-flight probes, SSE streams, HTTP routes, and `<style data-plugin="@kyf-eng/dsh-cacheline">` tags cleanly on reload or unload, with every CSS selector/keyframe scoped to `dshcl_<hash>_*` and mapped exclusively to verified DSH `--dsw-*` tokens.

---

## Development

Requires **Node `>=22`** and **pnpm**.

```bash
pnpm install
pnpm typecheck    # Typecheck core, host, and web client
pnpm build        # Build self-contained host + classic-script client bundle (<160 KB purity gate)
pnpm test         # Run full Vitest suite across core, host, and client
```

See [CHANGELOG.md](./CHANGELOG.md) for release notes.

---

## License

[MIT](./LICENSE)
