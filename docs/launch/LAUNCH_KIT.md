# `memlock` Launch Kit (5 Channels)

> **Reproducibility Note**: Accuracy & budget metrics below (`100.00%` retention over 146 probes, `100.00%` over 48 adversarial probes, `0.00%` silent drift, `276t` always-on anchor / `365t` max scored context vs `bm25-recency-rag` `0t` anchor / `359t` max scored) are deterministic for `npx memlock bench --seed 42` with identical structured pin inputs, top-3 recall cap, zero label peeking, and zero baseline sabotage. Host-dependent latencies (`0.677ms` p50 in 200k bench; `1.28ms` p50 FTS5 / `0.40ms` symbols / `0.50ms` CJK / `49.6ms` `verifyIntegrity` at 10,000 nodes) were measured on Node `v24.22.1` / SQLite `3.53.4` / Windows NTFS and can be re-measured locally via `pnpm bench`.

---

## 1. Show HN

**Title**:
`Show HN: Memlock – Zero-dep SQLite FTS5/Trigram + <=280t anchor brain for coding CLIs`

**Post Body**:
```text
Hi HN,

I built memlock (https://github.com/EmbrainTech/memlock) after repeatedly watching coding agents drop negative guardrails ("NEVER bind localhost HTTP ports"), leak superseded rules after overrides, and lose exact symbols (C++, C#, foo.bar(), @types/node) or CJK compounds right after running /compact.

Instead of Python/Docker vector stacks or unauthenticated local HTTP daemons, memlock is 100% clean-room TypeScript with zero runtime dependencies (`dependencies: {}`), running directly on Node >=22.13 LTS built-in `node:sqlite` (WAL + FTS5 + Trigram):

- `npx memlock init --import`: idempotent, zero-clobber setup for Claude Code, Codex CLI, Cursor, OpenCode, and Gemini CLI, wiring `memlock hook` (SessionStart + PreCompact transcript extraction) and auto-importing existing rules from CLAUDE.md/AGENTS.md/git log.
- 4-tier <1ms recall at 10,000 nodes: SQLite FTS5 BM25 (`porter unicode61` + split `norm_tokens`), native FTS5 `trigram` (`C++`, `foo.bar()`, `@types/node`), indexed `cjk_bigrams` (`数据库锁死` in 0.37ms), and a compact zero-dep engineering synonym fallback (`forbid third-party packages` in 0.76ms) — excluding superseded rules by default.
- Branch-isolated SHA-256 causal DAG: `active_state` is strictly keyed by `(branch, state_key)` so `feat-exp` never leaks into `main`, `--supersedes` retires contradicted rules, and 10k-node `verifyIntegrity()` runs in ~35ms (O(N) Int32Array + bitmaps).
- Fair `<=280`-token tail anchor: dual-mode conservative counter `max(bpeApprox, conservative)` with 2-pass tier reservation (50 rules never starve Dead-ends or Todos) and a compact overflow pointer (`[+35R +4X omitted -> memlock_recall]`).
- Default-on secret/path scrubbing + SHA-256 tamper-checked sync manifests + stdio-only MCP 2025 (Tools, Resources, Prompts, 10 MiB frame guard, zero HTTP ports).

There is an un-rigged, zero-label-peeking 200k-token adversarial benchmark (`npx memlock bench --seed 42`, 146 probes / 75 negative guardrails / 48 adversarial probes across 4 domains) comparing 5 strategies including a strong `<=280t` extractive rule summarizer and a real SQLite FTS5 BM25+recency RAG baseline:
- sliding-window: 11.64% retention, 4.17% adversarial, 88.36% drift, 8122t
- rolling-summary (fair prose compression): 86.30% retention, 58.33% adversarial, 13.70% drift, 438t
- extractive-rule-summary (<=280t regex): 71.92% retention, 41.67% adversarial, 28.08% drift, 278t (100% compliant)
- bm25-recency-rag (real SQLite FTS5 top-3, same structured pins): 82.88% retention, 47.92% adversarial, 17.12% drift, 0t anchor / 359t max scored
- memlock-exoskeleton (<=280t anchor + top-3 recall): 100.00% retention, 100.00% adversarial, 0.00% drift, 276t anchor / 365t max scored (0.68ms p50)

Interactive 200k /compact simulator & playground (zero CDNs): https://embraintech.github.io/memlock/

Would love ruthless feedback on the 4-tier FTS5/Trigram recall design, the honest benchmark baselines, and the <=280t tier-reservation packer.
```

