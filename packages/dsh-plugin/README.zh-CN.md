# dsh-cacheline

[English](./README.md) | 简体中文

**面向 DeepSeek Harness（DSH `>=0.2.2-rc.5`）的多插件提示词保缓存编译器、前缀 X 光抓内鬼诊断台，以及防反亏静默续命引擎。**

## 核心能力

- **分级保缓存编译器**：全自动规范化工具定义与 JSON Schema 键名、安全分离静态前区与动态尾区、规划显式缓存断点；高风险或黑盒插件绝不擅自重排，支持风险绑定的一键放行与安全撤销。
- **前缀 X 光台 & 插件健康榜**：原生输入框状态胶囊 + 右侧 3 页签诊断抽屉（前缀 X 光、续命与账本、健康榜），严格区分模型商真实回报命中率与本地前缀一致率。
- **防反亏静默续命**：复用逐字节一致前缀做 `max_tokens: 1` 后台探测，绝不污染聊天记录；内置过期检查、数学防反亏封顶、多标签页焦点保护、临时加时锁与故障自动熔断。
- **纯终端 `/cacheline` 命令**：完整支持 `status`、`xray`、`lock`、`unlock`、`mode`、`approve`、`undo`、`board`、`ping`、`reset`、`help`。

## 安装

```bash
dsh plugin add dsh-cacheline
```

要求 DeepSeek Harness `>=0.2.2-rc.5`（共享宿主 `@deepseek-ai/cordis ~4.1.0` 与 `@deepseek-ai/dsh-llm >=0.2.2-rc.5`）。

## 开源协议

[MIT](./LICENSE)
