<div align="center">

# memlock

**让 AI 编程助手在 `/compact` 压缩上下文后，不再忘掉你的硬红线。**

*零运行时依赖（`dependencies: {}`） · 运行时零模型调用 · Node 内置 SQLite FTS5/Trigram · 一行接入 Claude Code / Codex CLI / Cursor / OpenCode / Gemini CLI。*

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Runtime Deps: 0](https://img.shields.io/badge/Runtime%20Dependencies-0-blue.svg)](./package.json)
[![MCP 2025: Stdio Only](https://img.shields.io/badge/MCP%202025-Stdio%20JSON--RPC%202.0-indigo.svg)](#安全与零运行时依赖模型)
[![Interactive Playground](https://img.shields.io/badge/Pages-在线交互模拟器-0ea5e9.svg)](https://embraintech.github.io/memlock/)

[English](./README.md) · [简体中文](./README.zh-CN.md) · [GitHub Pages 在线交互体验](https://embraintech.github.io/memlock/) · [发布推广文案包](./docs/launch/LAUNCH_KIT.md)

</div>

---

<div align="center">
  <img src="./assets/demo-terminal.svg" alt="memlock 终端动效演示：/compact 后 280 Token 锚点恢复与毫秒级召回" width="100%" />
</div>

---

## 装与不装 `memlock` 的真实差别

长对话跑完 `/compact` 后，AI 最危险的地方在于**静默漂移**——嘴上说记得，实际上早已丢了红线、翻出旧规、漏搜符号。

| 真实开发场景 | 没有 `memlock` | 装了 `memlock` |
|---|---|---|
| **聊到 100k–200k 触发 `/compact`** | 滚动摘要悄悄丢掉负向红线（如“严禁新增第三方运行时依赖”），或把尾区塞爆。 | 通过 hook / `.memlock/ANCHOR.md` 注入确定性 `<=280` Token 锚点（目标/红线/死胡同/待办）——`bench --seed 42` 实测负向红线 **100% 存活（75/75）**。 |
| **规则从旧版 `A` 改成新版 `B`** | 旧规则 `A` 留在历史摘要或 RAG 切片里反复复辟，与新规 `B` 打架。 | SHA-256 因果 DAG 用 `--supersedes` / 键控 LWW 退役旧规，召回默认过滤过期条目——48 条对抗探针 **0% 静默漂移**。 |
| **搜索 `C++`、`foo.bar()`、`@types/node`、`数据库锁死`** | 自然语言摘要丢掉精确符号；普通 FTS5 `porter` 漏查标点符号与非连续中文复合词。 | SQLite FTS5 + 原生 `trigram` + `cjk_bigrams` + 同义词四层本地召回，10,000 节点下 **0.4–1.3 ms** 原文命中（运行时零模型调用）。 |
| **在 5 款 CLI 或多分支间切换** | Claude Code / Codex / Cursor / OpenCode / Gemini CLI 记忆割裂，实验分支笔记污染 `main`。 | 共享同一个本地 SQLite WAL 记忆库（`init --import`），严格按 `(branch, state_key)` 隔离，默认密钥脱敏，纯 stdio MCP 2025。 |

![memlock 架构总览](./assets/hero-architecture.svg)

---

## 核心能力

采用 **100% 净室 TypeScript**，严格锁定 **`dependencies: {}`** 与 **运行时零模型调用**，直接跑在 **Node `>=22.13.0` LTS 内置 `node:sqlite`**（WAL + FTS5 + Trigram）上：

- **一行无损接入 5 大编程 CLI（`memlock init --import`）**：零覆盖配置 **Claude Code**、**Codex CLI**、**Cursor**、**OpenCode** 与 **Gemini CLI**，自动接好 `memlock hook` 与 `.memlock/ANCHOR.md`，并从 `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` / `.cursor/rules/*.mdc` / `CONTRIBUTING.md` / `git log` 与 JSONL 对话记录导入既有规则与踩坑记录。
- **10,000 节点毫秒级四层召回**：融合 FTS5 BM25（p50 `1.277 ms`）、原生 `trigram` 代码符号召回（`0.399 ms`）、索引化 `cjk_bigrams` 中文复合词（`0.503 ms`）与确定性工程同义词兜底（`1.026 ms`），默认屏蔽已覆盖旧规则。
- **分支隔离 SHA-256 因果 DAG**：`active_state` 按 `(branch, state_key)` 严格隔离，`feat-exp` 绝不污染 `main`；`merge` 按 `(hlcTs, id)` LWW 重放；10,000 节点 `verifyIntegrity()` 耗时 **49.63 ms**（`O(N)`）。
- **公平的 `<=280` Token 尾区锚点**：采用保守双模式计数 `max(bpeApprox, conservative)` 与两阶段配额保留，50 条规则压测下仍锁定 **277/280 tokens**，保证 Goal、负向红线、Dead-end 与 Todo 同屏存活，并附紧凑溢出指针 `[+35R +4X omitted -> memlock_recall]`。
- **默认开启脱敏安全 & 纯 stdio MCP 2025**：CLI `pin` 与 MCP `memlock_pin` 默认拦截常见 API Key、JWT、含密码数据库 URI、私钥块及本机主目录路径；同步清单强制 SHA-256 防篡改校验；纯 stdio MCP 2025 零开放 HTTP 端口、10 MiB 帧上限。

---

## 30 秒快速上手

运行环境要求：**Node.js `>=22.13.0`**（Node 22 LTS 或 Node 24+，内置 `node:sqlite`）。

### 当前立即可跑方式（直接从 GitHub / 源码安装）

> **包仓库状态说明**：`memlock` 尚未推送至 npm 官方仓库（将在 `v1.0.1` 发布时上架）。现在直接使用以下任一方式即可 100% 跑通，零 404 断层。

**方式 A — 从 GitHub 全局安装（npm 上架前最推荐）：**
安装时自动执行 `"prepare": "tsc -p tsconfig.json"` 编译 `dist/` 并把 `memlock` 注册到 `PATH`，随后执行 `memlock init` 会直接写入 `"command": "memlock"`，MCP 与 Hook 立即可用，不依赖 npm。

```bash
npm install -g github:EmbrainTech/memlock
memlock init --import
```

**方式 B — 免全局安装，直接单次从 GitHub 运行：**

```bash
npx --yes github:EmbrainTech/memlock status
npx --yes github:EmbrainTech/memlock bench --seed 42 --markdown
```

**方式 C — 克隆源码本地编译：**

```bash
git clone https://github.com/EmbrainTech/memlock.git
cd memlock
npm install && npm run build
npm link # 将 memlock 链接到 PATH（或直接执行 node dist/src/cli/index.js）
```

### npm 上架后（`v1.0.1` 发布后）

上架 npm 后即可一行免安装启动：

```bash
npx memlock init --import
```

### 30 秒核心操作流

```bash
# 1. 预览 5 大 CLI 配置变更，不落盘
memlock init --tools claude-code,codex-cli,cursor --dry-run

# 2. 钉入核心目标、硬红线与死胡同（默认自动脱敏并检测规则冲突）
memlock pin --kind goal --content "交付零依赖 WAL 记忆引擎且不破坏公开 API"
memlock pin --kind rule --key no-deps --content "NEVER add third-party runtime dependencies"
memlock pin --kind deadend --content "Raw FTS5 MATCH fails on C++, C#, and foo.bar()"

# 3. 查看健康仪表盘、Token 预算条与 <=280 Token 抗压缩尾区锚点
memlock status
memlock anchor

# 4. 本地毫秒级召回精确符号、非连续中文与同义改写（运行时零模型调用）
memlock recall "C++"
memlock recall "数据库锁死"
memlock recall "forbid third-party packages"
```

---

## 诚实、零注水 200k 对抗压缩基准测试（`bench/`）

![memlock 200k 基准测试对比](./assets/benchmark-200k.svg)

`bench/` 跨 4 个工程领域（`refactor-ts`、`security-auth`、`distributed-wal`、`api-migration`）确定性构造 **200,000-token 长轨迹**（每 40k 压缩一次，共 5 轮），评估 **146 条探针**（含 **75 条负向红线** 与 **48 条对抗探针**：键控 LWW 覆盖、无键 `--supersedes` 替换、同义改写、非连续中文复合词 `数据库锁死`、精确代码符号 `C#`/`@types/node`/`C++`/`foo.bar()` 及 `feat-exp` 分支隔离）。

- **零作弊与同口径公平输入**：零基线正则破坏、零人为 Token 填充、零探针标签偷窥、零语料捷径（无键覆盖完全由 `memlock` 自身 `detectRuleConflicts()` 自动识别）。`bm25-recency-rag` 与 `memlock-exoskeleton` 接收**完全相同的结构化 Pin/Override 记录**并采用**相同的 Top-3 召回上限**，同时透明披露 **常驻锚点 Token（`<=280t`）** 与 **最大评分上下文（锚点+召回）**。

本地复现命令：

```bash
pnpm bench
# 或：
memlock bench --seed 42 --markdown
npx --yes github:EmbrainTech/memlock bench --seed 42 --json
```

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
| `dag.verifyIntegrity()` | **49.63 ms** | `O(N)` `Int32Array` 拓扑环检测 + FTS5/Trigram 位图（旧版 5,170 ms） |
| FTS5 召回（50 次查询） | **1.277 ms** p50 / **2.932 ms** p99 | 按分支覆盖隔离 + 派生分支继承感知查询 |
| 代码符号（`C++`, `foo.bar()`, `C#`） | **0.399 ms** | 原生 SQLite FTS5 `trigram` + 索引代码路径 |
| 中文复合词（`数据库锁死`） | **0.503 ms** | 索引化 `cjk_bigrams` 列，消灭全表扫描 |
| 同义改写（`forbid third-party packages`） | **1.026 ms** | 零依赖确定性工程同义词兜底层 |
| 50 规则尾区锚点压测 | **277 / 280 tokens** | Goal、负向红线、Dead-end、Todo 与溢出提示全部保留 |

> *确定性与宿主相关指标说明：保留率、红线存活率、对抗探针通过率、漂移率与最大锚点 Token 在 `--seed 42` 下跨机器完全一致；`*` 延迟取决于宿主机 CPU 与磁盘 I/O（上表实测于 Windows NTFS / Node `v24.22.1` / SQLite `3.53.4`）。*

---

## 安全与零运行时依赖模型

- **零运行时依赖**：`package.json` 严格锁定 `"dependencies": {}`。
- **运行时零模型调用**：所有锚点编译、冲突检测、旧规屏蔽与四层召回均在本地 Node + SQLite 内确定性执行。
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