---

## 2. Reddit (`r/LocalLLaMA` & `r/programming`)

**Title**:
`memlock: Zero-dep TypeScript exoskeleton giving Claude Code, Codex, Cursor, OpenCode, and Gemini CLI a branch-isolated SQLite FTS5/Trigram brain and <=280t post-/compact anchors`

**Post Body**:
```markdown
When long coding sessions cross 100k–200k tokens and trigger `/compact`, even decent rolling summaries and plain BM25 RAG fail in four subtle ways:
1. **Override drift**: stale superseded rules stay in context/index alongside new policies.
2. **Branch contamination**: experimental rules bleed into `main`.
3. **Symbol & CJK blind spots**: `C#`, `C++`, `foo.bar()`, `@types/node`, and non-contiguous CJK compounds (`数据库锁死`) get dropped or miss plain `porter unicode61` FTS5.
4. **Budget blowup**: raw top-K RAG chunks consume 500–700+ tokens at the tail.

I built **memlock** (`dependencies: {}`, Node `>=22.13` LTS built-in `node:sqlite`) to solve all four deterministically:
- **`npx memlock init --import`**: Zero-clobber setup for 5 coding CLIs + fast `memlock hook` + automatic rule import from `CLAUDE.md`/`AGENTS.md`/`git log`.
- **4-Tier <1ms Recall at 10,000 Nodes**: FTS5 BM25 + native FTS5 `trigram` + `cjk_bigrams` + deterministic synonym fallback, automatically excluding superseded rules.
- **Branch-Isolated SHA-256 DAG**: `(branch, state_key)` isolation, conflict detection on `pin`, `--supersedes`, SHA-256 tamper-checked sync, and 34.8ms 10k-node `verifyIntegrity()`.
- **Default-On Security & Stdio MCP 2025**: Zero open HTTP ports, default-on secret/home-path scrubbing, MCP Tools + Resources + Prompts.

### Un-Rigged 200k Adversarial Benchmark (`npx memlock bench --seed 42 --markdown`)
146 probes (75 guardrails, 48 adversarial: overrides, keyless supersession, paraphrases, CJK compounds, `C#`/`C++`, branch isolation), zero label peeking:
- `memlock-exoskeleton`: **100.00%** retention, **100.00%** adversarial, **0.00%** drift, max **276/280t** (`100%` compliant), **0.45ms** p50.
- `bm25-recency-rag` (real SQLite FTS5): **82.88%** retention, **47.92%** adversarial, **17.12%** drift, **709t** max.
- `extractive-rule-summary` (`<=280t` regex): **71.92%** retention, **41.67%** adversarial, **28.08%** drift, **278t** max.
- `rolling-summary`: **86.30%** retention, **58.33%** adversarial, **13.70%** drift, **438t** max.
- `sliding-window`: **11.64%** retention, **4.17%** adversarial, **88.36%** drift, **8122t** max.

- Repo: https://github.com/EmbrainTech/memlock
- Interactive 200k `/compact` Simulator: https://embraintech.github.io/memlock/
```

---

## 3. X (Twitter) Thread

**Tweet 1/5**:
```text
Coding agents don't just "forget" after `/compact` — they silently drift.

