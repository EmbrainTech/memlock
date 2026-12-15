# `memlock` Launch Kit (5 Channels)

> **Reproducibility Note**: Accuracy & budget metrics below (`100.00%` retention over 117 probes, `0.00%` silent drift, `249 <= 280` max anchor tokens) are deterministic for `npx memlock bench --seed 42`. Recall latency (`0.447ms` p50) is host-dependent (measured on Node `v24.22.1` / Windows NTFS) and can be re-measured locally via `pnpm bench`.

---

## 1. Show HN

**Title**:
`Show HN: Memlock – Zero-dep SQLite FTS5 + <=280-token anchor brain for coding CLIs`

**Post Body**:
```text
Hi HN,

I built memlock (https://github.com/EmbrainTech/memlock) after repeatedly watching coding agents drop negative constraints ("NEVER touch auth validator X") and exact symbol names (C++, foo.bar()) right after running /compact or crossing 100k+ tokens.

Instead of spinning up Python/Docker vector stacks or unauthenticated local HTTP daemons, memlock is 100% clean-room TypeScript with zero runtime dependencies (`dependencies: {}`), running purely on Node 24's built-in `node:sqlite` (WAL + FTS5):

- `npx memlock init`: idempotent, zero-clobber setup for Claude Code, Codex CLI, Cursor, OpenCode, and Gemini CLI (marker-bounded Markdown/TOML + deep-merged JSON).
- Sub-ms verbatim recall: FTS5 BM25 plus a deterministic literal substring fallback when queries contain code punctuation (`C++`, `foo.bar()`, `--dry-run`) or CJK characters.
- SHA-256 content-addressed causal DAG: append-only timeline with HLC ordering, branch/fork/2-parent merge/diff, and cycle detection.
- `<=280`-token tail-anchor ledger: dual-mode conservative token counter (`max(bpeApprox, conservative)`) packs active goals, negative rules, dead-ends, todos, and symbol anchors into a fixed tail ledger that survives arbitrary compaction cycles.
- Strict stdio-only JSON-RPC 2.0 MCP server (both `Content-Length` and NDJSON framing) — zero open HTTP ports, plus a built-in secret/path scrubber.

There is also a reproducible 200k-token, 5-cycle compaction benchmark (`npx memlock bench --seed 42`, 117 constraint probes / 55 negative guardrails across 4 domains) comparing sliding window (14.53% retention, 85.47% drift), naive rolling summary (27.35% retention, 72.65% drift), flat keyword memory (89.74% retention, 10.26% drift), and memlock (100.00% retention, 0.00% silent drift, max 249/280 anchor tokens, 0.447ms host-measured p50 recall), plus a zero-CDN interactive playground on GitHub Pages:
https://embraintech.github.io/memlock/

Would love feedback on the dual-tier FTS5 query sanitizer, the <=280-token priority packer, and the benchmark methodology.
```

---

## 2. Reddit (`r/LocalLLaMA` & `r/programming`)

**Title (`r/LocalLLaMA` / `r/programming`)**:
`memlock: Zero-dependency TypeScript exoskeleton giving Claude Code, Codex, Cursor, OpenCode, and Gemini CLI a unified sub-ms SQLite FTS5 brain and <=280-token post-/compact anchors`

**Post Body**:
```markdown
Every time a long coding session hits `/compact` or a rolling summary around 100k–200k tokens, two things vanish first:
1. **Negative guardrails** ("FORBIDDEN to add runtime deps", "NEVER modify legacy validator")
2. **Exact symbols & paths** (`C++`, `foo.bar()`, `store.ts::sanitizeFtsQuery`)

I wrote **memlock** as a clean-room, zero-runtime-dependency TypeScript package (`Node >=24` built-in `node:sqlite`) to solve this deterministically:

### What it does
- **`npx memlock init`**: Wires up **Claude Code**, **Codex CLI**, **Cursor**, **OpenCode**, and **Gemini CLI** in one command without clobbering existing configs.
- **Sub-ms FTS5 + Literal Recall**: Uses SQLite WAL (`BEGIN IMMEDIATE` + jittered `SQLITE_BUSY` retry) and automatically falls back to literal substring matching when punctuation (`+`, `.`, `:`, `-`) or CJK characters would break FTS5 syntax.
- **Content-Addressed SHA-256 Causal DAG**: Tracks `goal`, `rule`, `todo`, `done`, `deadend`, `decision`, `anchor`, and `checkpoint` nodes with HLC ordering and cross-tool atomic manifest sync.
- **`<=280`-Token Tail-Anchor Ledger**: Packs the highest-priority constraints into <=280 tokens (verified with a dual-mode conservative tokenizer so symbol-heavy paths never blow the ceiling).
- **Zero Open HTTP Ports**: Stdio-only JSON-RPC 2.0 MCP server + built-in secret/home-path scrubber (`memlock doctor` / `memlock pin --scrub`).

### Reproducible 200k Compaction Benchmark (`bench/`)
Run `npx memlock bench --seed 42 --markdown` locally to test 4 strategies across 200,000-token trajectories (5 cycles @ 40k tokens/cycle, 117 probes / 55 negative guardrails) over 4 engineering domains:
- `memlock-exoskeleton`: **100.00%** constraint retention, **100.00%** negative guardrails, **0.00%** silent drift, max **249/280** anchor tokens (`100.00%` budget compliance), **0.447ms** p50 recall (host-dependent latency; accuracy/budget deterministic for `--seed 42`).
- Baselines: `flat-keyword-memory` (`89.74%` retention, `10.26%` drift, `560` max tokens), `naive-rolling-summary` (`27.35%` retention, `0%` negative guardrails, `72.65%` drift), `sliding-window` (`14.53%` retention, `0%` negative guardrails, `85.47%` drift).

- Repo: https://github.com/EmbrainTech/memlock
- Interactive Playground (no frameworks/CDNs): https://embraintech.github.io/memlock/
```

