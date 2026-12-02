# dsh-cacheline

English | [简体中文](./README.zh-CN.md)

**Multi-plugin prompt-cache compiler, prefix X-ray blame workbench, and anti-loss silent keepalive engine for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai).**

When you run multiple plugins in DeepSeek Harness, a single timestamp, git status snippet, or shuffled tool definition early in the system prompt can silently bust your entire KV cache on every turn—wasting thousands of tokens and blowing up latency. And on short-TTL providers (like Anthropic's 5-minute sliding window), pausing for six minutes to think or review code lets a warm 100k-token cache go cold.

`dsh-cacheline` solves both problems natively inside DSH (`>=0.2.2-rc.5`) with zero fabricated metrics and strict safety rails.

---

## Key Capabilities

### 1. Tiered Prefix Compiler (`@dsh-cacheline/core` + `system-prompt/assemble`)
- **Automatic safe optimizations**: Deterministically canonicalizes tool ordering and JSON Schema keys, separates explicitly marked static vs. safe `dynamic-context` sections into a stable prefix and a dynamic tail, and plans provider-appropriate explicit cache breakpoints (e.g., Anthropic `cache_control: { type: "ephemeral" }`).
- **Risk-aware protection for black-box plugins**: High-risk sections (protected anchors, complete prompts, instruction/imperative rules, positional references) are **never** silently moved. You inspect the exact culprit in the X-Ray Drawer and explicitly approve a risk-bound override (scoped to contributor + reviewed risk level/reasons—if a section later escalates in risk, approval is automatically invalidated until re-reviewed).
- **Atomic approve + safe Undo**: Switching to override mode and approving a section happen in one host transaction with a scoped Undo token that never clobbers another user's or another section's approvals.

### 2. Prefix X-Ray & Plugin Cache Health Board
- **Composer Dock Status Pill**: Live provider-reported cache hit rate (never fabricated—shows `Unreported` when the provider omits cache telemetry), TTL countdown ring (or opaque provider state), one-click **Overtime Lock**, and honest net savings.
- **3-Tab Native Right Sidebar Drawer**:
  1. **X-Ray**: Proportional byte-level prefix comparison (`Matching prefix` vs. changed/new segments), first differing byte caret, independent culprit attribution (even when a section or tail was removed), planned breakpoints, tool schema drift, and one-click risk-checked override + Undo.
  2. **Keepalive & Ledger**: Session Overtime Lock with duration presets + explicit renewal, manual **Probe now** with live eligibility checks and pre-send cost quote, net savings accounting (distinguishing verified pricing vs. unreported/unpriced turns), and collapsible Advanced Settings for keepalive thresholds and custom relay overrides.
  3. **Health Board**: Ranks contributing plugins/sections (`A–F`) by cache invalidations and estimated wasted tokens/cost (monetary waste shown only when pricing is verified), with one-click drill-in to X-Ray.

### 3. Anti-Loss Silent Keepalive Engine
- **Zero chat pollution**: Replays the exact byte-identical prefix (`max_tokens: 1`, `stream: false`) outside the agent tool loop—nothing is ever written to chat history.
- **4-gate safety guard**:
  1. Never runs while generating, when a snapshot is stale, or after a sliding cache has already expired.
  2. **Mathematical anti-loss cap**: Requires minimum cached tokens (default `15,000`), verified pricing with a real cache discount, maximum consecutive probes (default `3`), and strictly bounds cumulative probe spend below the cold-cache rebuild cost.
  3. **Focus lease & sleep awareness**: By default, auto-keepalive protects only the single active, visible, focused session (multi-tab safe via per-tab `ownerId` + monotonic `generation`). Background sessions stay quiet unless you explicitly turn on **Overtime Lock**. Global concurrent keepalive cap defaults to `3`.
  4. **Circuit breaker**: Consecutive provider/relay failures automatically open the breaker and stop retrying.
- **Multi-provider ready**: Built-in profiles for **DeepSeek** (long opaque cache, auto-keepalive off by default), **Anthropic** (5-minute sliding TTL + explicit breakpoints), **OpenAI** (implicit prefix caching), and **Custom Relays** (unknown pricing/TTL by default—never guesses official rates from model names—with explicit user overrides and verified-pricing toggle).

### 4. Terminal-First `/cacheline` Command
All diagnostics and controls also work in CLI / headless DSH sessions:

```text
/cacheline [status]                Show current session hit rate, TTL, lock, savings, and mode
/cacheline xray                    Inspect latest local byte match, culprit, and tool drift
/cacheline lock [minutes]          Engage Overtime Lock (optional duration in minutes)
/cacheline unlock                  Release Overtime Lock
/cacheline mode <observe|safe|approved>  Switch prompt compiler mode
/cacheline approve <sectionName>   Approve a risk-bound dynamic section override
/cacheline undo <sectionName>      Revoke an approved dynamic section override
/cacheline board                   Show top contributors by cache health grade
/cacheline ping                    Trigger a guarded manual keepalive probe
/cacheline reset [session|all]     Reset session or global ledger counters
/cacheline help                    Show command help
```

---

## Engineering Redlines

1. **Honest telemetry only**: Real cache hit rate and net savings come strictly from provider `usage` buckets and verified pricing. Local prefix byte comparison is always labeled as local matching prefix, never disguised as provider cache hit rate.
2. **Never auto-move ambiguous or high-risk instructions**: Semantic safety comes first; overrides are opt-in, risk-bound, and reversible.
3. **Zero-leak Cordis lifecycle**: All timers, subscriptions, SSE streams, HTTP routes, and `<style data-plugin="dsh-cacheline">` tags clean up completely on hot-reload or plugin disposal.

---

## Installation (DeepSeek Harness `>=0.2.2-rc.5`)

### From a local checkout or release tarball

```bash
# 1. Build both workspace packages
pnpm install
pnpm build

# 2. Pack tarballs (optional, verifies clean release artifacts)
pnpm --filter @dsh-cacheline/core pack
pnpm --filter dsh-cacheline pack

# 3. Install into DeepSeek Harness
dsh plugin add /path/to/dsh-cacheline-0.1.0.tgz
```

> `dsh-cacheline` ships with `dsh.bundle` (`cordis.patch.yml`), `dsh.client` (`./client` classic-script bundle for `window.__ModuleLoader__.load`), and requires the host's `@deepseek-ai/cordis` (`~4.1.0`) and `@deepseek-ai/dsh-llm` (`>=0.2.2-rc.5`) peer instances.

---

## Architecture

```text
dsh-intelligenceUI/
├── packages/
│   ├── core/                     # @dsh-cacheline/core (zero DSH dependencies)
│   │   ├── src/
│   │   │   ├── types.ts          # Shared domain models & approval/evaluation types
│   │   │   ├── providers.ts      # Multi-provider TTL, pricing & override resolver
│   │   │   ├── linker.ts         # Deterministic prefix compiler & breakpoint planner
│   │   │   ├── blame.ts          # Byte-level prefix diff & culprit attribution
│   │   │   ├── keepalive.ts      # Anti-loss economics, expiry guard & focus coordinator
│   │   │   └── ledger.ts         # Honest net-savings ledger & contributor health grades
│   │   └── test/                 # Pure unit tests
│   └── dsh-plugin/               # dsh-cacheline (DSH host + React web client)
│       ├── cordis.patch.yml      # DSH bundle registration
│       ├── scripts/              # Scoped-CSS esbuild bundler + bundle purity checker
│       ├── src/
│       │   ├── shared/           # Versioned HTTP/SSE protocol & route constants
│       │   ├── host/             # Cordis apply(ctx), LLM/prompt hooks, silent runner, /cacheline
│       │   └── client/           # StatusPill, 3-tab XRayDrawer, Inject Factory (zero ctx access)
│       └── test/                 # Host, HTTP bridge, storage, store, focus-lease & UI tests
└── docs/
    ├── PLAN.md                   # Product decisions & engineering roadmap
    └── dsh-0.2.2-api-notes.md    # Verified DSH 0.2.2-rc.5 host & client API notes
```

---

## Development

Requires **Node `>=22`** and **pnpm**.

```bash
pnpm install
pnpm typecheck    # Typecheck core + host + client
pnpm build        # Build core, host, classic-script client bundle, and run bundle purity checks
pnpm test         # Run full Vitest suite across core, host, and client
```

---

## License

[MIT](./LICENSE)
