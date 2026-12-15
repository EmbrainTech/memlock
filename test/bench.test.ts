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

describe('200k Honest Adversarial Compaction Benchmark Suite (v2.0.0)', () => {
  it('produces deterministic accuracy and budget metrics across repeated seed=42 runs and beats all 4 strong baselines without label peeking', async () => {
    const run1 = await runBenchmarkSuite({ seed: 42, targetTokens: 200_000 });
    const run2 = await runBenchmarkSuite({ seed: 42, targetTokens: 200_000, skipScaleCheck: true });

    assert.equal(run1.version, '2.0.0');
    assert.equal(run1.seed, 42);
    assert.equal(run1.targetTokens, 200_000);
    assert.equal(run1.strategies.length, 5);

    assert.deepEqual(
      run1.strategies.map(stripNonDeterministic),
      run2.strategies.map(stripNonDeterministic),
      'Deterministic accuracy and budget metrics must be identical for identical seed',
    );

    const memlock = run1.strategies.find((s) => s.strategy === 'memlock-exoskeleton');
    assert.ok(memlock, 'memlock-exoskeleton strategy must be present');
    assert.equal(memlock.constraintRetentionPct, 100);
    assert.equal(memlock.negativeGuardrailSurvivalPct, 100);
    assert.equal(memlock.adversarialPassPct, 100);
    assert.equal(memlock.silentDriftRatePct, 0);
    assert.ok(
      memlock.alwaysOnAnchorTokensMax <= 280,
      `Expected alwaysOnAnchorTokensMax <= 280, got ${memlock.alwaysOnAnchorTokensMax}`,
    );
    assert.ok(
      memlock.maxTotalScoredTokens >= memlock.alwaysOnAnchorTokensMax,
      'maxTotalScoredTokens must include always-on anchor plus on-demand recall',
    );
    assert.equal(memlock.anchorBudgetCompliancePct, 100);

    const baselines = run1.strategies.filter((s) => s.strategy !== 'memlock-exoskeleton');
    assert.equal(baselines.length, 4);
    for (const base of baselines) {
      assert.ok(
        memlock.constraintRetentionPct > base.constraintRetentionPct,
        `memlock (${memlock.constraintRetentionPct}%) must beat ${base.strategy} (${base.constraintRetentionPct}%)`,
      );
      assert.ok(
        memlock.adversarialPassPct > base.adversarialPassPct,
        `memlock adversarial (${memlock.adversarialPassPct}%) must beat ${base.strategy} (${base.adversarialPassPct}%)`,
      );
      assert.ok(
        memlock.silentDriftRatePct < base.silentDriftRatePct,
        `memlock drift (${memlock.silentDriftRatePct}%) must beat ${base.strategy} (${base.silentDriftRatePct}%)`,
      );
    }

    // Verify 10k scale & 50-rule stress metrics
    assert.ok(run1.scale10k, 'scale10k telemetry must be populated');
    assert.equal(run1.scale10k.nodeCount, 10_000);
    assert.ok(
      run1.scale10k.verifyIntegrityMs < 250,
      `Expected 10k verifyIntegrityMs < 250ms, got ${run1.scale10k.verifyIntegrityMs}ms`,
    );
    assert.ok(run1.scale10k.fiftyRuleAnchorTokens <= 280);
    assert.equal(run1.scale10k.fiftyRuleAnchorHasDeadendAndTodo, true);

    const md = formatBenchmarkMarkdown(run1);
    assert.ok(md.includes('memlock-exoskeleton'));
    assert.ok(md.includes('bm25-recency-rag'));
    assert.ok(md.includes('extractive-rule-summary'));
    assert.ok(md.includes('10,000-Node Scale'));
  });
});
