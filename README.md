<div align="center">

# memlock

**Cross-Agent Lossless Anti-Amnesia Exoskeleton & Unified Local Brain**

*Stop losing negative constraints, superseded decisions, CJK compounds, and exact code symbols every time your coding agent runs `/compact`.*

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13.0-339933.svg)](https://nodejs.org/)
[![Runtime Deps: 0](https://img.shields.io/badge/Runtime%20Dependencies-0-blue.svg)](./package.json)
[![MCP 2025: Stdio Only](https://img.shields.io/badge/MCP%202025-Stdio%20JSON--RPC%202.0-indigo.svg)](#security--zero-dependency-model)
[![Interactive Playground](https://img.shields.io/badge/Pages-Interactive%20Simulator-0ea5e9.svg)](https://embraintech.github.io/memlock/)

[English](./README.md) · [简体中文](./README.zh-CN.md) · [Interactive GitHub Pages](https://embraintech.github.io/memlock/) · [Launch Kit](./docs/launch/LAUNCH_KIT.md)

</div>

---

![memlock Architecture](./assets/hero-architecture.svg)

## Why `memlock`?

When coding agents cross 100k–200k tokens and run `/compact` or rolling summarization, prose summaries silently drop **negative guardrails** (*"NEVER bind unauthenticated localhost HTTP ports"*), leak **stale overridden rules** alongside new policies, contaminate `main` with experimental branch notes, and miss exact code symbols (`C++`, `C#`, `foo.bar()`, `@types/node`) or non-contiguous CJK compounds (`数据库锁死`).

`memlock` solves this deterministically in 100% clean-room TypeScript with **zero runtime dependencies** (`dependencies: {}`), running directly on **Node `>=22.13.0` LTS built-in `node:sqlite` (WAL + FTS5 + Trigram)**:

- **Zero-Friction Auto-Capture (`npx memlock init --import`)**: Configures **Claude Code**, **Codex CLI**, **Cursor**, **OpenCode**, and **Gemini CLI** without clobbering existing configs, wires fast `memlock hook` commands, auto-syncs `.memlock/ANCHOR.md`, and deterministically imports rules/dead-ends/anchors from `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules/*.mdc`, `CONTRIBUTING.md`, recent `git log`, and JSONL transcripts.
- **4-Tier Sub-Millisecond Recall at 10,000 Nodes**: Combines SQLite FTS5 BM25 (`porter unicode61` + split `norm_tokens`), native SQLite FTS5 **`trigram`** (`C++`, `foo.bar()`, `@types/node`, `--dry-run`), indexed **`cjk_bigrams`** (`数据库锁死` -> `0.37ms`), and a deterministic zero-dep engineering synonym fallback (`forbid third-party packages` -> `0.76ms`), while **excluding superseded rules by default**.
- **Branch-Isolated SHA-256 Causal DAG (`O(N)` Verify)**: `active_state` is strictly keyed by `(branch, state_key)` so experiments on `feat-exp` never leak into `main`, `merge` replays active state via `(hlcTs, id)` LWW, `--supersedes` cleanly retires contradicted rules, and 10,000-node `verifyIntegrity()` runs in **34.8ms** (down from 5,170ms).
- **Fair `<=280`-Token Tail Anchor**: Uses `max(bpeApprox, conservative)` with 2-pass tier reservation so 50 active rules never starve Goal, Dead-ends, or Todos, emitting a compact overflow pointer (`[+35R +4X omitted -> memlock_recall]`) strictly inside `<=280` tokens.
- **Default-On Security & MCP 2025**: Secret and home-path scrubbing is **ON by default** on both CLI `pin` and MCP `memlock_pin` (redacting API/Stripe/Slack/GitHub/Google/npm keys, JWTs, DB URIs, PEM blocks, and Windows/POSIX home paths). Sync manifests enforce SHA-256 tamper rejection. Stdio-only MCP 2025 supports Tools, Resources (`memlock://anchor/main`, `memlock://status`, `memlock://timeline/main`), Prompts (`restore-after-compact`, `pin-session-rules`), and a 10 MiB hard frame guard.

---

## 30-Second Quickstart

Requires **Node.js `>=22.13.0`** (Node 22 LTS or Node 24+, using built-in `node:sqlite`).

```bash
# 1. Initialize all 5 coding CLIs and auto-import existing project rules & git pitfalls
npx memlock init --import

# Preview config changes without touching disk
npx memlock init --tools claude-code,codex-cli,cursor --dry-run

# 2. Pin hard constraints (scrubbed by default; detects conflicts automatically)
npx memlock pin --kind goal --content "Ship WAL engine without breaking public API"
npx memlock pin --kind rule --key no-deps --content "NEVER add third-party runtime dependencies"
npx memlock pin --kind deadend --content "Raw FTS5 MATCH fails on C++, C#, and foo.bar()"

# 3. Inspect live health dashboard, token meter, and <=280-token anchor
npx memlock status
npx memlock anchor

# 4. Recall symbols, CJK compounds, or paraphrases in <1ms
npx memlock recall "C++"
npx memlock recall "数据库锁死"
npx memlock recall "forbid third-party packages"
```

---

## 5-Tool Adapter Matrix (`npx memlock init`)

Running `npx memlock init` is **idempotent** and **zero-clobber**, preferring an installed `memlock` binary on `PATH` and falling back cleanly to `npx -y memlock`:

| Coding CLI | Generated / Updated Artifacts (in `--dir`) | Integration Mechanism |
|---|---|---|
| **Claude Code** | `.mcp.json`, `.claude/settings.json`, `CLAUDE.md` | Stdio MCP (`--dir .`) + `memlock hook session-start` & `pre-compact` (transcript auto-capture) + protocol block |
| **Codex CLI** | `.codex/config.toml`, `AGENTS.md` | Marker-bounded `[mcp_servers.memlock]` TOML block (`--dir .`) + shared `AGENTS.md` protocol |
| **Cursor** | `.cursor/mcp.json`, `.cursor/rules/memlock.mdc` | Stdio MCP config (`--dir .`) + `alwaysApply: true` MDC rule |
| **OpenCode** | `opencode.json`, `AGENTS.md` | Local stdio MCP command (`--dir .`) + shared `AGENTS.md` protocol |
| **Gemini CLI** | `.gemini/settings.json`, `GEMINI.md` | Stdio MCP config (`--dir .`) + `GEMINI.md` protocol block |

---

## Stdio MCP 2025 Surface (`npx memlock mcp --dir .`)

Negotiates protocol versions `2025-06-18`, `2025-03-26`, and `2024-11-05` over strict **stdio JSON-RPC 2.0** (both `Content-Length` and NDJSON framing, 10 MiB max frame guard, strict `-32602` validation, zero open HTTP ports):

| Primitive | Name / URI | Purpose |
|---|---|---|
| **Tool** | `memlock_recall` | 4-tier FTS5 + Trigram + CJK Bigram + Synonym recall (excludes superseded by default) |
| **Tool** | `memlock_pin` | Append node to SHA-256 DAG with default-on scrubbing, conflict warnings, and `supersedes` |
| **Tool** | `memlock_anchor` | Compile branch-scoped `<=280`-token tail anchor with tier fairness & overflow pointer |
| **Tool** | `memlock_dag` | `timeline`, `checkpoint`, `diff`, `verify`, `fork`, `merge`, `archive`, and `status` |
| **Resource** | `memlock://anchor/<branch>`, `memlock://status`, `memlock://timeline/<branch>` | Live read-only MCP resources for anchor, status, and timeline |
| **Prompt** | `restore-after-compact`, `pin-session-rules` | Built-in compaction recovery and session-rule audit workflows |

---

## CLI Reference

```text
memlock init       [--dir <path>] [--tools <csv|all>] [--import] [--dry-run] [--force] [--json]
memlock pin        --kind <goal|rule|todo|done|deadend|decision|anchor|event> --content <text> [--key <k>] [--branch <b>] [--supersedes <id|key>] [--no-scrub] [--json]
memlock recall     <query> [--limit <n>] [--branch <b>] [--kind <k>] [--include-archived] [--include-superseded] [--json]
memlock anchor     [--max-tokens <n>] [--branch <b>] [--quiet] [--json]
memlock status     [--branch <b>] [--dir <path>] [--json]
memlock ls         [--branch <b>] [--kind <k>] [--status <active|done|archived>] [--json]
memlock archive    <key|id> [--branch <b>] [--json]
memlock import     [--dir <path>] [--branch <b>] [--transcript <path>] [--no-git] [--no-docs] [--no-scrub] [--json]
memlock hook       <session-start|pre-compact> [--dir <path>] [--branch <b>] [--format <plain|claude-hook-json>] [--transcript <path>]
memlock checkpoint [--label <text>] [--branch <b>] [--tool <t>] [--quiet] [--json]
memlock dag        <timeline|diff|fork|merge|verify> [--branch <b>] [--from <ref>] [--to <ref>] [--limit <n>] [--json]
memlock sync       <export|import|roundtrip> [--file <path>] [--tool <t>] [--since <seq>] [--json]
memlock doctor     [--dir <path>] [--json]
memlock mcp        [--dir <path>]
memlock bench      [--seed <n>] [--tokens <n>] [--interval <n>] [--skip-scale] [--json] [--markdown]
```

---

## Honest, Un-Rigged 200k Adversarial Benchmark (`bench/`)

![memlock 200k Benchmark](./assets/benchmark-200k.svg)

`bench/` deterministically synthesizes **200,000-token engineering trajectories** across 4 domains (`refactor-ts`, `security-auth`, `distributed-wal`, `api-migration`) with **5 compaction cycles (every 40k tokens)** and **146 probes** (including **75 negative guardrails** and **48 adversarial probes**: keyed LWW overrides, keyless `--supersedes` replacements, paraphrases, CJK compounds `数据库锁死`, 2-char/scoped code symbols `C#`/`@types/node`/`C++`/`foo.bar()`, and `feat-exp` branch isolation).

- **Zero rigging & apples-to-apples inputs**: No cherry-picked regex sabotage, no artificial padding, zero label peeking, and zero corpus override shortcuts (`memlock` resolves keyless overrides via its own `detectRuleConflicts()` engine). Both `bm25-recency-rag` and `memlock-exoskeleton` receive the **exact same structured pin/override records** and use the **exact same top-3 recall limit**, reporting both **Always-On Compaction Anchor Tokens (`<=280t`)** and **Max Total Scored Context (Anchor + Recall)** transparently.

Reproduce locally anytime:

```bash
pnpm bench
# or:
npx memlock bench --seed 42 --markdown
npx memlock bench --seed 42 --json
```

Exact measured output (`docs/bench-snapshot.json`, v2.0.0, `--seed 42`):

| Strategy | Constraint Retention | Negative Guardrails | Adversarial Probes | Silent Drift | Recall p50 / p99* | Always-On Anchor (`<=280t`) | Max Scored Context (Anchor+Recall) | `<=280` Anchor Compliance |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `sliding-window` | 11.64% (17/146) | 0.00% (0/75) | 4.17% (2/48) | 88.36% (129) | 0.012 / 0.044 ms | 8122 | 8122 | 0.00% |
| `rolling-summary` | 86.30% (126/146) | 92.00% (69/75) | 58.33% (28/48) | 13.70% (20) | 0.002 / 0.019 ms | 438 | 1638 | 30.00% |
| `extractive-rule-summary` | 71.92% (105/146) | 92.00% (69/75) | 41.67% (20/48) | 28.08% (41) | 0.001 / 0.006 ms | 278 | 278 | 100.00% |
| `bm25-recency-rag` | 82.88% (121/146) | 85.33% (64/75) | 47.92% (23/48) | 17.12% (25) | 0.356 / 1.774 ms | 0 (none) | 359 | 0.00% |
| **`memlock-exoskeleton`** | **100.00% (146/146)** | **100.00% (75/75)** | **100.00% (48/48)** | **0.00% (0)** | **0.677 / 5.649 ms** | **276** | **365** | **100.00%** |

### 10,000-Node Live Scale & 50-Rule Stress Proof (`scale10k`)

| Operation (10,000 WAL DAG Nodes) | Measured Result* | Notes |
|---|---:|---|
| `dag.verifyIntegrity()` | **49.63 ms** | O(N) `Int32Array` Kahn + FTS5/Trigram bitmaps (down from 5,170ms) |
| FTS5 Recall (50 queries) | **1.277 ms** p50 / **2.932 ms** p99 | Per-branch supersession + fork-aware join |
| Symbol Recall (`C++`, `foo.bar()`, `C#`) | **0.399 ms** | Native SQLite FTS5 `trigram` + indexed code path |
| CJK Compound Recall (`数据库锁死`) | **0.503 ms** | Indexed `cjk_bigrams` column (zero full-table scan) |
| Paraphrase Recall (`forbid third-party packages`) | **1.026 ms** | Deterministic engineering synonym fallback |
| 50-Rule Anchor Stress | **277 / 280 tokens** | Goal, top Rules, Dead-end, Todo & overflow trailer preserved |

> *Deterministic vs. host-dependent metrics: All retention, guardrail, adversarial, drift, token-cap, and budget compliance numbers are deterministic for `--seed 42`. `*` Latency numbers depend on host CPU, OS, and disk I/O (measured on Windows NTFS, Node `v24.22.1`, SQLite `3.53.4`).*

---

## Security & Zero-Dependency Model

- **Zero Runtime Dependencies**: `package.json` enforces `"dependencies": {}`. Only `typescript` and `@types/node` exist in `devDependencies`.
- **Zero Open HTTP Ports**: Strictly `stdio` MCP and local CLI — never binds a TCP/HTTP/WebSocket listener.
- **Default-On Secret & Path Scrubbing**: Automatically redacts API keys (`sk-`, `sk_live_`, `rk_live_`, `AIza`, `xox*`, `npm_`, `gh*_`, `github_pat_`, `AKIA`), JWTs, DB URIs with credentials, Bearer tokens, PEM private keys, and Windows/POSIX home paths before writing (`--no-scrub` / `scrub: false` opt-out). `memlock doctor` scans `content`, `key`, and `metadata`.
- **Cryptographic Sync Verification**: `applySyncManifest()` recomputes and enforces `computeNodeId(...) === node.id`, rejecting tampered nodes with `MEMLOCK_SYNC_HASH_MISMATCH`.

---

## Interactive Playground

Try the **200k `/compact` Catastrophe Simulator**, **Live 4-Tier Recall Demo**, **`<=280`-Token Tail-Anchor Compiler**, **Honest Benchmark Explorer**, and **Causal DAG / 5-Tool Previewer** right in your browser (zero external JS/CDNs):

**[https://embraintech.github.io/memlock/](https://embraintech.github.io/memlock/)**

---

## License

MIT License — Copyright (c) 2026 [EmbrainTech](https://github.com/EmbrainTech). See [LICENSE](./LICENSE).
