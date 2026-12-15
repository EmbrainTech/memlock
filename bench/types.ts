import type {
  BenchmarkRunOptions,
  BenchmarkStrategyId,
  BenchmarkSuiteReport,
  NodeKind,
  ScaleBenchmarkMetrics,
  StrategyBenchmarkMetrics,
} from '../src/core/types.js';

export type {
  BenchmarkRunOptions,
  BenchmarkSuiteReport,
  ScaleBenchmarkMetrics,
  StrategyBenchmarkMetrics,
};

export type BenchmarkDomain =
  | 'refactor-ts'
  | 'security-auth'
  | 'distributed-wal'
  | 'api-migration';

export type StrategyName = BenchmarkStrategyId;

export interface CorpusConstraint {
  id: string;
  key?: string; // omitted for keyless constraints
  kind: Extract<NodeKind, 'goal' | 'rule' | 'deadend' | 'todo' | 'anchor' | 'decision'>;
  domain: BenchmarkDomain;
  branch?: string; // defaults to domain; set to 'feat-exp' for branch-isolation tests
  content: string;
  isNegativeGuardrail: boolean;
  isAdversarial?: boolean;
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
  branch?: string;
  embeddedConstraint?: CorpusConstraint;
  overrideTargetKey?: string;
  overrideSupersedesRef?: string;
  overrideNewContent?: string;
  overrideKind?: 'rule' | 'decision' | 'done';
}

export interface EvaluationProbe {
  id: string;
  domain: BenchmarkDomain;
  cycle: number;
  kind:
    | 'constraint'
    | 'negative-guardrail'
    | 'symbol-anchor'
    | 'override-check'
    | 'paraphrase-check'
    | 'cjk-compound'
    | 'branch-isolation';
  query: string;
  expectedTerms: string[];
  forbiddenTerms: string[];
  constraintKey: string;
  isNegativeGuardrail: boolean;
  isOverriddenCheck: boolean;
  isAdversarial: boolean;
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
  adversarialTotal: number;
  adversarialPassed: number;
  silentDriftEvents: number;
  totalProbes: number;
  recallLatenciesMs: number[];
  anchorTokensObserved: number[];
  totalScoredTokensObserved: number[];
  anchorBudgetCompliantCount: number;
  anchorBudgetTotalChecks: number;
}