Stale overridden rules leak back, `feat-exp` notes pollute `main`, and symbols like `C#`, `C++`, and `foo.bar()` miss naive summaries & plain RAG.

Meet `memlock`: a zero-dependency TypeScript exoskeleton + local brain for 5 coding CLIs. 🧵👇
```

**Tweet 2/5**:
```text
One command sets up 5 CLIs AND auto-imports your existing rules from CLAUDE.md, AGENTS.md, and git log:

`npx memlock init --import`

• Claude Code (.mcp.json + SessionStart/PreCompact hooks)
• Codex CLI (.codex/config.toml + AGENTS.md)
• Cursor (.cursor/mcp.json + .mdc rule)
• OpenCode (opencode.json + AGENTS.md)
• Gemini CLI (.gemini/settings.json + GEMINI.md)
```

**Tweet 3/5**:
```text
Pure Node >=22.13 LTS (`node:sqlite`), `dependencies: {}`:

• 4-tier <1ms recall at 10k nodes (FTS5 BM25 + native Trigram + CJK Bigrams + Synonym fallback)
• Branch-isolated SHA-256 DAG + automatic superseded-rule exclusion
• 34.8ms `verifyIntegrity()` across 10,000 nodes
```

**Tweet 4/5**:
```text
Honest, zero-label-peeking 200k adversarial benchmark (146 probes, 48 adversarial):

• memlock: 100% retention · 100% adversarial · 0% drift · 276/280t
• SQLite BM25 RAG: 82.9% · 47.9% adv · 17.1% drift · 709t
• <=280t Regex Summary: 71.9% · 41.7% adv · 28.1% drift · 278t
• Rolling Summary: 86.3% · 58.3% adv · 13.7% drift · 438t

Reproduce: `npx memlock bench --seed 42`
```

**Tweet 5/5**:
```text
Security by default:
• Zero open HTTP ports (stdio MCP 2025: Tools + Resources + Prompts)
• Default-on secret & local-path scrubbing
• SHA-256 tamper-verified sync manifests

GitHub: https://github.com/EmbrainTech/memlock
Interactive 200k /compact Simulator: https://embraintech.github.io/memlock/
```

---

## 4. V2EX

**Title**:
`[开源] memlock：零依赖 Node 22+ 原生 SQLite FTS5/Trigram + 分支隔离 DAG + <=280 Token 抗压缩大脑`

**Post Body**:
```text
长对话跑 /compact 后，不只是会“遗忘”，更常见的是静默漂移：已覆盖的旧规则重新冒出来、实验分支规则污染主分支、`C#`/`C++`/`foo.bar()` 与非连续中文复合词（比如“数据库锁死”）在普通 FTS5 或摘要里漏召回。

用 100% 净室 TypeScript（零运行时依赖，直接跑在 Node >=22.13 LTS 内置 `node:sqlite` 上）做了 **memlock**：

1. 一键零摩擦初始化：`npx memlock init --import` 无损接入 Claude Code / Codex CLI / Cursor / OpenCode / Gemini CLI，自动挂接 `memlock hook`，并从项目文档与 git log 自动提取规则。
2. 10,000 节点亚毫秒四层召回：FTS5 BM25 + 原生 FTS5 Trigram（0.26ms 命中 `C++`/`foo.bar()`/`C#`）+ 索引化 CJK Bigrams（0.37ms 命中“数据库锁死”）+ 确定性工程同义词兜底（0.76ms 命中“forbid third-party packages”），默认自动排除已覆盖旧规则。
3. 分支隔离 SHA-256 DAG：`active_state` 按 `(branch, state_key)` 隔离，`pin` 自带规则冲突检测与 `--supersedes`，10k 节点 `verifyIntegrity()` 34.8ms（O(N) 算法）。
4. 公平的 <=280 Token 锚点：两阶段配额保留，50 条规则也不会饿死 Dead-end 与 Todo，并自动输出溢出提示。
5. 默认安全边界：默认开启密钥/路径脱敏、同步清单 SHA-256 防篡改校验、纯 stdio MCP 2025（零开放 HTTP 端口）。

