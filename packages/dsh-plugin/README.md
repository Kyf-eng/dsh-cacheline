# dsh-cacheline

English | [简体中文](./README.zh-CN.md)

**Multi-plugin prompt-cache compiler, prefix X-ray blame workbench, and anti-loss silent keepalive engine for DeepSeek Harness (DSH `>=0.2.2-rc.5`).**

## Highlights

- **Tiered Prefix Compiler**: Deterministically canonicalizes tool schemas, separates safe dynamic sections into the tail, plans explicit cache breakpoints, and protects high-risk or black-box prompt instructions with risk-bound user approvals and scoped Undo.
- **Prefix X-Ray & Plugin Health Board**: Native Composer Dock status pill + 3-tab Right Sidebar Drawer (`X-Ray`, `Keepalive & Ledger`, `Health Board`) with honest local-vs-provider telemetry labels.
- **Anti-Loss Silent Keepalive**: Byte-identical `max_tokens: 1` background probes that never write to chat history, guarded by expiry checks, mathematical spend caps, multi-tab focus leases, Overtime Lock, and automatic circuit breaking.
- **Terminal-First CLI**: Full `/cacheline` command suite (`status`, `xray`, `lock`, `unlock`, `mode`, `approve`, `undo`, `board`, `ping`, `reset`, `help`).

## Installation

```bash
dsh plugin add dsh-cacheline
```

Requires DeepSeek Harness `>=0.2.2-rc.5` (with host peers `@deepseek-ai/cordis ~4.1.0` and `@deepseek-ai/dsh-llm >=0.2.2-rc.5`).

## License

[MIT](./LICENSE)
