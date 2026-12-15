<div align="center">

# memlock

**Cross-Agent Lossless Anti-Amnesia Exoskeleton & Unified Local Brain**

*Stop losing negative constraints, architecture decisions, and exact file symbols every time your coding agent runs `/compact`.*

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](./LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24.0.0-339933.svg)](https://nodejs.org/)
[![Runtime Deps: 0](https://img.shields.io/badge/Runtime%20Dependencies-0-blue.svg)](./package.json)
[![MCP: Stdio Only](https://img.shields.io/badge/MCP-Stdio%20JSON--RPC%202.0-indigo.svg)](#security-and-zero-dependency-model)
[![Interactive Playground](https://img.shields.io/badge/Pages-Interactive%20Explorer-0ea5e9.svg)](https://embraintech.github.io/memlock/)

[English](./README.md) · [简体中文](./README.zh-CN.md) · [Interactive GitHub Pages](https://embraintech.github.io/memlock/) · [Launch Kit](./docs/launch/LAUNCH_KIT.md)

</div>

---

![memlock Architecture](./assets/hero-architecture.svg)

## Why `memlock`?

When coding agents cross 100k–200k tokens and trigger context compaction (`/compact` or rolling summarization), prose summaries silently drop **negative guardrails** (*"NEVER modify legacy auth validator"*), **exact symbol names** (`C++`, `sanitizeFtsQuery`), and **open dead-ends**. Existing memory tools either require Python/Docker/cloud services, run unauthenticated local HTTP servers, or lose verbatim precision behind lossy LLM summarization.

`memlock` takes a deterministic, 100% clean-room TypeScript approach built directly on **Node 24's built-in `node:sqlite` (SQLite 3.53+ WAL + FTS5)**:

- **30-Second Unified Setup (`npx memlock init`)**: Safely configures **Claude Code**, **Codex CLI**, **Cursor**, **OpenCode**, and **Gemini CLI** using marker-bounded blocks and non-clobbering JSON deep-merges.
- **Sub-Millisecond Verbatim Recall**: Dual-tier SQLite FTS5 BM25 + literal substring fallback (`<1ms` p50 on local corpora) that handles code punctuation (`C++`, `foo.bar()`, `--dry-run`) and CJK queries without FTS5 syntax errors.
- **Content-Addressed SHA-256 Causal DAG**: Append-only timeline of `goal`, `rule`, `todo`, `done`, `deadend`, `decision`, `anchor`, `checkpoint`, and `event` nodes with HLC total ordering, branch/fork/merge/diff, and cycle rejection.
- **Deterministic `<=280`-Token Tail Anchor**: Compiles an ultra-compact ledger pinned at the prompt tail that survives arbitrary `/compact` cycles, enforced by a dual-mode conservative token counter `max(bpeApprox, conservative)`.
- **Zero Open HTTP Ports & Zero Runtime Dependencies**: `dependencies: {}` in `package.json`. Strictly stdio JSON-RPC 2.0 MCP (both `Content-Length` and NDJSON framing) plus built-in secret/path scrubbing.

---

## 30-Second Quickstart

Requires **Node.js `>=24.0.0`** (uses built-in `node:sqlite`).

```bash
# 1. Initialize adapters for all 5 coding CLIs inside your project directory
npx memlock init

# Or target specific CLIs / preview diffs without touching disk
npx memlock init --tools claude-code,codex-cli,cursor --dry-run

# 2. Pin hard constraints, dead-ends, and goals
npx memlock pin --kind goal --content "Ship WAL engine without breaking public API"
npx memlock pin --kind rule --key no-deps --content "NEVER add runtime npm dependencies"
npx memlock pin --kind deadend --content "Raw FTS5 MATCH fails on C++ and foo.bar()"

# 3. Compile your <=280-token post-/compact tail anchor
npx memlock anchor

# 4. Recall verbatim constraints in <1ms
npx memlock recall "C++"
```

---

## 5-Tool Adapter Matrix (`npx memlock init`)

Running `npx memlock init` is **idempotent** and **zero-clobber**: existing JSON keys, TOML sections, and Markdown outside `<!-- memlock:begin -->` ... `<!-- memlock:end -->` markers are preserved intact.

| Coding CLI | Generated / Updated Artifacts (in `--dir`) | Integration Mechanism |
|---|---|---|
| **Claude Code** | `.mcp.json`, `.claude/settings.json`, `CLAUDE.md` | Stdio MCP + `SessionStart` (`compact\|startup\|resume`) & `PreCompact` hooks + protocol block |
| **Codex CLI** | `.codex/config.toml`, `AGENTS.md` | Marker-bounded `[mcp_servers.memlock]` TOML block + shared `AGENTS.md` protocol |
| **Cursor** | `.cursor/mcp.json`, `.cursor/rules/memlock.mdc` | Stdio MCP config + `alwaysApply: true` MDC rule |
| **OpenCode** | `opencode.json`, `AGENTS.md` | Local stdio MCP array entry + shared `AGENTS.md` protocol |
| **Gemini CLI** | `.gemini/settings.json`, `GEMINI.md` | Stdio MCP config + `GEMINI.md` protocol block |

---

## Architecture Deep Dive

### 1. Sub-Millisecond SQLite WAL + FTS5 Dual-Tier Recall
- **Concurrency-Safe WAL**: File-backed `.memlock/brain.db` enforces `PRAGMA journal_mode = WAL`, `synchronous = NORMAL`, `busy_timeout = 5000`, `foreign_keys = ON`, and `BEGIN IMMEDIATE` write transactions with bounded exponential backoff + jitter on `SQLITE_BUSY`.
- **Adversarial Query Safety**: `sanitizeFtsQuery()` quotes alphanumeric tokens safely for `memories_fts` (`porter unicode61`) and automatically triggers deterministic literal `instr(lower(content), lower(?))` fallback when queries contain code punctuation (`+`, `.`, `/`, `:`, `-`, `(`, `)`) or non-ASCII/CJK text.

### 2. Content-Addressed SHA-256 Causal DAG & Cross-Tool Sync
- Every node ID is `sha256(canonicalJson({ kind, branch, tool, key, content, parents, hlcTs }))` with fixed-width Hybrid Logical Clocks (`<epochMs>-<seq4>-<tool>`).
- Supports `fork`, `merge` (2-parent merge checkpoints), `diff`, `timeline`, and `verify` (cycle & missing-edge checks).
- **Cross-Tool Atomic Sync (`memlock sync`)**: Exports portable `sync.manifest.json` snapshots via temp-file + atomic `renameSync` (with bounded Windows `EPERM`/`EBUSY` retry) and merges via idempotent `INSERT OR IGNORE` DAG union + `(hlcTs, id)` Last-Write-Wins `active_state`.

### 3. `<=280`-Token Tail-Anchor Compiler
Naive `chars / 4` token estimators overflow real BPE tokenizers on symbol-heavy file paths and CJK text. `memlock` computes:

```text
tokens = max(countBpeApproxTokens(text), countConservativeTokens(text))
```

And packs active state in strict priority order (`HEADER -> GOAL -> RULES (negation first) -> DEADENDS -> TODOS -> ANCHORS`) with binary-search item truncation so `tokens <= maxTokens <= 280` holds as a mathematical invariant.

```text
[MEMLOCK ANCHOR | b:main | h:9f4a21c8 | c:e27b4d10]
G: Ship WAL engine without breaking public API
R: NEVER add runtime npm dependencies
X: Raw FTS5 MATCH fails on C++ and foo.bar()
T: Run pnpm bench --seed 42
A: src/core/store.ts::sanitizeFtsQuery
```

---

## Stdio MCP Tools (`npx memlock mcp`)

`memlock` exposes 4 deterministic tools over **strict stdio JSON-RPC 2.0** (supporting both `Content-Length` headers and newline-delimited JSON, with zero output on notifications):

| Tool | Parameters | Purpose |
|---|---|---|
| `memlock_recall` | `{ query, limit?, branch?, kind? }` | Sub-ms FTS5 + literal fallback verbatim recall |
| `memlock_pin` | `{ kind, content, key?, branch?, tool? }` | Append node to SHA-256 DAG & update LWW `active_state` |
| `memlock_anchor` | `{ maxTokens?, branch? }` | Compile `<=280`-token post-`/compact` tail anchor |
| `memlock_dag` | `{ action, branch?, label?, fromRef?, toRef?, limit? }` | Run `timeline`, `checkpoint`, `diff`, or `verify` |

---

## CLI Reference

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

## Reproducible 200k Compaction Benchmark (`bench/`)

![memlock 200k Benchmark](./assets/benchmark-200k.svg)

`bench/` deterministically synthesizes **200,000-token engineering trajectories** across 4 domains (`refactor-ts`, `security-auth`, `distributed-wal`, `api-migration`) with **5 compaction cycles (every 40k tokens)** and evaluates 4 strategies on identical constraint/guardrail probes.

Reproduce locally anytime:

```bash
pnpm bench
# or directly:
npx memlock bench --seed 42 --markdown
npx memlock bench --seed 42 --json
```

Measured benchmark output (`docs/bench-snapshot.json`, `node dist/src/cli/index.js bench --seed 42 --json`, 117 constraint probes including 55 negative guardrails):

| Strategy | Constraint Retention | Negative Guardrails | Silent Drift | Recall p50 / p99* | Max Anchor Tokens | Budget Compliance (`<=280`) |
|---|---:|---:|---:|---:|---:|---:|
| `sliding-window` | 14.53% (17/117) | 0.00% (0/55) | 85.47% (100) | 0.013 / 0.087 ms | 7993 | 0.00% |
| `naive-rolling-summary` | 27.35% (32/117) | 0.00% (0/55) | 72.65% (85) | 0.003 / 0.011 ms | 606 | 0.00% |
| `flat-keyword-memory` | 89.74% (105/117) | 100.00% (55/55) | 10.26% (12) | 0.608 / 4.505 ms | 560 | 0.00% |
| **`memlock-exoskeleton`** | **100.00% (117/117)** | **100.00% (55/55)** | **0.00% (0)** | **0.447 / 10.978 ms** | **249** | **100.00%** |

> *Deterministic vs. host-dependent metrics: Retention, negative guardrail survival, silent drift, max anchor tokens (`249 <= 280`), and budget compliance (`100.00%`) are deterministic across runs for `--seed 42`; `*` recall `p50`/`p99` latencies depend on host CPU, OS, and disk I/O (measured on Windows NTFS with Node `v24.22.1`).*

---

## Security & Zero-Dependency Model

- **Zero Runtime Dependencies**: `package.json` enforces `"dependencies": {}`. Only `typescript` and `@types/node` appear in `devDependencies`.
- **Zero Open HTTP Ports**: Unlike local memory servers that bind unauthenticated HTTP ports, `memlock` communicates strictly over `stdio` or local CLI invocations.
- **Built-in Secret & Path Scrubber**: `memlock pin --scrub`, `memlock doctor`, and `pnpm lint:privacy` flag/redact API key prefixes, Bearer tokens, private key blocks, and machine-local home directory paths before data leaves the workspace.
- **Strict Workspace Isolation**: `npx memlock init` only writes inside the specified project directory (`--dir` / `cwd`) and never touches global home config folders unless explicitly directed.

---

## Interactive Showcase

Try the **Tail-Anchor Compiler Playground**, **200k Benchmark Explorer**, and **Causal DAG / 5-Tool Config Previewer** directly in your browser (zero external JS/CDNs):

**[https://embraintech.github.io/memlock/](https://embraintech.github.io/memlock/)**

---

## License

MIT License — Copyright (c) 2026 [EmbrainTech](mailto:322642589+EmbrainTech@users.noreply.github.com). See [LICENSE](./LICENSE).