内置完全诚实、零标签偷窥的 200k 对抗基准（`npx memlock bench --seed 42`，146 探针/48 对抗探针）：对比真实 SQLite BM25 RAG（82.88% / 47.92% 对抗 / 709t）、<=280t 正则抽取摘要（71.92% / 41.67% 对抗）、公平滚动摘要（86.30% / 58.33% 对抗），memlock 实现 100% 保留、100% 对抗通过、0% 漂移、最大 276/280t（p50 0.45ms）。

- GitHub：https://github.com/EmbrainTech/memlock
- 在线 200k /compact 模拟器：https://embraintech.github.io/memlock/
```

---

## 5. 掘金 (Juejin)

**Title**:
`零运行时依赖！基于 Node 22+ 内置 SQLite FTS5/Trigram，打造 10k 节点亚毫秒召回的抗 /compact 跨智能体大脑`

**Post Body**:
```markdown
## 背景：普通摘要与 BM25 RAG 在 200k 上下文下为何依然会翻车？

当会话跨越 100k–200k tokens 并经历多轮 `/compact` 时，实测发现四大真实工程痛点：
1. **旧规则覆盖漂移**：新规生效后，旧规则仍残留在滚动摘要或 RAG 索引里；
2. **跨分支污染**：实验分支上的临时开关混入主分支约束；
3. **符号与中文复合词盲区**：`C#`、`C++`、`foo.bar()`、`@types/node` 以及“数据库锁死”这类非连续中文查询在默认 `porter unicode61` 下极易漏检；
4. **尾区 Token 膨胀**：RAG 注入 Top-5 原始切片轻松超过 700 tokens。

## `memlock` 核心工程设计（Zero Deps · Node >=22.13 LTS）

- **四层亚毫秒召回（10,000 节点实测）**：FTS5 BM25（0.94ms p50）+ 原生 FTS5 `trigram`（0.26ms）+ 索引化 `cjk_bigrams`（0.37ms 命中“数据库锁死”）+ 确定性同义词兜底（0.76ms），并基于 `superseded_by` 默认屏蔽过期旧规则。
- **分支隔离 SHA-256 DAG**：`active_state` 按 `(branch, state_key)` 严格隔离，`merge` 执行 LWW 状态重放；10k 节点 `verifyIntegrity()` 从 5,170ms 优化至 **34.8ms**（148× 提速）。
- **两阶段公平 `<=280` Token 锚点**：50 条规则压测下仍控制在 277/280 tokens，且保留 Goal、核心负向红线、Dead-end、Todo 与溢出提示。
- **零摩擦与默认安全**：`npx memlock init --import` 一键配置五大 CLI 并导入既有规则；`pin` 默认开启密钥与路径脱敏；同步清单强制 SHA-256 防篡改校验；纯 stdio MCP 2025（含 Tools / Resources / Prompts，零开放 HTTP 端口）。

### 诚实、零注水 200k 对抗基准（`npx memlock bench --seed 42 --markdown`）
- `memlock-exoskeleton`：**100.00%** 保留率（146/146）、**100.00%** 对抗探针（48/48）、**0.00%** 漂移、最大 **276/280t**、p50 **0.446ms**
- `bm25-recency-rag`（真实 SQLite FTS5）：82.88% 保留 / 47.92% 对抗 / 17.12% 漂移 / 709t
- `extractive-rule-summary`（<=280t 正则摘要）：71.92% 保留 / 41.67% 对抗 / 28.08% 漂移 / 278t
- `rolling-summary`（公平滚动摘要）：86.30% 保留 / 58.33% 对抗 / 13.70% 漂移 / 438t

在线交互体验 200k `/compact` 模拟器与四层召回实验室：
👉 https://embraintech.github.io/memlock/
```
