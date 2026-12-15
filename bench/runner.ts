import { evaluateStrategyOnTrajectory } from './baselines.js';
import { ALL_BENCHMARK_DOMAINS, generateDomainTrajectory } from './corpus.js';
import type {
  BenchmarkDomain,
  BenchmarkRunOptions,
  BenchmarkSuiteReport,
  DomainTrajectory,
  StrategyBenchmarkMetrics,
  StrategyName,
  StrategyTrajectoryOutcome,
} from './types.js';

const STRATEGIES: readonly StrategyName[] = [
  'sliding-window',
  'naive-rolling-summary',
  'flat-keyword-memory',
  'memlock-exoskeleton',
] as const;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function computePct(numerator: number, denominator: number): number {
  if (denominator <= 0) {
    return 0;
  }
  return round2((numerator / denominator) * 100);
}

function computePercentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return round3(sorted[idx] ?? 0);
}

function aggregateStrategyOutcomes(
  strategy: StrategyName,
  outcomes: readonly StrategyTrajectoryOutcome[],
): StrategyBenchmarkMetrics {
  let totalConstraints = 0;
  let retainedConstraints = 0;
  let negativeGuardrailsTotal = 0;
  let negativeGuardrailsSurvived = 0;
  let silentDriftEvents = 0;
  let totalProbes = 0;
  let anchorTokensMax = 0;
  let anchorBudgetCompliantCount = 0;
  let anchorBudgetTotalChecks = 0;
  const allLatencies: number[] = [];

  for (const outcome of outcomes) {
    totalConstraints += outcome.totalConstraints;
    retainedConstraints += outcome.retainedConstraints;
    negativeGuardrailsTotal += outcome.negativeGuardrailsTotal;
    negativeGuardrailsSurvived += outcome.negativeGuardrailsSurvived;
    silentDriftEvents += outcome.silentDriftEvents;
    totalProbes += outcome.totalProbes;
    anchorBudgetCompliantCount += outcome.anchorBudgetCompliantCount;
    anchorBudgetTotalChecks += outcome.anchorBudgetTotalChecks;

    for (const tok of outcome.anchorTokensObserved) {
      if (tok > anchorTokensMax) {
        anchorTokensMax = tok;
      }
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
    silentDriftEvents,
    silentDriftRatePct: computePct(silentDriftEvents, totalProbes),
    recallLatencyP50Ms: computePercentile(allLatencies, 0.5),
    recallLatencyP99Ms: computePercentile(allLatencies, 0.99),
    anchorTokensMax,
    anchorBudgetCompliancePct: computePct(anchorBudgetCompliantCount, anchorBudgetTotalChecks),
  };
}

export async function runBenchmarkSuite(
  options: BenchmarkRunOptions = {},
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
    }),
  );

  const compactionCyclesPerTrajectory =
    trajectories[0]?.compactionCycles ?? Math.max(1, Math.round(targetTokens / compactionIntervalTokens));

  const strategies: StrategyBenchmarkMetrics[] = STRATEGIES.map((strategy) => {
    const outcomes = trajectories.map((trajectory) =>
      evaluateStrategyOnTrajectory(strategy, trajectory),
    );
    return aggregateStrategyOutcomes(strategy, outcomes);
  });

  return {
    version: '1.0.0',
    seed,
    targetTokens,
    compactionIntervalTokens,
    compactionCyclesPerTrajectory,
    trajectories: trajectories.length,
    generatedAtIso: new Date().toISOString(),
    strategies,
  };
}

export function formatBenchmarkMarkdown(report: BenchmarkSuiteReport): string {
  const lines: string[] = [
    `# memlock 200k-Token Context Compaction Benchmark (v${report.version})`,
    '',
    `- **Seed**: \`${report.seed}\``,
    `- **Target tokens per trajectory**: \`${report.targetTokens.toLocaleString('en-US')}\``,
    `- **Compaction interval**: \`${report.compactionIntervalTokens.toLocaleString('en-US')}\` tokens (\`${report.compactionCyclesPerTrajectory}\` cycles/trajectory)`,
    `- **Trajectories evaluated**: \`${report.trajectories}\``,
    '',
    '| Strategy | Constraint Retention | Negative Guardrail Survival | Silent Drift Rate | Recall p50 (ms) | Recall p99 (ms) | Max Anchor Tokens | <=280 Budget Compliance |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];

  for (const row of report.strategies) {
    lines.push(
      `| \`${row.strategy}\` | ${row.constraintRetentionPct.toFixed(2)}% (${row.retainedConstraints}/${row.totalConstraints}) | ${row.negativeGuardrailSurvivalPct.toFixed(2)}% (${row.negativeGuardrailsSurvived}/${row.negativeGuardrailsTotal}) | ${row.silentDriftRatePct.toFixed(2)}% (${row.silentDriftEvents}) | ${row.recallLatencyP50Ms.toFixed(3)} | ${row.recallLatencyP99Ms.toFixed(3)} | ${row.anchorTokensMax} | ${row.anchorBudgetCompliancePct.toFixed(2)}% |`,
    );
  }

  lines.push('');
  return lines.join('\n');
}
