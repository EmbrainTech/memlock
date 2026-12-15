import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runBenchmarkSuite, formatBenchmarkMarkdown } from '../bench/runner.js';
import type { StrategyBenchmarkMetrics } from '../src/core/types.js';

function stripNonDeterministic(m: StrategyBenchmarkMetrics): Omit<
  StrategyBenchmarkMetrics,
  'recallLatencyP50Ms' | 'recallLatencyP99Ms'
> {
  const { recallLatencyP50Ms: _p50, recallLatencyP99Ms: _p99, ...rest } = m;
  return rest;
}

describe('200k Compaction Benchmark Suite (Determinism, Retention & <=280 Token Budget)', () => {
  it('produces deterministic accuracy and budget metrics across repeated seed=42 runs and beats all 3 baselines', async () => {
    const run1 = await runBenchmarkSuite({ seed: 42, targetTokens: 200_000 });
    const run2 = await runBenchmarkSuite({ seed: 42, targetTokens: 200_000 });

    assert.equal(run1.version, '1.0.0');
    assert.equal(run1.seed, 42);
    assert.equal(run1.targetTokens, 200_000);
    assert.equal(run1.strategies.length, 4);

    assert.deepEqual(
      run1.strategies.map(stripNonDeterministic),
      run2.strategies.map(stripNonDeterministic),
      'Deterministic accuracy and budget metrics must be identical for identical seed',
    );

    const memlock = run1.strategies.find((s) => s.strategy === 'memlock-exoskeleton');
    assert.ok(memlock, 'memlock-exoskeleton strategy must be present');

    assert.ok(
      memlock.anchorTokensMax <= 280,
      `Expected anchorTokensMax <= 280, got ${memlock.anchorTokensMax}`,
    );
    assert.equal(
      memlock.anchorBudgetCompliancePct,
      100,
      'memlock anchor budget compliance must be 100%',
    );

    const baselines = run1.strategies.filter((s) => s.strategy !== 'memlock-exoskeleton');
    assert.equal(baselines.length, 3);
    for (const base of baselines) {
      assert.ok(
        memlock.constraintRetentionPct > base.constraintRetentionPct,
        `memlock (${memlock.constraintRetentionPct}%) must beat ${base.strategy} (${base.constraintRetentionPct}%) on constraintRetentionPct`,
      );
      assert.ok(
        memlock.negativeGuardrailSurvivalPct >= base.negativeGuardrailSurvivalPct,
        `memlock (${memlock.negativeGuardrailSurvivalPct}%) must match or beat ${base.strategy} (${base.negativeGuardrailSurvivalPct}%) on negativeGuardrailSurvivalPct`,
      );
      assert.ok(
        memlock.anchorBudgetCompliancePct > base.anchorBudgetCompliancePct,
        `memlock (${memlock.anchorBudgetCompliancePct}%) must beat ${base.strategy} (${base.anchorBudgetCompliancePct}%) on anchorBudgetCompliancePct`,
      );
      assert.ok(
        memlock.silentDriftRatePct <= base.silentDriftRatePct,
        `memlock drift (${memlock.silentDriftRatePct}%) must not exceed ${base.strategy} (${base.silentDriftRatePct}%)`,
      );
    }

    const md = formatBenchmarkMarkdown(run1);
    assert.ok(md.includes('memlock-exoskeleton'));
    assert.ok(md.includes('sliding-window'));
  });
});
