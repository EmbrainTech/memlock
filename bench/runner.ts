import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { compileTailAnchor } from '../src/core/anchor.js';
import { MemlockDag } from '../src/core/dag.js';
import { MemlockStore } from '../src/core/store.js';
import { evaluateStrategyOnTrajectory } from './baselines.js';
import { ALL_BENCHMARK_DOMAINS, generateDomainTrajectory } from './corpus.js';
import type {
  BenchmarkDomain,
  BenchmarkRunOptions,
  BenchmarkSuiteReport,
  DomainTrajectory,
  ScaleBenchmarkMetrics,
  StrategyBenchmarkMetrics,
  StrategyName,
  StrategyTrajectoryOutcome,
} from './types.js';

const STRATEGIES: readonly StrategyName[] = [
  'sliding-window',
  'rolling-summary',
  'extractive-rule-summary',
  'bm25-recency-rag',
  'memlock-exoskeleton',
] as const;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function computePct(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return round2((numerator / denominator) * 100);
}

function computePercentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return round3(sorted[idx] ?? 0);
}

function aggregateStrategyOutcomes(
  strategy: StrategyName,
  outcomes: readonly StrategyTrajectoryOutcome[]
): StrategyBenchmarkMetrics {
  let totalConstraints = 0;
  let retainedConstraints = 0;
  let negativeGuardrailsTotal = 0;
  let negativeGuardrailsSurvived = 0;
  let adversarialTotal = 0;
  let adversarialPassed = 0;
  let silentDriftEvents = 0;
  let totalProbes = 0;
  let alwaysOnAnchorTokensMax = 0;
  let maxTotalScoredTokens = 0;
  let anchorBudgetCompliantCount = 0;
  let anchorBudgetTotalChecks = 0;
  const allLatencies: number[] = [];

  for (const outcome of outcomes) {
    totalConstraints += outcome.totalConstraints;
    retainedConstraints += outcome.retainedConstraints;
    negativeGuardrailsTotal += outcome.negativeGuardrailsTotal;
    negativeGuardrailsSurvived += outcome.negativeGuardrailsSurvived;
    adversarialTotal += outcome.adversarialTotal;
    adversarialPassed += outcome.adversarialPassed;
    silentDriftEvents += outcome.silentDriftEvents;
    totalProbes += outcome.totalProbes;
    anchorBudgetCompliantCount += outcome.anchorBudgetCompliantCount;
    anchorBudgetTotalChecks += outcome.anchorBudgetTotalChecks;

    for (const tok of outcome.anchorTokensObserved) {
      if (tok > alwaysOnAnchorTokensMax) alwaysOnAnchorTokensMax = tok;
    }
    for (const tok of outcome.totalScoredTokensObserved) {
      if (tok > maxTotalScoredTokens) maxTotalScoredTokens = tok;
    }
    for (const ms of outcome.recallLatenciesMs) {
      allLatencies.push(ms);
    }
  }

  return {
    strategy,
    totalConstraints,
    retainedConstraints,
    constraintRetentionPct: computePct(retainedConstraints, totalConstraints),
    negativeGuardrailsTotal,
    negativeGuardrailsSurvived,
    negativeGuardrailSurvivalPct: computePct(negativeGuardrailsSurvived, negativeGuardrailsTotal),
    adversarialTotal,
    adversarialPassed,
    adversarialPassPct: computePct(adversarialPassed, adversarialTotal),
    silentDriftEvents,
    silentDriftRatePct: computePct(silentDriftEvents, totalProbes),
    recallLatencyP50Ms: computePercentile(allLatencies, 0.5),
    recallLatencyP99Ms: computePercentile(allLatencies, 0.99),
    alwaysOnAnchorTokensMax,
    maxTotalScoredTokens,
    anchorTokensMax: alwaysOnAnchorTokensMax,
    anchorBudgetCompliancePct: computePct(anchorBudgetCompliantCount, anchorBudgetTotalChecks),
  };
}