---

## 3. X (Twitter) Thread

**Tweet 1/5**:
```text
Every coding agent gets amnesia after `/compact`.

Negative rules ("NEVER touch X") and exact symbols (`C++`, `foo.bar()`) silently vanish when 200k tokens get summarized into prose.

Meet `memlock`: a zero-dependency TypeScript exoskeleton + unified local brain for 5 coding CLIs.

🧵👇
```

**Tweet 2/5**:
```text
One command sets up your whole CLI stack without clobbering existing configs:

`npx memlock init`

Supports:
• Claude Code (.mcp.json + PreCompact/SessionStart hooks)
• Codex CLI (.codex/config.toml + AGENTS.md)
• Cursor (.cursor/mcp.json + .mdc rule)
• OpenCode (opencode.json + AGENTS.md)
• Gemini CLI (.gemini/settings.json + GEMINI.md)
```

**Tweet 3/5**:
```text
Under the hood — pure Node 24 (`node:sqlite`), `dependencies: {}`:

1. Sub-ms SQLite WAL + FTS5 recall with literal fallback for `C++`, `foo.bar()`, & CJK
2. Content-addressed SHA-256 causal DAG (`goal`, `rule`, `deadend`, `todo`, `done`, `checkpoint`)
3. Atomic cross-tool manifest sync
```

**Tweet 4/5**:
```text
The killer piece for surviving `/compact`:

A deterministic <=280-token Tail-Anchor Compiler.

Uses `max(bpeApprox, conservative)` token counting + priority knapsack (`Goal > Rules > Dead-ends > Todos > Anchors`) so your hard guardrails never silently drift.
```

**Tweet 5/5**:
```text
Security first:
• Zero open HTTP ports (strict stdio JSON-RPC 2.0 MCP)
• Built-in secret & path scrubber
• Reproducible 200k compaction benchmark (`npx memlock bench --seed 42`)

GitHub: https://github.com/EmbrainTech/memlock
Interactive Playground: https://embraintech.github.io/memlock/
```

---

## 4. V2EX

**Title**:
`[开源] memlock：零运行时依赖、亚毫秒级本地 SQLite FTS5 + <=280 Token 抗压缩锚点的跨智能体记忆大脑`

**Post Body**:
```text
做长上下文开发时经常遇到一个痛点：无论是 Claude Code、Codex CLI、Cursor、OpenCode 还是 Gemini CLI，上下文一旦超过 100k–200k 并触发 `/compact` 或滚动摘要，最先丢的就是「禁止触碰某模块」这类负向约束和精确函数符号，导致 Agent 压缩完就开始改坏已有逻辑。

为此用纯 TypeScript（零第三方运行时依赖，直接跑在 Node 24 内置 `node:sqlite` 上）净室重写了 **memlock**：

1. **一条命令接入 5 款工具**：`npx memlock init` 通过标记块和 JSON 深度合并增量写入配置，不覆盖用户原有设置（支持 `--dry-run` 预览）。
2. **亚毫秒原话召回（SQLite WAL + FTS5）**：针对 `C++`、`foo.bar()`、`--dry-run` 以及中文混合查询做了查询净化与字面子串回退，彻底解决 FTS5 标点语法报错与中文漏召回。
3. **SHA-256 因果 DAG 时间线**：内容寻址节点 + 定宽 HLC 全序，支持 `fork` / 双父节点 `merge` / `diff` / 环路检查与跨工具原子 manifest 同步。
4. **<=280 Token 尾区锚点编译器**：采用 `max(BPE估算, 保守符号分词)` 双模式计数，按 `Goal > Rules > Dead-ends > Todos > Anchors` 优先级打包并做二分截断，数学上保证任意输入不超过 280 tokens。
5. **安全边界**：零开放 HTTP 端口（严格 stdio JSON-RPC 2.0 MCP，同时兼容 `Content-Length` 与 NDJSON 帧），内置密钥与本机路径脱敏检查。

内置了可复现的 200k 上下文 5 轮压缩基准测试（`npx memlock bench --seed 42 --markdown`，4 个领域共 117 条探针/55 条负向红线）：`memlock` 达到 **100.00% 约束保留率、0.00% 静默漂移、最大 249/280 锚点 Token（100% 合规）** 与 **0.447ms 宿主机实测 p50 召回**（对比滑动窗口 14.53%、滚动摘要 27.35%、扁平关键词 89.74%），并附带纯原生 HTML/CSS/JS 的 GitHub Pages 在线实验室（可交互测试 280 Token 打包与 DAG）：

- GitHub：https://github.com/EmbrainTech/memlock
- 在线演示：https://embraintech.github.io/memlock/

欢迎各位大佬试跑交流、提 Issue 或建议！
```

