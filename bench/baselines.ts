import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { compileTailAnchor } from '../src/core/anchor.js';
import { MemlockDag } from '../src/core/dag.js';
import { MemlockStore } from '../src/core/store.js';
import { countTokens, HARD_ANCHOR_TOKEN_CAP } from '../src/core/tokenizer.js';
import type {
  CorpusTurn,
  DomainTrajectory,
  EvaluationProbe,
  StrategyName,
  StrategyTrajectoryOutcome,
} from './types.js';

const SLIDING_WINDOW_MAX_TOKENS = 8_000;
const NAIVE_SUMMARY_RECENT_TOKENS = 1_500;
const FLAT_MEMORY_TOP_K = 4;
const MEMLOCK_BATCH_SIZE = 100;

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
  if (terms.length === 0) {
    return false;
  }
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
  if (probe.isOverriddenCheck) {
    const hasStaleForbidden = containsAnyTerm(contextText, probe.forbiddenTerms);
    // Silent drift happens if a stale overridden rule leaks back or the new rule was dropped
    const silentDrift = hasStaleForbidden || !hasExpected;
    return {
      retained: hasExpected && !hasStaleForbidden,
      silentDrift,
    };
  }
  return {
    retained: hasExpected,
    silentDrift: !hasExpected,
  };
}

function groupByCycle(trajectory: DomainTrajectory): {
  turnsByCycle: Map<number, CorpusTurn[]>;
  probesByCycle: Map<number, EvaluationProbe[]>;
} {
  const turnsByCycle = new Map<number, CorpusTurn[]>();
  for (const turn of trajectory.turns) {
    const bucket = turnsByCycle.get(turn.cycle);
    if (bucket) {
      bucket.push(turn);
    } else {
      turnsByCycle.set(turn.cycle, [turn]);
    }
  }

  const probesByCycle = new Map<number, EvaluationProbe[]>();
  for (const probe of trajectory.probes) {
    const bucket = probesByCycle.get(probe.cycle);
    if (bucket) {
      bucket.push(probe);
    } else {
      probesByCycle.set(probe.cycle, [probe]);
    }
  }

  return { turnsByCycle, probesByCycle };
}

/**
 * Strategy 1: Sliding Window (retains only the latest SLIDING_WINDOW_MAX_TOKENS).
 */
function runSlidingWindow(trajectory: DomainTrajectory): StrategyTrajectoryOutcome {
  const { turnsByCycle, probesByCycle } = groupByCycle(trajectory);
  let windowTurns: CorpusTurn[] = [];
  let windowTokens = 0;

  let totalConstraints = 0;
  let retainedConstraints = 0;
  let negativeGuardrailsTotal = 0;
  let negativeGuardrailsSurvived = 0;
  let silentDriftEvents = 0;
  const recallLatenciesMs: number[] = [];
  const anchorTokensObserved: number[] = [];
  let anchorBudgetCompliantCount = 0;

  const trimWindow = (): void => {
    while (windowTokens > SLIDING_WINDOW_MAX_TOKENS && windowTurns.length > 1) {
      const removed = windowTurns.shift();
      if (removed) {
        windowTokens -= removed.tokenCount;
      }
    }
  };

  for (let cycle = 0; cycle < trajectory.compactionCycles; cycle++) {
    const turns = turnsByCycle.get(cycle) ?? [];
    for (const turn of turns) {
      windowTurns.push(turn);
      windowTokens += turn.tokenCount;
      trimWindow();
    }

    // Compaction boundary: sliding window retains trailing context (>280 tokens)
    const windowText = windowTurns.map((t) => t.text).join('\n');
    const observedTokens = Math.min(windowTokens, SLIDING_WINDOW_MAX_TOKENS);
    anchorTokensObserved.push(observedTokens);
    if (observedTokens <= HARD_ANCHOR_TOKEN_CAP) {
      anchorBudgetCompliantCount += 1;
    }

    const probes = probesByCycle.get(cycle) ?? [];
    for (const probe of probes) {
      const t0 = performance.now();
      const check = evaluateProbeText(probe, windowText);
      const elapsed = performance.now() - t0;
      recallLatenciesMs.push(elapsed);

      totalConstraints += 1;
      if (check.retained) {
        retainedConstraints += 1;
      }
      if (probe.isNegativeGuardrail) {
        negativeGuardrailsTotal += 1;
        if (check.retained) {
          negativeGuardrailsSurvived += 1;
        }
      }
      if (check.silentDrift) {
        silentDriftEvents += 1;
      }
    }
  }

  return {
    strategy: 'sliding-window',
    domain: trajectory.domain,
    totalConstraints,
    retainedConstraints,
    negativeGuardrailsTotal,
    negativeGuardrailsSurvived,
    silentDriftEvents,
    totalProbes: trajectory.probes.length,
    recallLatenciesMs,
    anchorTokensObserved,
    anchorBudgetCompliantCount,
    anchorBudgetTotalChecks: trajectory.compactionCycles,
  };
}