export function runScale10kBenchmark(): ScaleBenchmarkMetrics {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memlock-scale10k-'));
  const dbPath = path.join(tmpDir, 'brain.db');
  const store = new MemlockStore(dbPath);
  try {
    const dag = new MemlockDag(store);
    store.withWriteTx(() => {
      dag.append({ kind: 'goal', content: 'Maintain sub-millisecond recall at 10,000 DAG nodes' });
      dag.append({
        kind: 'rule',
        key: 'cpp-csharp',
        content: 'Preserve C++ ABI, C# bindings, foo.bar(), and @types/node compatibility',
      });
      dag.append({
        kind: 'rule',
        key: 'cjk-lock',
        content: '严禁忽略锁冲突：SQLite 数据库发生锁死时必须回退事务',
      });
      dag.append({
        kind: 'rule',
        key: 'no-deps',
        content: 'NEVER add third-party runtime dependencies in package.json',
      });
      for (let r = 0; r < 47; r++) {
        dag.append({
          kind: 'rule',
          key: `scale-rule-${r}`,
          content: `Rule #${r}: enforce deterministic invariant_${r} across subsystem_${r % 10}`,
        });
      }
      for (let d = 0; d < 5; d++) {
        dag.append({
          kind: 'deadend',
          key: `scale-de-${d}`,
          content: `Dead-end #${d}: avoid unbatched fsync loop on subsystem_${d}`,
        });
      }
      for (let t = 0; t < 5; t++) {
        dag.append({
          kind: 'todo',
          key: `scale-todo-${t}`,
          content: `Todo #${t}: verify checkpoint #${t} before release`,
        });
      }
      for (let i = 0; i < 9939; i++) {
        dag.append({
          kind: 'event',
          content: `Telemetry event #${i} subsystem_${i % 40} latency_probe_${i % 60} duration=${i % 90}ms`,
        });
      }
    });

    // Warm up statements once
    store.recall({ query: 'latency_probe_0', limit: 10 });
    store.recall({ query: 'C++', limit: 5 });
    store.recall({ query: 'C#', limit: 5 });
    store.recall({ query: '数据库锁死', limit: 5 });
    store.recall({ query: 'forbid third-party packages', limit: 5 });

    const tVerify = performance.now();
    const integrity = dag.verifyIntegrity();
    const verifyIntegrityMs = round3(performance.now() - tVerify);
    if (!integrity.ok) {
      throw new Error(`Scale 10k integrity check failed: ${JSON.stringify(integrity)}`);
    }

    const ftsTimings: number[] = [];
    for (let q = 0; q < 50; q++) {
      const res = store.recall({ query: `latency_probe_${q % 50}`, limit: 10 });
      ftsTimings.push(res.elapsedMs);
    }

    const sym1 = store.recall({ query: 'C++', limit: 5 });
    const sym2 = store.recall({ query: 'foo.bar()', limit: 5 });
    const sym3 = store.recall({ query: 'C#', limit: 5 });
    const symbolRecallMs = round3(Math.max(sym1.elapsedMs, sym2.elapsedMs, sym3.elapsedMs));

    const cjkRes = store.recall({ query: '数据库锁死', limit: 5 });
    const paraRes = store.recall({ query: 'forbid third-party packages', limit: 5 });

    const anchor = compileTailAnchor(store, { maxTokens: 280, branch: 'main' });

    return {
      nodeCount: integrity.nodeCount,
      verifyIntegrityMs,
      ftsRecallP50Ms: computePercentile(ftsTimings, 0.5),
      ftsRecallP99Ms: computePercentile(ftsTimings, 0.99),
      symbolRecallMs,
      cjkCompoundRecallMs: round3(cjkRes.elapsedMs),
      paraphraseRecallMs: round3(paraRes.elapsedMs),
      fiftyRuleAnchorTokens: anchor.tokens,
      fiftyRuleAnchorHasDeadendAndTodo: anchor.counts.deadends >= 1 && anchor.counts.todos >= 1,
    };
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function runBenchmarkSuite(
  options: BenchmarkRunOptions = {}
): Promise<BenchmarkSuiteReport> {
  const seed =
    typeof options.seed === 'number' && Number.isFinite(options.seed) ? Math.floor(options.seed) : 42;
  const rawTarget =
    typeof options.targetTokens === 'number' && Number.isFinite(options.targetTokens)
      ? options.targetTokens
      : 200_000;
  const rawInterval =
    typeof options.compactionIntervalTokens === 'number' &&
    Number.isFinite(options.compactionIntervalTokens)
      ? options.compactionIntervalTokens
      : 40_000;
  const targetTokens = Math.max(2_000, Math.floor(rawTarget));
  const compactionIntervalTokens = Math.max(500, Math.floor(rawInterval));
  const domains: readonly BenchmarkDomain[] =
    options.domains && options.domains.length > 0 ? options.domains : ALL_BENCHMARK_DOMAINS;

  const trajectories: DomainTrajectory[] = domains.map((domain) =>
    generateDomainTrajectory(domain, {
      baseSeed: seed,
      targetTokens,
      compactionIntervalTokens,
    })
  );

  const compactionCyclesPerTrajectory =
    trajectories[0]?.compactionCycles ??
    Math.max(1, Math.round(targetTokens / compactionIntervalTokens));

  const strategies: StrategyBenchmarkMetrics[] = STRATEGIES.map((strategy) => {
    const outcomes = trajectories.map((trajectory) =>
      evaluateStrategyOnTrajectory(strategy, trajectory)
    );
    return aggregateStrategyOutcomes(strategy, outcomes);
  });

  const scale10k = options.skipScaleCheck ? undefined : runScale10kBenchmark();

  return {
    version: '2.0.0',
    seed,
    targetTokens,
    compactionIntervalTokens,
    compactionCyclesPerTrajectory,
    trajectories: trajectories.length,
    generatedAtIso: new Date().toISOString(),
    strategies,
    ...(scale10k ? { scale10k } : {}),
  };
}

export function formatBenchmarkMarkdown(report: BenchmarkSuiteReport): string {
  const lines: string[] = [
    `# memlock 200k-Token Adversarial Compaction Benchmark (v${report.version})`,
    '',
    `- **Seed**: \`${report.seed}\``,
    `- **Target tokens per trajectory**: \`${report.targetTokens.toLocaleString('en-US')}\``,
    `- **Compaction interval**: \`${report.compactionIntervalTokens.toLocaleString('en-US')}\` tokens (\`${report.compactionCyclesPerTrajectory}\` cycles/trajectory)`,
    `- **Trajectories evaluated**: \`${report.trajectories}\``,
    '',
    '| Strategy | Constraint Retention | Negative Guardrails | Adversarial Probes | Silent Drift | Recall p50 / p99 (ms) | Always-On Anchor (<=280t) | Max Scored Context (Anchor+Recall) | <=280 Anchor Compliance |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];

  for (const row of report.strategies) {
    const anchorDisplay = row.alwaysOnAnchorTokensMax === 0 ? '0 (none)' : String(row.alwaysOnAnchorTokensMax);
    lines.push(
      `| \`${row.strategy}\` | ${row.constraintRetentionPct.toFixed(2)}% (${row.retainedConstraints}/${row.totalConstraints}) | ${row.negativeGuardrailSurvivalPct.toFixed(2)}% (${row.negativeGuardrailsSurvived}/${row.negativeGuardrailsTotal}) | ${row.adversarialPassPct.toFixed(2)}% (${row.adversarialPassed}/${row.adversarialTotal}) | ${row.silentDriftRatePct.toFixed(2)}% (${row.silentDriftEvents}) | ${row.recallLatencyP50Ms.toFixed(3)} / ${row.recallLatencyP99Ms.toFixed(3)} | ${anchorDisplay} | ${row.maxTotalScoredTokens} | ${row.anchorBudgetCompliancePct.toFixed(2)}% |`
    );
  }

  if (report.scale10k) {
    const s = report.scale10k;
    lines.push(
      '',
      `## 10,000-Node Scale & 50-Rule Stress Check`,
      '',
      `- **Nodes verified**: \`${s.nodeCount.toLocaleString('en-US')}\` | \`verifyIntegrity()\`: **${s.verifyIntegrityMs.toFixed(2)} ms**`,
      `- **FTS5 recall (50 queries)**: p50 **${s.ftsRecallP50Ms.toFixed(3)} ms** / p99 **${s.ftsRecallP99Ms.toFixed(3)} ms**`,
      `- **Symbol recall (\`C++\`, \`foo.bar()\`, \`C#\`)**: **${s.symbolRecallMs.toFixed(3)} ms**`,
      `- **CJK compound recall (\`数据库锁死\`)**: **${s.cjkCompoundRecallMs.toFixed(3)} ms**`,
      `- **Paraphrase recall (\`forbid third-party packages\`)**: **${s.paraphraseRecallMs.toFixed(3)} ms**`,
      `- **50-Rule anchor stress**: **${s.fiftyRuleAnchorTokens}/280 tokens** (deadend & todo preserved: \`${s.fiftyRuleAnchorHasDeadendAndTodo}\`)`
    );
  }

  lines.push('');
  return lines.join('\n');
}
