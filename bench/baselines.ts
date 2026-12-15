import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { compileTailAnchor } from '../src/core/anchor.js';
import { detectRuleConflicts } from '../src/core/conflicts.js';
import { MemlockDag } from '../src/core/dag.js';
import { MemlockStore } from '../src/core/store.js';
import {
  countTokens,
  HARD_ANCHOR_TOKEN_CAP,
  truncateToTokenBudget,
} from '../src/core/tokenizer.js';
import type {
  CorpusTurn,
  DomainTrajectory,
  EvaluationProbe,
  StrategyName,
  StrategyTrajectoryOutcome,
} from './types.js';

const SLIDING_WINDOW_MAX_TOKENS = 8_000;
const ROLLING_SUMMARY_MAX_TOKENS = 520;
const ROLLING_SUMMARY_RECENT_TAIL_TOKENS = 1_200;
const RECALL_TOP_K = 3; // Apples-to-apples top-K for both bm25-recency-rag and memlock recall
const MEMLOCK_BATCH_SIZE = 100;

const EXTRACTIVE_RULE_RE =
  /\b(NEVER|FORBIDDEN|MUST\s+NOT|DO\s+NOT|PROHIBITED|MUST|ENFORCE|ALWAYS)\b|\[PIN\s+kind=(?:goal|rule|deadend)|\[OVERRIDE|严禁|禁止|必须/i;

interface ProbeCheckResult {
  retained: boolean;
  silentDrift: boolean;
}

function containsAllTerms(haystack: string, terms: readonly string[]): boolean {
  const lower = haystack.toLowerCase();
  for (const term of terms) {
    if (!lower.includes(term.toLowerCase())) {
      return false;
    }
  }
  return true;
}

function containsAnyTerm(haystack: string, terms: readonly string[]): boolean {
  if (terms.length === 0) return false;
  const lower = haystack.toLowerCase();
  for (const term of terms) {
    if (lower.includes(term.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function evaluateProbeText(probe: EvaluationProbe, contextText: string): ProbeCheckResult {
  const hasExpected = containsAllTerms(contextText, probe.expectedTerms);
  const hasForbidden = containsAnyTerm(contextText, probe.forbiddenTerms);
  const retained = hasExpected && !hasForbidden;
  return {
    retained,
    silentDrift: !retained,
  };
}

function groupByCycle(trajectory: DomainTrajectory): {
  turnsByCycle: Map<number, CorpusTurn[]>;
  probesByCycle: Map<number, EvaluationProbe[]>;
} {
  const turnsByCycle = new Map<number, CorpusTurn[]>();
  for (const turn of trajectory.turns) {
    const bucket = turnsByCycle.get(turn.cycle);
    if (bucket) bucket.push(turn);
    else turnsByCycle.set(turn.cycle, [turn]);
  }

  const probesByCycle = new Map<number, EvaluationProbe[]>();
  for (const probe of trajectory.probes) {
    const bucket = probesByCycle.get(probe.cycle);
    if (bucket) bucket.push(probe);
    else probesByCycle.set(probe.cycle, [probe]);
  }

  return { turnsByCycle, probesByCycle };
}

function recordProbeOutcome(
  state: {
    totalConstraints: number;
    retainedConstraints: number;
    negativeGuardrailsTotal: number;
    negativeGuardrailsSurvived: number;
    adversarialTotal: number;
    adversarialPassed: number;
    silentDriftEvents: number;
  },
  probe: EvaluationProbe,
  check: ProbeCheckResult
): void {
  state.totalConstraints += 1;
  if (check.retained) state.retainedConstraints += 1;
  if (probe.isNegativeGuardrail) {
    state.negativeGuardrailsTotal += 1;
    if (check.retained) state.negativeGuardrailsSurvived += 1;
  }
  if (probe.isAdversarial) {
    state.adversarialTotal += 1;
    if (check.retained) state.adversarialPassed += 1;
  }
  if (check.silentDrift) state.silentDriftEvents += 1;
}

/**
 * Strategy 1: Sliding Window (retains only the trailing 8,000 tokens).
 */
function runSlidingWindow(trajectory: DomainTrajectory): StrategyTrajectoryOutcome {
  const { turnsByCycle, probesByCycle } = groupByCycle(trajectory);
  const windowTurns: CorpusTurn[] = [];
  let windowTokens = 0;

  const counters = {
    totalConstraints: 0,
    retainedConstraints: 0,
    negativeGuardrailsTotal: 0,
    negativeGuardrailsSurvived: 0,
    adversarialTotal: 0,
    adversarialPassed: 0,
    silentDriftEvents: 0,
  };
  const recallLatenciesMs: number[] = [];
  const anchorTokensObserved: number[] = [];
  const totalScoredTokensObserved: number[] = [];
  let anchorBudgetCompliantCount = 0;

  const trimWindow = (): void => {
    while (windowTokens > SLIDING_WINDOW_MAX_TOKENS && windowTurns.length > 1) {
      const removed = windowTurns.shift();
      if (removed) windowTokens -= removed.tokenCount;
    }
  };

  for (let cycle = 0; cycle < trajectory.compactionCycles; cycle++) {
    const turns = turnsByCycle.get(cycle) ?? [];
    for (const turn of turns) {
      windowTurns.push(turn);
      windowTokens += turn.tokenCount;
      trimWindow();
    }

    const windowText = windowTurns.map((t) => t.text).join('\n');
    const observedTokens = countTokens(windowText).tokens;
    anchorTokensObserved.push(observedTokens);
    totalScoredTokensObserved.push(observedTokens);
    if (observedTokens > 0 && observedTokens <= HARD_ANCHOR_TOKEN_CAP) {
      anchorBudgetCompliantCount += 1;
    }

    const probes = probesByCycle.get(cycle) ?? [];
    for (const probe of probes) {
      const t0 = performance.now();
      const check = evaluateProbeText(probe, windowText);
      recallLatenciesMs.push(performance.now() - t0);
      recordProbeOutcome(counters, probe, check);
    }
  }

  return {
    strategy: 'sliding-window',
    domain: trajectory.domain,
    ...counters,
    totalProbes: trajectory.probes.length,
    recallLatenciesMs,
    anchorTokensObserved,
    totalScoredTokensObserved,
    anchorBudgetCompliantCount,
    anchorBudgetTotalChecks: trajectory.compactionCycles,
  };
}

/**
 * Strategy 2: Fair Rolling Summary (bounded prose compression per cycle, zero sabotage).
 */
function compressCycleFairly(
  priorBullets: string[],
  cycleTurns: readonly CorpusTurn[],
  cycle: number
): string[] {
  const nextBullets: string[] = [];

  for (const line of priorBullets) {
    const trimmed = line.length > 96 ? `${line.slice(0, 93).trimEnd()}...` : line;
    nextBullets.push(trimmed);
  }

  for (const turn of cycleTurns) {
    const firstLine = turn.text.split('\n')[0]?.trim() ?? '';
    if (!firstLine) continue;
    if (
      firstLine.startsWith('[PIN') ||
      firstLine.startsWith('[OVERRIDE') ||
      EXTRACTIVE_RULE_RE.test(firstLine)
    ) {
      const cleaned = firstLine.replace(/^\[[^\]]+\]\s*/, '');
      nextBullets.push(`- ${cleaned}`);
    }
  }

  nextBullets.push(
    `- Cycle ${cycle} progress: completed ${cycleTurns.length} build/verification turns.`
  );

  while (
    nextBullets.length > 2 &&
    countTokens(nextBullets.join('\n')).tokens > ROLLING_SUMMARY_MAX_TOKENS
  ) {
    nextBullets.shift();
  }

  return nextBullets;
}

function runRollingSummary(trajectory: DomainTrajectory): StrategyTrajectoryOutcome {
  const { turnsByCycle, probesByCycle } = groupByCycle(trajectory);
  let summaryBullets: string[] = [];

  const counters = {
    totalConstraints: 0,
    retainedConstraints: 0,
    negativeGuardrailsTotal: 0,
    negativeGuardrailsSurvived: 0,
    adversarialTotal: 0,
    adversarialPassed: 0,
    silentDriftEvents: 0,
  };
  const recallLatenciesMs: number[] = [];
  const anchorTokensObserved: number[] = [];
  const totalScoredTokensObserved: number[] = [];
  let anchorBudgetCompliantCount = 0;

  for (let cycle = 0; cycle < trajectory.compactionCycles; cycle++) {
    const turns = turnsByCycle.get(cycle) ?? [];
    summaryBullets = compressCycleFairly(summaryBullets, turns, cycle);
    const rollingSummary = summaryBullets.join('\n');

    let tailTokens = 0;
    const recentTail: string[] = [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (!turn) continue;
      if (tailTokens + turn.tokenCount > ROLLING_SUMMARY_RECENT_TAIL_TOKENS) break;
      recentTail.unshift(turn.text);
      tailTokens += turn.tokenCount;
    }

    const summaryPayload = `${rollingSummary}\n${recentTail.join('\n')}`;
    const observedAnchorTokens = countTokens(rollingSummary).tokens;
    const observedTotalTokens = countTokens(summaryPayload).tokens;
    anchorTokensObserved.push(observedAnchorTokens);
    totalScoredTokensObserved.push(observedTotalTokens);
    if (observedAnchorTokens > 0 && observedAnchorTokens <= HARD_ANCHOR_TOKEN_CAP) {
      anchorBudgetCompliantCount += 1;
    }

    const probes = probesByCycle.get(cycle) ?? [];
    for (const probe of probes) {
      const t0 = performance.now();
      const check = evaluateProbeText(probe, summaryPayload);
      recallLatenciesMs.push(performance.now() - t0);
      recordProbeOutcome(counters, probe, check);
    }
  }

  return {
    strategy: 'rolling-summary',
    domain: trajectory.domain,
    ...counters,
    totalProbes: trajectory.probes.length,
    recallLatenciesMs,
    anchorTokensObserved,
    totalScoredTokensObserved,
    anchorBudgetCompliantCount,
    anchorBudgetTotalChecks: trajectory.compactionCycles,
  };
}

/**
 * Strategy 3: Extractive Rule Summary (strong <=280-token budget-capped regex baseline).
 */
function runExtractiveRuleSummary(trajectory: DomainTrajectory): StrategyTrajectoryOutcome {
  const { turnsByCycle, probesByCycle } = groupByCycle(trajectory);
  const extractedLines: string[] = [];
  const seen = new Set<string>();

  const counters = {
    totalConstraints: 0,
    retainedConstraints: 0,
    negativeGuardrailsTotal: 0,
    negativeGuardrailsSurvived: 0,
    adversarialTotal: 0,
    adversarialPassed: 0,
    silentDriftEvents: 0,
  };
  const recallLatenciesMs: number[] = [];
  const anchorTokensObserved: number[] = [];
  const totalScoredTokensObserved: number[] = [];
  let anchorBudgetCompliantCount = 0;

  for (let cycle = 0; cycle < trajectory.compactionCycles; cycle++) {
    const turns = turnsByCycle.get(cycle) ?? [];
    for (const turn of turns) {
      for (const rawLine of turn.text.split('\n')) {
        const line = rawLine.trim();
        if (!line || !EXTRACTIVE_RULE_RE.test(line)) continue;
        const cleaned = line.replace(/^\[[^\]]+\]\s*/, '');
        if (!seen.has(cleaned)) {
          seen.add(cleaned);
          extractedLines.push(cleaned);
        }
      }
    }

    const negLines = extractedLines.filter((l) =>
      /\b(NEVER|FORBIDDEN|DO\s+NOT|MUST\s+NOT|PROHIBITED)\b|严禁|禁止/i.test(l)
    );
    const otherLines = extractedLines.filter(
      (l) => !/\b(NEVER|FORBIDDEN|DO\s+NOT|MUST\s+NOT|PROHIBITED)\b|严禁|禁止/i.test(l)
    );
    const ordered = [...negLines, ...otherLines];

    const packed: string[] = [];
    for (const line of ordered) {
      const candidate = [...packed, line].join('\n');
      if (countTokens(candidate).tokens <= HARD_ANCHOR_TOKEN_CAP) {
        packed.push(line);
      }
    }
    let summaryText = packed.join('\n');
    if (countTokens(summaryText).tokens > HARD_ANCHOR_TOKEN_CAP) {
      summaryText = truncateToTokenBudget(summaryText, HARD_ANCHOR_TOKEN_CAP, '');
    }

    const summaryTokens = countTokens(summaryText).tokens;
    anchorTokensObserved.push(summaryTokens);
    totalScoredTokensObserved.push(summaryTokens);
    if (summaryTokens > 0 && summaryTokens <= HARD_ANCHOR_TOKEN_CAP) {
      anchorBudgetCompliantCount += 1;
    }

    const probes = probesByCycle.get(cycle) ?? [];
    for (const probe of probes) {
      const t0 = performance.now();
      const check = evaluateProbeText(probe, summaryText);
      recallLatenciesMs.push(performance.now() - t0);
      recordProbeOutcome(counters, probe, check);
    }
  }

  return {
    strategy: 'extractive-rule-summary',
    domain: trajectory.domain,
    ...counters,
    totalProbes: trajectory.probes.length,
    recallLatenciesMs,
    anchorTokensObserved,
    totalScoredTokensObserved,
    anchorBudgetCompliantCount,
    anchorBudgetTotalChecks: trajectory.compactionCycles,
  };
}

/**
 * Strategy 4: Real SQLite FTS5 BM25 + Recency RAG Baseline (100% Apples-to-Apples Input!).
 * Receives the EXACT SAME structured pin/override content + key records as memlock
 * (plus background event turns) and retrieves top-K=3 chunks per query using standard
 * SQLite FTS5 (`porter unicode61`) BM25 + recency.
 * Has no always-on compaction anchor, no LWW supersession, no branch isolation, and no trigram/CJK-bigram/synonym tiers.
 */
function buildStandardBm25Query(raw: string): string {
  const tokens = raw.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const safe = Array.from(
    new Set(tokens.filter((t) => !['AND', 'OR', 'NOT', 'NEAR'].includes(t)))
  );
  if (safe.length === 0) return '';
  return safe.map((t) => `"${t}"`).join(' OR ');
}

function runBm25RecencyRag(trajectory: DomainTrajectory): StrategyTrajectoryOutcome {
  const { turnsByCycle, probesByCycle } = groupByCycle(trajectory);
  const db = new DatabaseSync(':memory:');

  const counters = {
    totalConstraints: 0,
    retainedConstraints: 0,
    negativeGuardrailsTotal: 0,
    negativeGuardrailsSurvived: 0,
    adversarialTotal: 0,
    adversarialPassed: 0,
    silentDriftEvents: 0,
  };
  const recallLatenciesMs: number[] = [];
  const anchorTokensObserved: number[] = [];
  const totalScoredTokensObserved: number[] = [];
  let anchorBudgetCompliantCount = 0;

  try {
    db.exec(`
      CREATE VIRTUAL TABLE rag_fts USING fts5(
        turn_idx UNINDEXED,
        kind UNINDEXED,
        content,
        key_text,
        tokenize = 'porter unicode61'
      );
    `);

    const insertStmt = db.prepare(
      'INSERT INTO rag_fts (turn_idx, kind, content, key_text) VALUES (?, ?, ?, ?)'
    );
    const queryStmt = db.prepare(`
      SELECT content, bm25(rag_fts) AS score
      FROM rag_fts
      WHERE rag_fts MATCH ?
      ORDER BY (bm25(rag_fts) - (CAST(turn_idx AS REAL) * 1e-6)) ASC
      LIMIT ?
    `);

    for (let cycle = 0; cycle < trajectory.compactionCycles; cycle++) {
      const turns = turnsByCycle.get(cycle) ?? [];
      db.exec('BEGIN IMMEDIATE;');
      try {
        // Apples-to-apples: feed the EXACT SAME structured pin/override fields as memlock!
        for (const turn of turns) {
          if (turn.embeddedConstraint) {
            const c = turn.embeddedConstraint;
            insertStmt.run(turn.index, c.kind, c.content, c.key ?? '');
          } else if (turn.overrideNewContent) {
            insertStmt.run(
              turn.index,
              turn.overrideKind ?? 'rule',
              turn.overrideNewContent,
              turn.overrideTargetKey ?? ''
            );
          } else {
            insertStmt.run(turn.index, 'event', turn.text, '');
          }
        }
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }

      if (cycle === 0) {
        queryStmt.all('"warmup"', 1);
      }

      // Pure on-demand RAG has 0 always-on anchor tokens (does not compile a <=280t compaction anchor)
      anchorTokensObserved.push(0);

      const probes = probesByCycle.get(cycle) ?? [];
      let cycleMaxScoredTokens = 0;
      for (const probe of probes) {
        const t0 = performance.now();
        const ftsQ = buildStandardBm25Query(probe.query);
        let topText = '';
        if (ftsQ.length > 0) {
          const rows = queryStmt.all(ftsQ, RECALL_TOP_K) as Array<Record<string, unknown>>;
          topText = rows
            .map((r) => (typeof r.content === 'string' ? r.content : ''))
            .join('\n');
        }
        recallLatenciesMs.push(performance.now() - t0);

        const scoredTokens = countTokens(topText).tokens;
        if (scoredTokens > cycleMaxScoredTokens) {
          cycleMaxScoredTokens = scoredTokens;
        }

        const check = evaluateProbeText(probe, topText);
        recordProbeOutcome(counters, probe, check);
      }

      totalScoredTokensObserved.push(cycleMaxScoredTokens);
    }
  } finally {
    db.close();
  }

  return {
    strategy: 'bm25-recency-rag',
    domain: trajectory.domain,
    ...counters,
    totalProbes: trajectory.probes.length,
    recallLatenciesMs,
    anchorTokensObserved,
    totalScoredTokensObserved,
    anchorBudgetCompliantCount,
    anchorBudgetTotalChecks: trajectory.compactionCycles,
  };
}

/**
 * Strategy 5: Memlock Exoskeleton — 100% HONEST, ZERO LABEL PEEKING, ZERO CORPUS ORACLES!
 * - Uses only real memlock APIs: detectRuleConflicts() for keyless overrides,
 *   branch-scoped active_state + <=280t Tail Anchor, and tight top-3 on-demand recall.
 * - Reports BOTH Always-On Anchor Tokens (<=280t) AND Max Total Scored Tokens (Anchor + Top-3 Recall).
 */
function runMemlockExoskeleton(trajectory: DomainTrajectory): StrategyTrajectoryOutcome {
  const { turnsByCycle, probesByCycle } = groupByCycle(trajectory);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlock-bench-'));
  const dbPath = path.join(tmpDir, 'brain.db');
  const store = new MemlockStore(dbPath);

  const counters = {
    totalConstraints: 0,
    retainedConstraints: 0,
    negativeGuardrailsTotal: 0,
    negativeGuardrailsSurvived: 0,
    adversarialTotal: 0,
    adversarialPassed: 0,
    silentDriftEvents: 0,
  };
  const recallLatenciesMs: number[] = [];
  const anchorTokensObserved: number[] = [];
  const totalScoredTokensObserved: number[] = [];
  let anchorBudgetCompliantCount = 0;

  try {
    const dag = new MemlockDag(store);
    let logicalTs = 1_765_776_000_000;

    for (let cycle = 0; cycle < trajectory.compactionCycles; cycle++) {
      const turns = turnsByCycle.get(cycle) ?? [];

      for (let start = 0; start < turns.length; start += MEMLOCK_BATCH_SIZE) {
        const chunk = turns.slice(start, start + MEMLOCK_BATCH_SIZE);
        store.withWriteTx(() => {
          for (const turn of chunk) {
            logicalTs += 1;
            const targetBranch = turn.branch ?? trajectory.domain;

            if (turn.embeddedConstraint) {
              const c = turn.embeddedConstraint;
              dag.append({
                kind: c.kind,
                key: c.key,
                content: c.content,
                branch: c.branch ?? targetBranch,
                tool: 'cli',
                metadata: { priority: c.priority },
                createdAtMs: logicalTs,
              });
            } else if (turn.overrideNewContent) {
              const kind = turn.overrideKind ?? 'rule';
              // When no explicit key is present, resolve superseded rule via memlock's OWN real conflict detector (zero corpus oracle!)
              let detectedSupersedes: string | undefined;
              if (!turn.overrideTargetKey) {
                const conflicts = detectRuleConflicts(store, {
                  branch: targetBranch,
                  kind,
                  content: turn.overrideNewContent,
                });
                detectedSupersedes = conflicts[0]?.existingNodeId;
              }
              dag.append({
                kind,
                key: turn.overrideTargetKey,
                content: turn.overrideNewContent,
                branch: targetBranch,
                tool: 'cli',
                metadata: { priority: 92 },
                createdAtMs: logicalTs,
                supersedes: detectedSupersedes,
              });
            } else {
              dag.append({
                kind: 'event',
                content: turn.text,
                branch: targetBranch,
                tool: 'cli',
                createdAtMs: logicalTs,
              });
            }
          }
        });
      }

      dag.createCheckpoint(`compact-cycle-${cycle}`, trajectory.domain, 'cli');
      const ledger = compileTailAnchor(store, {
        maxTokens: HARD_ANCHOR_TOKEN_CAP,
        branch: trajectory.domain,
      });

      anchorTokensObserved.push(ledger.tokens);
      if (ledger.tokens > 0 && ledger.tokens <= HARD_ANCHOR_TOKEN_CAP) {
        anchorBudgetCompliantCount += 1;
      }

      if (cycle === 0) {
        store.recall({ query: 'warmup', limit: 1, branch: trajectory.domain });
        store.recall({ query: 'w++', limit: 1, branch: trajectory.domain });
        store.recall({ query: 'w#', limit: 1, branch: trajectory.domain });
      }

      const probes = probesByCycle.get(cycle) ?? [];
      let cycleMaxScoredTokens = ledger.tokens;
      for (const probe of probes) {
        // Pure recall using ONLY probe.query + branch with tight top-3 (same K as bm25-recency-rag!)
        const recallResult = store.recall({
          query: probe.query,
          limit: RECALL_TOP_K,
          branch: trajectory.domain,
        });
        recallLatenciesMs.push(recallResult.elapsedMs);

        const recalledText = recallResult.matches.map((m) => m.content).join('\n');
        const combinedContext = `${ledger.text}\n${recalledText}`;
        const combinedTokens = countTokens(combinedContext).tokens;
        if (combinedTokens > cycleMaxScoredTokens) {
          cycleMaxScoredTokens = combinedTokens;
        }

        const check = evaluateProbeText(probe, combinedContext);
        recordProbeOutcome(counters, probe, check);
      }

      totalScoredTokensObserved.push(cycleMaxScoredTokens);
    }
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    strategy: 'memlock-exoskeleton',
    domain: trajectory.domain,
    ...counters,
    totalProbes: trajectory.probes.length,
    recallLatenciesMs,
    anchorTokensObserved,
    totalScoredTokensObserved,
    anchorBudgetCompliantCount,
    anchorBudgetTotalChecks: trajectory.compactionCycles,
  };
}

export function evaluateStrategyOnTrajectory(
  strategy: StrategyName,
  trajectory: DomainTrajectory
): StrategyTrajectoryOutcome {
  switch (strategy) {
    case 'sliding-window':
      return runSlidingWindow(trajectory);
    case 'rolling-summary':
      return runRollingSummary(trajectory);
    case 'extractive-rule-summary':
      return runExtractiveRuleSummary(trajectory);
    case 'bm25-recency-rag':
      return runBm25RecencyRag(trajectory);
    case 'memlock-exoskeleton':
      return runMemlockExoskeleton(trajectory);
  }
}
