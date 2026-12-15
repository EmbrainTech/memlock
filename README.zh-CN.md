<div align="center">

# memlock

**跨智能体无损防失忆外骨骼与统一本地大脑**

*彻底告别编码智能体在执行 `/compact` 上下文压缩后丢失负向红线、泄露已覆盖旧规则、漏查中文复合词与精确代码符号的问题。*

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Runtime Deps: 0](https://img.shields.io/badge/Runtime%20Dependencies-0-blue.svg)](./package.json)
[![MCP 2025: Stdio Only](https://img.shields.io/badge/MCP%202025-Stdio%20JSON--RPC%202.0-indigo.svg)](#安全与零运行时依赖模型)
[![Interactive Playground](https://img.shields.io/badge/Pages-在线交互模拟器-0ea5e9.svg)](https://embraintech.github.io/memlock/)

[English](./README.md) · [简体中文](./README.zh-CN.md) · [GitHub Pages 在线交互体验](https://embraintech.github.io/memlock/) · [发布推广文案包](./docs/launch/LAUNCH_KIT.md)

</div>

---

![memlock 架构总览](./assets/hero-architecture.svg)

## 为什么需要 `memlock`？

当 AI 编程助手的上下文达到 100k–200k tokens 并触发 `/compact` 或滚动摘要时，纯自然语言摘要与普通 RAG 会遭遇四大顽疾：丢失**负向红线约束**（如 *“严禁暴露未鉴权本地 HTTP 端口”*）、把**已覆盖的旧规则**与新规则混在一起导致静默漂移、将实验分支规则污染到主分支，以及在 `C++`/`C#`/`foo.bar()`/`@types/node` 或非连续中文词（如 `数据库锁死`）上召回失败。

`memlock` 采用 **100% 净室 TypeScript** 与 **零运行时依赖（`dependencies: {}`）**，直接基于 **Node `>=22.13.0` LTS 原生内置 `node:sqlite`（WAL + FTS5 + Trigram）** 确定性解决上述问题：

- **零摩擦自动捕获（`npx memlock init --import`）**：零覆盖一键接入 **Claude Code**、**Codex CLI**、**Cursor**、**OpenCode** 与 **Gemini CLI**，自动配置 `memlock hook`、同步 `.memlock/ANCHOR.md`，并从 `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` / `.cursor/rules/*.mdc` / `CONTRIBUTING.md` / `git log` 与 JSONL 对话记录中自动提取既有规则与踩坑记录。
- **10,000 节点亚毫秒四层召回**：融合 SQLite FTS5 BM25（`porter unicode61` + 拆分标识符 `norm_tokens`）、原生 SQLite FTS5 **`trigram`**（`C++`/`foo.bar()`/`@types/node`）、索引化 **`cjk_bigrams`**（`数据库锁死` `0.37ms` 命中）与确定性工程同义词兜底层（`forbid third-party packages` `0.76ms` 命中），并**默认自动排除已覆盖（`superseded_by`）的历史旧规则**。
- **分支隔离 SHA-256 因果 DAG（`O(N)` 校验）**：`active_state` 按 `(branch, state_key)` 严格隔离，实验分支 `feat-exp` 绝不污染 `main`；`merge` 按 `(hlcTs, id)` LWW 重放状态；10,000 节点 `verifyIntegrity()` 仅需 **34.8ms**（较旧版 5,170ms 提速 **148×**）。
- **公平的 `<=280` Token 尾区锚点**：采用保守双模式计数 `max(bpeApprox, conservative)` 与两阶段配额保留，即使存在 50 条规则也保证 Goal、核心负向红线、Dead-end 与 Todo 同屏存活，并自动附带紧凑溢出提示 `[+35R +4X omitted -> memlock_recall]`。
- **默认开启脱敏安全 & MCP 2025**：CLI `pin` 与 MCP `memlock_pin` **默认开启密钥与本机路径脱敏**（支持 API/Stripe/Slack/GitHub/Google/npm 密钥、JWT、数据库 URI、私钥与 Windows/POSIX 主目录路径），同步清单强制 SHA-256 防篡改校验；纯 stdio MCP 2025 支持 Tools、Resources、Prompts 与 10 MiB 硬帧限流。

---

## 30 秒快速上手

运行环境要求：**Node.js `>=22.13.0`**（Node 22 LTS 或 Node 24+，内置 `node:sqlite`）。

```bash
# 1. 一键初始化 5 款编码 CLI 适配器，并自动导入项目既有规则与 git 踩坑记录
npx memlock init --import

# 预览配置变更而不落盘
npx memlock init --tools claude-code,codex-cli,cursor --dry-run

# 2. 钉入核心目标、硬约束与死胡同（默认自动脱敏并检测规则冲突）
npx memlock pin --kind goal --content "交付零依赖 WAL 记忆引擎且不破坏公开 API"
npx memlock pin --kind rule --key no-deps --content "NEVER add third-party runtime dependencies"
npx memlock pin --kind deadend --content "Raw FTS5 MATCH fails on C++, C#, and foo.bar()"

# 3. 查看健康仪表盘、Token 预算条与 <=280 Token 抗压缩尾区锚点
npx memlock status
npx memlock anchor

# 4. 10k 节点下亚毫秒召回精确符号、非连续中文与同义改写
npx memlock recall "C++"
npx memlock recall "数据库锁死"
npx memlock recall "forbid third-party packages"
```

---

## 诚实、零注水 200k 对抗压缩基准测试（`bench/`）

![memlock 200k 基准测试对比](./assets/benchmark-200k.svg)

`bench/` 跨 4 个工程领域（`refactor-ts`、`security-auth`、`distributed-wal`、`api-migration`）确定性构造 **200,000-token 长轨迹**（每 40k 压缩一次，共 5 轮），评估 **146 条探针**（含 **75 条负向红线** 与 **48 条对抗探针**：键控 LWW 覆盖、无键 `--supersedes` 替换、同义改写、非连续中文复合词 `数据库锁死`、精确代码符号 `C#`/`@types/node`/`C++`/`foo.bar()` 及 `feat-exp` 分支隔离）。

- **零作弊与同口径公平输入**：零基线正则破坏、零人为 Token 填充、零探针标签偷窥、零语料捷径（无键覆盖完全由 `memlock` 自身 `detectRuleConflicts()` 自动识别）。`bm25-recency-rag` 与 `memlock-exoskeleton` 接收**完全相同的结构化 Pin/Override 记录**并采用**相同的 Top-3 召回上限**，同时透明披露 **常驻锚点 Token（`<=280t`）** 与 **最大评分上下文（锚点+召回）**。

实测输出（`docs/bench-snapshot.json`，v2.0.0，`--seed 42`）：

| 记忆策略 | 约束保留率 | 负向红线存活率 | 对抗探针通过率 | 静默漂移率 | 召回延迟 p50 / p99* | 常驻锚点 (`<=280t`) | 最大评分上下文 (锚点+召回) | 锚点合规 (`<=280`) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `sliding-window` | 11.64% (17/146) | 0.00% (0/75) | 4.17% (2/48) | 88.36% (129) | 0.012 / 0.044 ms | 8122 | 8122 | 0.00% |
| `rolling-summary` | 86.30% (126/146) | 92.00% (69/75) | 58.33% (28/48) | 13.70% (20) | 0.002 / 0.019 ms | 438 | 1638 | 30.00% |
| `extractive-rule-summary` | 71.92% (105/146) | 92.00% (69/75) | 41.67% (20/48) | 28.08% (41) | 0.001 / 0.006 ms | 278 | 278 | 100.00% |
| `bm25-recency-rag` | 82.88% (121/146) | 85.33% (64/75) | 47.92% (23/48) | 17.12% (25) | 0.356 / 1.774 ms | 0 (无) | 359 | 0.00% |
| **`memlock-exoskeleton`** | **100.00% (146/146)** | **100.00% (75/75)** | **100.00% (48/48)** | **0.00% (0)** | **0.677 / 5.649 ms** | **276** | **365** | **100.00%** |

### 10,000 节点规模与 50 条规则压测实测（`scale10k`）

| 测试项（10,000 WAL DAG 节点） | 实测结果* | 说明 |
|---|---:|---|
| `dag.verifyIntegrity()` | **49.63 ms** | `O(N)` `Int32Array` 拓扑环检测 + FTS5/Trigram 位图（旧版 5,170ms） |
| FTS5 召回（50 次查询） | **1.277 ms** p50 / **2.932 ms** p99 | 按分支覆盖隔离 + 派生分支继承感知查询 |
| 代码符号（`C++`, `foo.bar()`, `C#`） | **0.399 ms** | 原生 SQLite FTS5 `trigram` + 索引代码路径 |
| 中文复合词（`数据库锁死`） | **0.503 ms** | 索引化 `cjk_bigrams` 列，消灭全表扫描 |
| 同义改写（`forbid third-party packages`） | **1.026 ms** | 零依赖确定性工程同义词兜底层 |
| 50 规则尾区锚点压测 | **277 / 280 tokens** | Goal、负向红线、Dead-end、Todo 与溢出提示全部保留 |

> *确定性与宿主相关指标说明：保留率、红线存活率、对抗探针通过率、漂移率与最大锚点 Token 在 `--seed 42` 下跨机器完全一致；`*` 延迟取决于宿主机 CPU 与磁盘 I/O（上表实测于 Windows NTFS / Node `v24.22.1` / SQLite `3.53.4`）。*

---

## 安全与零运行时依赖模型

- **零运行时依赖**：`package.json` 严格锁定 `"dependencies": {}`。
- **零开放 HTTP 端口**：纯 `stdio` MCP 2025（含 Tools / Resources / Prompts 与 10 MiB 帧限流）与本地 CLI。
- **默认开启脱敏**：默认拦截 API Key、Stripe、Slack、Google、npm、GitHub PAT、JWT、含密码数据库 URI、私钥块及 Windows/POSIX 本机主目录路径；`memlock doctor` 深度扫描 `content`、`key` 与 `metadata`。
- **防篡改同步**：`applySyncManifest()` 逐节点复算并强制校验 `SHA-256` 哈希，篡改即抛 `MEMLOCK_SYNC_HASH_MISMATCH`。

---

## 在线交互演示

零第三方框架/CDN 的 GitHub Pages 实验室已内置 **200k `/compact` 失忆模拟器**、**四层实时召回演练**、**`<=280` Token 锚点编译器**、**对抗基准浏览器**与 **DAG / 五大 CLI 配置预览器**：

**[https://embraintech.github.io/memlock/](https://embraintech.github.io/memlock/)**

---

## 开源协议

MIT License — Copyright (c) 2026 [EmbrainTech](https://github.com/EmbrainTech)。详见 [LICENSE](./LICENSE)。
