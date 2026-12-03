# Changelog

## 0.2.0 — 2026-12-02

First public release under **`@kyf-eng/dsh-cacheline`**, shipping the complete v2 workbench UI, single-package zero-dependency bundling, and DSH plugin market metadata for DeepSeek Harness `>=0.2.2-rc.5 <0.3.0`.

### Highlights

- **Single-package distribution (`@kyf-eng/dsh-cacheline`)**: `@dsh-cacheline/core` is now compiled directly into the published plugin artifact with zero external runtime dependencies, complete TypeScript declarations, vector `icon.svg`, and localized `locale/{en,zh}.json` (`meta.title`, `meta.description`, `meta.detail`).
- **Redesigned 3-tab Right Sidebar Workbench (`X-Ray` / `Keepalive & ledger` / `Health`)**:
  - Container-query responsive layout (`@container`) adapting smoothly between compact right sidebars (`< 620px`) and wide split panes (`>= 620px`), with a pinned session/tab header and dedicated scroll container.
  - Streamlined bilingual (`zh-CN` / `en-US`) copy paired with compact `i` info tooltips next to section headers so dense explanations stay out of the way until needed.
  - Native DSH `0.2.2-rc.5` `--dsw-*` theme tokens across light and dark modes (zero raw hex colors in plugin CSS).
- **X-Ray tab upgrades**:
  - Dual hit-rate cards separating **Provider-reported hit rate** (billing truth) from **Local prefix match** (byte-level estimate).
  - Master **Tidy the prompt before sending** toggle (`observe-only` when off; restores your last active compile mode when turned back on).
  - **Tiered risk confirmation** for *Approve move to end*: one-click approval + Undo for low-risk declarative segments, explicit confirmation modal when moving directives/imperatives or re-reviewing escalated risk, and clear non-movable explanations for protected/complete/instruction anchors.
- **Keepalive & ledger tab upgrades**:
  - **One-click Overtime Lock presets** (`15 min`, `30 min`, `1 h`, `Until stopped`): clicking any duration activates or re-arms the lock immediately, while the header switch turns it off cleanly.
  - Renewal streak pips, live manual-probe eligibility & pre-send cost quote, circuit-breaker status/reset, and a **Recent renewals** activity feed (timestamp, auto/manual trigger, cache-read tokens, verified cost or failure reason).
  - Session vs. All-sessions net-savings card, 2-row token usage breakdown (turns vs. renewals), and inline two-step ledger reset confirmation.
- **Standalone Settings Modal**:
  - Moves *Keep tail instructions last* (`preserveSuffixPrecedence`), the 8 keepalive guard parameters, and the tri-state (`Inherit / Clear / Custom`) per-model/relay override editor into a clean `<Modal>` guarded by `expectedPolicyRevision` conflict detection.

### Upgrading from local `dsh-cacheline` `0.1.0`

Quit DeepSeek Harness, remove the old unscoped local package (`dsh plugin --profile desktop remove dsh-cacheline`), and install `@kyf-eng/dsh-cacheline`. Ledger history, approved rules, and settings live in the `'cacheline'` DSH storage domain and are preserved automatically.

---

## 0.1.0 — 2026-12-01

Initial local release for DeepSeek Harness `0.2.2-rc.5`.

- **Tiered Prefix Compiler**: Deterministic tool & JSON Schema key canonicalization, safe dynamic-context partitioning, risk-bound section approvals with scoped Undo tokens, and explicit breakpoint planning.
- **Byte-Level Prefix Blame Engine**: UTF-8 prefix diffing, first-difference byte offset, independent culprit attribution (including removed sections/tails), and tool schema drift detection.
- **Anti-Loss Silent Keepalive**: Byte-identical `max_tokens: 1` background probes outside chat history, guarded by cache-expiry checks, mathematical spend caps, multi-tab focus leases, Overtime Lock, and automatic circuit breaking.
- **Honest Net-Savings Ledger & Health Board**: Provider-telemetry-only hit rate and verified-price savings accounting, plus `A–F` contributor cache health grading and `/cacheline` CLI commands.