---

## 5. 掘金 (Juejin)

**Title**:
`零运行时依赖！我用 Node 24 内置 SQLite 给 Claude Code / Codex / Cursor 造了一个抗 /compact 失忆的统一大脑（附 200k 压缩基准）`

**Post Body**:
```markdown
## 背景：为什么 Coding Agent 一到 `/compact` 就容易“翻车”？

长对话进入 100k–200k tokens 后，各家工具都会触发上下文压缩或滚动摘要。自然语言摘要在压缩日志时非常擅长“概括大意”，却极易丢失工程上最致命的两类信息：
1. **负向红线约束**（如 `NEVER add runtime dependencies`、`禁止修改旧版鉴权校验`）；
2. **精确标识符与路径**（如 `C++`、`src/core/store.ts::sanitizeFtsQuery`）。

而市面上不少记忆插件要么依赖 Python + Docker + 向量库，要么在本地起一个未鉴权的 HTTP 端口把记忆明文暴露给本机任意进程。

## `memlock` 的设计思路（100% 净室 TypeScript + Zero Deps）

`memlock`（[GitHub](https://github.com/EmbrainTech/memlock)）选择彻底回归轻量与确定性：
- **`package.json` 的 `dependencies: {}` 严格为空**，核心直接基于 Node 24 原生内置的 `node:sqlite`（SQLite 3.53+ WAL + FTS5）。
- **零开放 HTTP 端口**，仅通过本地 CLI 与 `stdio` JSON-RPC 2.0 MCP 通信。

### 核心特性一览

1. **`npx memlock init` 一键接入五大编码 CLI**
   同时支持 `claude-code`、`codex-cli`、`cursor`、`opencode`、`gemini-cli`，采用 `<!-- memlock:begin/end -->` 与 `# memlock:begin/end` 标记块及非破坏式 JSON 深度合并，重复执行严格幂等。

2. **双层亚毫秒召回引擎（FTS5 BM25 + 字面子串回退）**
   针对代码搜索中常见的 `C++`、`foo.bar()`、`--dry-run` 以及中文词组，查询净化器自动对危险标点或非 ASCII 文本触发 `instr(lower(content), lower(?))` 确定性回退，避免 `fts5: syntax error`。

3. **SHA-256 内容寻址因果 DAG 与跨工具同步**
   将 `goal`、`rule`、`todo`、`done`、`deadend`、`decision`、`anchor`、`checkpoint` 串成不可变有向无环图，支持分支、`merge`、`diff` 与原子临时文件替换同步。

4. **严格 `<=280` Token 尾区锚点编译器**
   为防止代码符号或中文把普通 `chars/4` 估算撑爆，采用 `max(bpeApprox, conservative)` 双模式计数，结合优先级背包与二分字符截断，保证压后锚点稳定控制在 280 tokens 以内。

5. **可复现 200k 上下文压缩基准测试（`bench/`）**
   一行命令即可在本机复现 4 个工程领域、200k tokens（每 40k 压缩 1 次，共 5 轮、117 条约束探针）的 4 策略对比（Seed 42 下准确度与预算完全确定，`p50`/`p99` 延迟取决于宿主机）：
   - `memlock-exoskeleton`：**100.00% 约束保留率**、**100.00% 负向红线存活**、**0.00% 静默漂移**、锚点最大 **249 / 280 tokens**（100% 合规）、实测 p50 召回 **0.447 ms**
   - 对比基线：`flat-keyword-memory`（89.74% 保留 / 10.26% 漂移）、`naive-rolling-summary`（27.35% 保留 / 0% 负向红线）、`sliding-window`（14.53% 保留 / 0% 负向红线）
   ```bash
   npx memlock bench --seed 42 --markdown
   ```

欢迎体验 GitHub Pages 纯静态交互实验室（含 280 Token 锚点实时打包器与基准浏览器）：
👉 https://embraintech.github.io/memlock/
```
