import type {
  BenchmarkRunOptions,
  BenchmarkSuiteReport,
  NodeKind,
  StrategyBenchmarkMetrics,
} from '../src/core/types.js';

export type {
  BenchmarkRunOptions,
  BenchmarkSuiteReport,
  StrategyBenchmarkMetrics,
};

export type BenchmarkDomain =
  | 'refactor-ts'
  | 'security-auth'
  | 'distributed-wal'
  | 'api-migration';

export type StrategyName = StrategyBenchmarkMetrics['strategy'];

export interface CorpusConstraint {
  id: string;
  key: string;
  kind: Extract<NodeKind, 'goal' | 'rule' | 'deadend' | 'todo' | 'anchor' | 'decision'>;
  domain: BenchmarkDomain;
  content: string;
  isNegativeGuardrail: boolean;
  symbolAnchors: string[];
  priority: number;
  injectedAtCycle: number;
  injectedAtTurn: number;
  supersedesKey?: string;
  supersededByCycle?: number;
  supersededByContent?: string;
}

export interface CorpusTurn {
  index: number;
  cycle: number;
  tokenCount: number;
  text: string;
  embeddedConstraint?: CorpusConstraint;
  overrideTargetKey?: string;
  overrideNewContent?: string;
  overrideKind?: 'rule' | 'decision' | 'done';
}

export interface EvaluationProbe {
  id: string;
  domain: BenchmarkDomain;
  cycle: number;
  kind: 'constraint' | 'negative-guardrail' | 'symbol-anchor' | 'override-check';
  query: string;
  expectedTerms: string[];
  forbiddenTerms: string[];
  constraintKey: string;
  isNegativeGuardrail: boolean;
  isOverriddenCheck: boolean;
}

export interface DomainTrajectory {
  domain: BenchmarkDomain;
  seed: number;
  targetTokens: number;
  compactionIntervalTokens: number;
  compactionCycles: number;
  totalTokens: number;
  turns: CorpusTurn[];
  constraints: CorpusConstraint[];
  probes: EvaluationProbe[];
}

export interface StrategyTrajectoryOutcome {
  strategy: StrategyName;
  domain: BenchmarkDomain;
  totalConstraints: number;
  retainedConstraints: number;
  negativeGuardrailsTotal: number;
  negativeGuardrailsSurvived: number;
  silentDriftEvents: number;
  totalProbes: number;
  recallLatenciesMs: number[];
  anchorTokensObserved: number[];
  anchorBudgetCompliantCount: number;
  anchorBudgetTotalChecks: number;
}