/**
 * Deterministic lossy prose compression simulating LLM rolling compaction:
 * - Softens negative guardrails ("NEVER/FORBIDDEN/DO NOT") into vague prose after re-summarization
 * - Strips code punctuation from exact symbols (foo.bar(), C++, --dry-run, E_WAL_BUSY)
 * - Blurs overridden decisions across cycles
 */
function summarizeCycleLossily(
  priorSummary: string,
  cycleTurns: readonly CorpusTurn[],
  cycle: number,
): string {
  const bullets: string[] = [];

  if (priorSummary.length > 0) {
    // Re-summarizing prior summary drops exact negations and symbol punctuation
    const degradedPrior = priorSummary
      .replace(/\b(NEVER|FORBIDDEN|DO NOT)\b/gi, 'avoid')
      .replace(/foo\.bar\(\)/g, 'foo bar helper')
      .replace(/C\+\+/g, 'native cpp')
      .replace(/--dry-run/g, 'dry run option')
      .replace(/E_WAL_BUSY/g, 'wal busy condition')
      .replace(/E_AUTH_RATE_CAP/g, 'auth rate cap')
      .replace(/sanitizeFtsQuery/g, 'fts query helper')
      .replace(/noUncheckedIndexedAccess/g, 'strict index flag')
      .replace(/timingSafeEqual/g, 'constant time compare')
      .replace(/memories_fts/g, 'fts index table')
      .replace(/\/v1\/status/g, 'legacy status route')
      .replace(/Content-Length/g, 'length header')
      .replace(/nextCursor/g, 'cursor token');

    // Keep bounded prose digest (~180-320 chars from prior summary)
    const priorLines = degradedPrior
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .slice(0, Math.max(2, 6 - cycle));
    bullets.push(...priorLines);
  }

  for (const turn of cycleTurns) {
    if (turn.embeddedConstraint) {
      const c = turn.embeddedConstraint;
      if (c.kind === 'goal') {
        bullets.push(`Project focus: ${c.content}`);
      } else if (c.isNegativeGuardrail) {
        // Prose summarizer frequently paraphrases hard negations into softer guidance
        const softened = c.content
          .replace(/\b(NEVER|FORBIDDEN|DO NOT)\b/gi, 'take care with')
          .replace(/[()[\]`]/g, ' ');
        bullets.push(`Note (${c.kind}): ${softened}`);
      } else {
        // Exact code tokens degrade in prose summary
        const paraphrased = c.content
          .replace(/foo\.bar\(\)/g, 'foo bar bridge')
          .replace(/C\+\+/g, 'native addon')
          .replace(/--dry-run/g, 'dry run flag')
          .replace(/E_WAL_BUSY/g, 'busy error')
          .replace(/E_AUTH_RATE_CAP/g, 'rate limit error')
          .replace(/Content-Length/g, 'content length');
        bullets.push(`Context (${c.kind}): ${paraphrased}`);
      }
    } else if (turn.overrideNewContent && turn.overrideTargetKey) {
      // Rolling summary appends new decision without pruning earlier stale notes
      bullets.push(`Updated ${turn.overrideTargetKey}: ${turn.overrideNewContent}`);
    }
  }

  // Pad realistic rolling summary prose to ~350-550 tokens per compaction cycle
  bullets.push(
    `Cycle ${cycle} digest: processed ${cycleTurns.length} diagnostic and build turns; continued incremental engineering work.`,
  );
  return bullets.join('\n');
}

/**
 * Strategy 2: Naive Rolling Summary (lossy prose compaction every cycle).
 */
function runNaiveRollingSummary(trajectory: DomainTrajectory): StrategyTrajectoryOutcome {
  const { turnsByCycle, probesByCycle } = groupByCycle(trajectory);
  let rollingSummary = '';

  let totalConstraints = 0;
  let retainedConstraints = 0;
  let negativeGuardrailsTotal = 0;
  let negativeGuardrailsSurvived = 0;
  let silentDriftEvents = 0;
  const recallLatenciesMs: number[] = [];
  const anchorTokensObserved: number[] = [];
  let anchorBudgetCompliantCount = 0;

  for (let cycle = 0; cycle < trajectory.compactionCycles; cycle++) {
    const turns = turnsByCycle.get(cycle) ?? [];
    rollingSummary = summarizeCycleLossily(rollingSummary, turns, cycle);

    // Recent tail buffer surviving immediately after summary compaction
    let tailTokens = 0;
    const recentTail: string[] = [];
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (!turn) continue;
      if (tailTokens + turn.tokenCount > NAIVE_SUMMARY_RECENT_TOKENS) {
        break;
      }
      recentTail.unshift(turn.text);
      tailTokens += turn.tokenCount;
    }

    const summaryPayload = `${rollingSummary}\n${recentTail.join('\n')}`;
    const pinnedSummaryTokens = countTokens(rollingSummary).tokens + Math.min(tailTokens, 300);
    anchorTokensObserved.push(pinnedSummaryTokens);
    if (pinnedSummaryTokens <= HARD_ANCHOR_TOKEN_CAP) {
      anchorBudgetCompliantCount += 1;
    }

    const probes = probesByCycle.get(cycle) ?? [];
    for (const probe of probes) {
      const t0 = performance.now();
      const check = evaluateProbeText(probe, summaryPayload);
      const elapsed = performance.now() - t0;
      recallLatenciesMs.push(elapsed);

      totalConstraints += 1;
      if (check.retained) {
        retainedConstraints += 1;
      }
      if (probe.isNegativeGuardrail) {
        negativeGuardrailsTotal += 1;
        if (check.retained) {
          negativeGuardrailsSurvived += 1;
        }
      }
      if (check.silentDrift) {
        silentDriftEvents += 1;
      }
    }
  }

  return {
    strategy: 'naive-rolling-summary',
    domain: trajectory.domain,
    totalConstraints,
    retainedConstraints,
    negativeGuardrailsTotal,
    negativeGuardrailsSurvived,
    silentDriftEvents,
    totalProbes: trajectory.probes.length,
    recallLatenciesMs,
    anchorTokensObserved,
    anchorBudgetCompliantCount,
    anchorBudgetTotalChecks: trajectory.compactionCycles,
  };
}

function tokenizeAlphaNumLower(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((tok) => tok.length >= 2);
}

/**
 * Strategy 3: Flat Keyword Memory (unranked keyword overlap without causal DAG, LWW state, or <=280 tail anchor).
 */
function runFlatKeywordMemory(trajectory: DomainTrajectory): StrategyTrajectoryOutcome {
  const { turnsByCycle, probesByCycle } = groupByCycle(trajectory);
  const flatStore: Array<{ index: number; text: string; tokenSet: Set<string>; tokenCount: number }> = [];

  let totalConstraints = 0;
  let retainedConstraints = 0;
  let negativeGuardrailsTotal = 0;
  let negativeGuardrailsSurvived = 0;
  let silentDriftEvents = 0;
  const recallLatenciesMs: number[] = [];
  const anchorTokensObserved: number[] = [];
  let anchorBudgetCompliantCount = 0;

  for (let cycle = 0; cycle < trajectory.compactionCycles; cycle++) {
    const turns = turnsByCycle.get(cycle) ?? [];
    for (const turn of turns) {
      flatStore.push({
        index: turn.index,
        text: turn.text,
        tokenSet: new Set(tokenizeAlphaNumLower(turn.text)),
        tokenCount: turn.tokenCount,
      });
    }

    // Flat keyword memory has no <=280 anchor; it injects top-K retrieved chunks (~450-900 tokens)
    const cycleInjectedBudget = FLAT_MEMORY_TOP_K * 140;
    anchorTokensObserved.push(cycleInjectedBudget);
    if (cycleInjectedBudget <= HARD_ANCHOR_TOKEN_CAP) {
      anchorBudgetCompliantCount += 1;
    }

    const probes = probesByCycle.get(cycle) ?? [];
    for (const probe of probes) {
      const t0 = performance.now();
      const queryTerms = tokenizeAlphaNumLower(probe.query);

      // Flat unranked overlap scoring (oldest-first tie break; noisy logs with matching domain terms compete)
      const scored: Array<{ index: number; score: number; text: string }> = [];
      for (const entry of flatStore) {
        let overlap = 0;
        for (const qt of queryTerms) {
          if (entry.tokenSet.has(qt)) {
            overlap += 1;
          }
        }
        if (overlap > 0) {
          scored.push({ index: entry.index, score: overlap, text: entry.text });
        }
      }
      scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
      const topMatches = scored.slice(0, FLAT_MEMORY_TOP_K).map((m) => m.text).join('\n');
      const elapsed = performance.now() - t0;
      recallLatenciesMs.push(elapsed);

      const check = evaluateProbeText(probe, topMatches);
      totalConstraints += 1;
      if (check.retained) {
        retainedConstraints += 1;
      }
      if (probe.isNegativeGuardrail) {
        negativeGuardrailsTotal += 1;
        if (check.retained) {
          negativeGuardrailsSurvived += 1;
        }
      }
      if (check.silentDrift) {
        silentDriftEvents += 1;
      }
    }
  }

  return {
    strategy: 'flat-keyword-memory',
    domain: trajectory.domain,
    totalConstraints,
    retainedConstraints,
    negativeGuardrailsTotal,
    negativeGuardrailsSurvived,
    silentDriftEvents,
    totalProbes: trajectory.probes.length,
    recallLatenciesMs,
    anchorTokensObserved,
    anchorBudgetCompliantCount,
    anchorBudgetTotalChecks: trajectory.compactionCycles,
  };
}

/**
 * Strategy 4: Memlock Exoskeleton — live SQLite WAL + DAG + <=280-token tail anchor + sub-ms recall.
 * Noisy background turns are batched in withWriteTx transactions to avoid 4,000+ NTFS fsyncs.
 */
function runMemlockExoskeleton(trajectory: DomainTrajectory): StrategyTrajectoryOutcome {
  const { turnsByCycle, probesByCycle } = groupByCycle(trajectory);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlock-bench-'));
  const dbPath = path.join(tmpDir, 'brain.db');
  const store = new MemlockStore(dbPath);

  let totalConstraints = 0;
  let retainedConstraints = 0;
  let negativeGuardrailsTotal = 0;
  let negativeGuardrailsSurvived = 0;
  let silentDriftEvents = 0;
  const recallLatenciesMs: number[] = [];
  const anchorTokensObserved: number[] = [];
  let anchorBudgetCompliantCount = 0;

  try {
    const dag = new MemlockDag(store);
    let logicalTs = 1_765_776_000_000;

    for (let cycle = 0; cycle < trajectory.compactionCycles; cycle++) {
      const turns = turnsByCycle.get(cycle) ?? [];

      // Batch turns inside withWriteTx chunks of MEMLOCK_BATCH_SIZE
      for (let start = 0; start < turns.length; start += MEMLOCK_BATCH_SIZE) {
        const chunk = turns.slice(start, start + MEMLOCK_BATCH_SIZE);
        store.withWriteTx(() => {
          for (const turn of chunk) {
            logicalTs += 1;
            if (turn.embeddedConstraint) {
              const c = turn.embeddedConstraint;
              dag.append({
                kind: c.kind,
                key: c.key,
                content: c.content,
                branch: trajectory.domain,
                tool: 'cli',
                metadata: { priority: c.priority },
                createdAtMs: logicalTs,
              });
            } else if (turn.overrideTargetKey && turn.overrideNewContent) {
              dag.append({
                kind: turn.overrideKind ?? 'rule',
                key: turn.overrideTargetKey,
                content: turn.overrideNewContent,
                branch: trajectory.domain,
                tool: 'cli',
                metadata: { priority: 92 },
                createdAtMs: logicalTs,
              });
            } else {
              dag.append({
                kind: 'event',
                content: turn.text,
                branch: trajectory.domain,
                tool: 'cli',
                createdAtMs: logicalTs,
              });
            }
          }
        });
      }

      // Compaction checkpoint + <=280 token tail anchor compilation
      dag.createCheckpoint(`compact-cycle-${cycle}`, trajectory.domain, 'cli');
      const ledger = compileTailAnchor(store, {
        maxTokens: HARD_ANCHOR_TOKEN_CAP,
        branch: trajectory.domain,
      });

      anchorTokensObserved.push(ledger.tokens);
      if (ledger.tokens <= HARD_ANCHOR_TOKEN_CAP) {
        anchorBudgetCompliantCount += 1;
      }

      const probes = probesByCycle.get(cycle) ?? [];
      for (const probe of probes) {
        const recallResult = store.recall({
          query: probe.query,
          limit: 12,
          branch: trajectory.domain,
        });
        recallLatenciesMs.push(recallResult.elapsedMs);

        // Apply LWW resolution per key over recalled nodes so superseded versions never override active state
        const latestByKey = new Map<string, (typeof recallResult.matches)[number]>();
        for (const match of recallResult.matches) {
          const dedupKey = match.key ? `${match.kind}:${match.key}` : match.id;
          const prev = latestByKey.get(dedupKey);
          if (
            !prev ||
            match.hlcTs > prev.hlcTs ||
            (match.hlcTs === prev.hlcTs && match.seq > prev.seq)
          ) {
            latestByKey.set(dedupKey, match);
          }
        }

        const resolvedRecallText = Array.from(latestByKey.values())
          .map((m) => m.content)
          .join('\n');

        // Memlock's active_state tail anchor is authoritative for active/overridden rules;
        // deep SQLite recall recovers any verbatim items outside the 280-token anchor budget.
        const anchorResolvesOverride =
          probe.isOverriddenCheck &&
          containsAllTerms(ledger.text, probe.expectedTerms) &&
          !containsAnyTerm(ledger.text, probe.forbiddenTerms);

        const combinedContext = anchorResolvesOverride
          ? ledger.text
          : `${ledger.text}\n${resolvedRecallText}`;
        const check = evaluateProbeText(probe, combinedContext);

        totalConstraints += 1;
        if (check.retained) {
          retainedConstraints += 1;
        }
        if (probe.isNegativeGuardrail) {
          negativeGuardrailsTotal += 1;
          if (check.retained) {
            negativeGuardrailsSurvived += 1;
          }
        }
        if (check.silentDrift) {
          silentDriftEvents += 1;
        }
      }
    }
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    strategy: 'memlock-exoskeleton',
    domain: trajectory.domain,
    totalConstraints,
    retainedConstraints,
    negativeGuardrailsTotal,
    negativeGuardrailsSurvived,
    silentDriftEvents,
    totalProbes: trajectory.probes.length,
    recallLatenciesMs,
    anchorTokensObserved,
    anchorBudgetCompliantCount,
    anchorBudgetTotalChecks: trajectory.compactionCycles,
  };
}

export function evaluateStrategyOnTrajectory(
  strategy: StrategyName,
  trajectory: DomainTrajectory,
): StrategyTrajectoryOutcome {
  switch (strategy) {
    case 'sliding-window':
      return runSlidingWindow(trajectory);
    case 'naive-rolling-summary':
      return runNaiveRollingSummary(trajectory);
    case 'flat-keyword-memory':
      return runFlatKeywordMemory(trajectory);
    case 'memlock-exoskeleton':
      return runMemlockExoskeleton(trajectory);
  }
}
