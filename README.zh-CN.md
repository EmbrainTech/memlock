<div align="center">

# memlock

**跨智能体无损防失忆外骨骼与统一本地大脑**

*彻底告别编码智能体在执行 `/compact` 上下文压缩后丢失负向约束、架构决策与精确符号的问题。*

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](./LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933.svg)](https://nodejs.org/)
[![Runtime Deps: 0](https://img.shields.io/badge/Runtime%20Dependencies-0-blue.svg)](./package.json)
[![MCP: Stdio Only](https://img.shields.io/badge/MCP-Stdio%20JSON--RPC%202.0-indigo.svg)](#安全与零运行时依赖模型)
[![Interactive Playground](https://img.shields.io/badge/Pages-在线交互演示-0ea5e9.svg)](https://embraintech.github.io/memlock/)

[English](./README.md) · [简体中文](./README.zh-CN.md) · [GitHub Pages 在线交互体验](https://embraintech.github.io/memlock/) · [发布推广文案包](./docs/launch/LAUNCH_KIT.md)

</div>

---

![memlock 架构总览](./assets/hero-architecture.svg)

## 为什么需要 `memlock`？

当 AI 编程助手的上下文达到 100k–200k tokens 并触发 `/compact` 或滚动摘要时，纯自然语言摘要往往会静默丢失**负向红线约束**（例如 *“严禁修改旧版鉴权校验器”*）、**精确代码符号**（如 `C++`、`sanitizeFtsQuery`）以及**已验证的死胡同**。而现有开源记忆方案普遍存在 Python/Docker/云端重依赖、监听未鉴权本地 HTTP 端口、或因 LLM 摘要导致语义漂移等结构性短板。

`memlock` 采用 **100% 净室重写的 TypeScript** 架构，直接基于 **Node 24 原生内置 `node:sqlite`（SQLite 3.53+ WAL + FTS5）** 构建：

- **30 秒一键接入五大工具（`npx memlock init`）**：通过防覆盖的标记块与 JSON 深度合并机制，一键配置 **Claude Code**、**Codex CLI**、**Cursor**、**OpenCode** 与 **Gemini CLI**。
- **亚毫秒级原话召回**：双层 SQLite FTS5 BM25 + 确定性字面子串回退引擎（本地语料 p50 `<1ms`），原生兼容代码标点（`C++`、`foo.bar()`、`--dry-run`）与中英文混合查询，彻底避免 FTS5 语法报错。
- **内容寻址 SHA-256 因果 DAG 时间线**：只追加不可变记录 `goal`、`rule`、`todo`、`done`、`deadend`、`decision`、`anchor`、`checkpoint` 与 `event`，支持 HLC 全序排序、分支派生（fork）、双父节点合并（merge）、差异对比（diff）与环路校验。
- **确定性 `<=280` Token 尾区锚点账本**：将活跃目标、负向红线、死胡同、待办与符号锚点压缩进严格 `<=280` tokens 的紧凑账本，由保守双模式 Token 计数器 `max(bpeApprox, conservative)` 保证任意 `/compact` 后永不超限。
- **零开放 HTTP 端口 & 零运行时依赖**：`package.json` 中 `dependencies: {}` 严格为空；MCP 仅通过标准输入输出（stdio JSON-RPC 2.0）通信，并内置密钥/路径脱敏扫描器。

---

## 30 秒快速上手

运行环境要求：**Node.js `>=24.0.0`**（原生使用 `node:sqlite`）。

```bash
# 1. 在项目根目录一键初始化 5 款编码 CLI 适配器
npx memlock init

# 或指定特定工具 / 预览变更而不落盘
npx memlock init --tools claude-code,codex-cli,cursor --dry-run

# 2. 钉入核心目标、硬约束与已踩坑死胡同
npx memlock pin --kind goal --content "交付零依赖 WAL 记忆引擎且不破坏公开 API"
npx memlock pin --kind rule --key no-deps --content "NEVER add runtime npm dependencies"
npx memlock pin --kind deadend --content "Raw FTS5 MATCH fails on C++ and foo.bar()"

# 3. 编译 <=280 tokens 的抗压缩尾区锚点账本
npx memlock anchor

# 4. 亚毫秒级原话召回
npx memlock recall "C++"
```

---

## 五大编码工具适配矩阵（`npx memlock init`）

多次执行 `npx memlock init` 严格**幂等且零覆盖**：所有位于 `<!-- memlock:begin -->` ... `<!-- memlock:end -->` 之外的现有 JSON 键值、TOML 配置与 Markdown 说明均完整保留。

| 编码 CLI | 生成 / 增量合并的项目文件（位于 `--dir`） | 接入机制 |
|---|---|---|
| **Claude Code** | `.mcp.json`、`.claude/settings.json`、`CLAUDE.md` | Stdio MCP + `SessionStart`（`compact\|startup\|resume`）与 `PreCompact` Hooks + 协议块 |
| **Codex CLI** | `.codex/config.toml`、`AGENTS.md` | 带标记块的 `[mcp_servers.memlock]` TOML 配置 + `AGENTS.md` 协议块 |
| **Cursor** | `.cursor/mcp.json`、`.cursor/rules/memlock.mdc` | Stdio MCP 配置 + `alwaysApply: true` MDC 规则 |
| **OpenCode** | `opencode.json`、`AGENTS.md` | 本地 stdio MCP 数组配置 + 与 Codex 共享的 `AGENTS.md` 协议块 |
| **Gemini CLI** | `.gemini/settings.json`、`GEMINI.md` | Stdio MCP 配置 + `GEMINI.md` 协议块 |

---

## 核心架构解析

### 1. SQLite WAL + FTS5 双层亚毫秒召回
- **高并发 WAL 事务**：文件级 `.memlock/brain.db` 自动启用 `PRAGMA journal_mode = WAL`、`synchronous = NORMAL`、`busy_timeout = 5000`、`foreign_keys = ON`，所有写入采用 `BEGIN IMMEDIATE` 配合受限指数退避与抖动重试，防止多 CLI 并发触发 `SQLITE_BUSY`。
- **抗干扰查询净化**：`sanitizeFtsQuery()` 将安全词元加引号查询 `memories_fts`（`porter unicode61`），并在检测到代码标点（`+`、`.`、`/`、`:`、`-`、`(`、`)`）或中文/非 ASCII 字符时自动启用确定性 `instr(lower(content), lower(?))` 字面回退匹配。

### 2. SHA-256 内容寻址因果 DAG 与跨工具同步
- 节点 ID 由规范化 JSON 计算 `sha256` 生成，配合定宽混合逻辑时钟 `<epochMs>-<seq4>-<tool>` 保证跨工具严格全序。
- 支持 `fork`、`merge`（双父节点合并检查点）、`diff`、`timeline` 与 `verify`（环路与悬空边检测）。
- **跨工具原子同步（`memlock sync`）**：通过临时文件 + 原子 `renameSync`（含 Windows `EPERM`/`EBUSY` 受限重试）导出 `sync.manifest.json`，导入时按拓扑序执行 `INSERT OR IGNORE` 无冲突并集，并以 `(hlcTs, id)` LWW 规则更新 `active_state`。

### 3. `<=280` Token 尾区锚点编译器
常规按 `字符数 / 4` 估算在遇到密集代码路径、符号或中文时极易超出真实 BPE Token 上限。`memlock` 采用保守双模式计数：

```text
tokens = max(countBpeApproxTokens(text), countConservativeTokens(text))
```

按严格优先级（`HEADER -> GOAL -> RULES（负向优先） -> DEADENDS -> TODOS -> ANCHORS`）进行背包打包与二分字符截断，数学上保证任意输入下总长度严格 `<= 280` tokens。

```text
[MEMLOCK ANCHOR | b:main | h:9f4a21c8 | c:e27b4d10]
G: 交付零依赖 WAL 记忆引擎且不破坏公开 API
R: NEVER add runtime npm dependencies
X: Raw FTS5 MATCH fails on C++ and foo.bar()
T: Run pnpm bench --seed 42
A: src/core/store.ts::sanitizeFtsQuery
```

---

## Stdio MCP 工具列表（`npx memlock mcp`）

`memlock` 通过**纯标准输入输出 JSON-RPC 2.0**（同时支持 `Content-Length` 帧头与换行分隔 NDJSON，且严格遵循 Notification 零回包规范）暴露 4 个确定性工具：

| MCP 工具名 | 参数 | 功能说明 |
|---|---|---|
| `memlock_recall` | `{ query, limit?, branch?, kind? }` | 亚毫秒级 FTS5 + 字面回退原话召回 |
| `memlock_pin` | `{ kind, content, key?, branch?, tool? }` | 向 SHA-256 DAG 追加节点并更新 LWW 活跃状态 |
| `memlock_anchor` | `{ maxTokens?, branch? }` | 编译 `<=280` tokens 的防压缩尾区锚点 |
| `memlock_dag` | `{ action, branch?, label?, fromRef?, toRef?, limit? }` | 执行 `timeline`、`checkpoint`、`diff` 或 `verify` |

---

## 命令行参考

```text
memlock init       [--dir <path>] [--tools <csv|all>] [--dry-run] [--force] [--json]
memlock pin        --kind <goal|rule|todo|done|deadend|decision|anchor|event> --content <text> [--key <k>] [--branch <b>] [--tool <t>] [--scrub] [--json]
memlock recall     <query> [--limit <n>] [--branch <b>] [--kind <k>] [--json]
memlock anchor     [--max-tokens <n>] [--branch <b>] [--quiet] [--json]
memlock checkpoint [--label <text>] [--branch <b>] [--tool <t>] [--quiet] [--json]
memlock dag        <timeline|diff|fork|merge|verify> [--branch <b>] [--from <ref>] [--to <ref>] [--limit <n>] [--json]
memlock sync       <export|import|roundtrip> [--file <path>] [--tool <t>] [--json]
memlock doctor     [--dir <path>] [--json]
memlock mcp        [--dir <path>]
memlock bench      [--seed <n>] [--tokens <n>] [--interval <n>] [--json] [--markdown]
```

---

## 可复现 200k 上下文压缩基准测试（`bench/`）

![memlock 200k 基准测试对比](./assets/benchmark-200k.svg)

`bench/` 使用确定性伪随机种子跨 4 个工程领域（`refactor-ts`、`security-auth`、`distributed-wal`、`api-migration`）构造 **200,000-token 长轨迹**，每 **40k tokens 触发 1 次压缩（共 5 轮压缩循环）**，在同一组约束与红线探针上公平对比 4 种记忆策略。

本地可随时一键复现：

```bash
pnpm bench
# 或直接运行：
npx memlock bench --seed 42 --markdown
npx memlock bench --seed 42 --json
```

实测基准输出（`docs/bench-snapshot.json`，`node dist/src/cli/index.js bench --seed 42 --json`，共 117 条约束探针，其中含 55 条负向红线）：

| 记忆策略 | 约束保留率 | 负向红线存活率 | 静默漂移率 | 召回延迟 p50 / p99* | 最大锚点 Token | 预算合规率 (`<=280`) |
|---|---:|---:|---:|---:|---:|---:|
| `sliding-window`（滑动窗口） | 14.53% (17/117) | 0.00% (0/55) | 85.47% (100) | 0.013 / 0.087 ms | 7993 | 0.00% |
| `naive-rolling-summary`（朴素滚动摘要） | 27.35% (32/117) | 0.00% (0/55) | 72.65% (85) | 0.003 / 0.011 ms | 606 | 0.00% |
| `flat-keyword-memory`（扁平关键词） | 89.74% (105/117) | 100.00% (55/55) | 10.26% (12) | 0.608 / 4.505 ms | 560 | 0.00% |
| **`memlock-exoskeleton`** | **100.00% (117/117)** | **100.00% (55/55)** | **0.00% (0)** | **0.447 / 10.978 ms** | **249** | **100.00%** |

> *确定性与宿主相关指标说明：在 `--seed 42` 下，约束保留率、负向红线存活率、静默漂移率、最大锚点 Token（`249 <= 280`）与预算合规率（`100.00%`）为跨机器完全确定性指标；`*` 召回延迟 `p50`/`p99` 取决于宿主机 CPU、系统与磁盘 I/O（上表实测采集于 Windows NTFS / Node `v24.22.1`）。*

---

## 安全与零运行时依赖模型

- **零运行时依赖**：`package.json` 严格锁定 `"dependencies": {}`，仅 `devDependencies` 包含 `typescript` 与 `@types/node`。
- **零开放 HTTP 端口**：拒绝监听未鉴权的本地 TCP/HTTP 端口，仅通过 `stdio` 与本地 CLI 交互。
- **内置密钥与路径脱敏器**：`memlock pin --scrub`、`memlock doctor` 与 `pnpm lint:privacy` 自动识别并脱敏 API Key 前缀、Bearer Token、私钥块以及本机用户主目录绝对路径。
- **严格工作区隔离**：`npx memlock init` 仅在指定项目目录（`--dir` / `cwd`）内生成配置，除非显式指定路径，绝不擅自读写用户主目录配置。

---

## 在线交互演示

零第三方框架/CDN 的纯静态交互式站点已托管于 GitHub Pages，可直接在线体验 **280 Token 尾区锚点编译器**、**200k 压缩基准浏览器** 与 **因果 DAG / 五大 CLI 配置预览器**：

**[https://embraintech.github.io/memlock/](https://embraintech.github.io/memlock/)**

---

## 开源协议

MIT License — Copyright (c) 2026 [EmbrainTech](mailto:322642589+EmbrainTech@users.noreply.github.com)。详见 [LICENSE](./LICENSE)。
