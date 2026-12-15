export type NodeKind =
  | 'goal'
  | 'rule'
  | 'todo'
  | 'done'
  | 'deadend'
  | 'decision'
  | 'anchor'
  | 'checkpoint'
  | 'event';

export type SupportedTool =
  | 'claude-code'
  | 'codex-cli'
  | 'cursor'
  | 'opencode'
  | 'gemini-cli'
  | 'cli'
  | 'mcp';

export interface DagNodeInput {
  kind: NodeKind;
  content: string;
  branch?: string;
  tool?: SupportedTool;
  key?: string;
  parents?: string[];
  metadata?: Record<string, unknown>;
  hlcTs?: string;
  createdAtMs?: number;
  supersedes?: string;
}

export interface DagNode {
  seq: number;
  id: string; // 64-char lowercase hex SHA-256
  kind: NodeKind;
  branch: string;
  tool: SupportedTool;
  key: string | null;
  content: string;
  metadata: Record<string, unknown>;
  parents: string[];
  hlcTs: string;
  createdAtMs: number;
  supersededBy?: string | null;
}

export interface RecallOptions {
  query: string;
  limit?: number;
  branch?: string;
  kind?: NodeKind;
  includeArchived?: boolean;
  includeSuperseded?: boolean;
}

export type RecallMatchMode =
  | 'fts5-phrase'
  | 'fts5-tokens'
  | 'fts5-trigram'
  | 'fts5-cjk-bigram'
  | 'literal-symbol'
  | 'synonym-fallback';

export interface RecallMatch {
  id: string;
  seq: number;
  kind: NodeKind;
  branch: string;
  tool: SupportedTool;
  key: string | null;
  content: string;
  snippet: string;
  score: number;
  matchMode: RecallMatchMode;
  createdAtMs: number;
  hlcTs: string;
  superseded: boolean;
  supersededBy?: string;
}

export interface RecallResult {
  query: string;
  sanitizedFtsQuery: string;
  elapsedMs: number;
  totalHits: number;
  matches: RecallMatch[];
}

export interface AnchorBudgetConfig {
  maxTokens?: number; // clamped to <= 280; default 280
  branch?: string;
  includeChecksum?: boolean;
}

export interface AnchorSectionCounts {
  goals: number;
  rules: number;
  deadends: number;
  todos: number;
  anchors: number;
  truncatedItems: number;
  omittedItems: number;
}

export interface TailAnchorLedger {
  text: string;
  tokens: number;
  maxTokens: number; // <= 280
  bpeApproxTokens: number;
  conservativeTokens: number;
  branch: string;
  headId: string | null;
  checksum: string;
  counts: AnchorSectionCounts;
}

export interface DagDiff {
  fromBranchOrId: string;
  toBranchOrId: string;
  onlyInFrom: DagNode[];
  onlyInTo: DagNode[];
  commonAncestors: string[];
}

export interface SyncManifest {
  version: 1;
  exportedAtMs: number;
  sourceTool: SupportedTool;
  cursorSeq: number;
  truncated?: boolean;
  nodes: DagNode[];
  branchHeads: Record<string, string>;
  activeStates?: ActiveStateRecord[];
  branchSuperseded?: Array<{
    branch: string;
    nodeId: string;
    supersededBy: string;
  }>;
}

export interface SyncApplyResult {
  insertedNodes: number;
  skippedDuplicates: number;
  updatedBranches: number;
  updatedActiveStates: number;
  cursorSeq: number;
}

export interface ScrubFinding {
  rule: string;
  matchPreview: string;
  index: number;
}

export interface ScrubResult {
  clean: boolean;
  sanitized: string;
  findings: ScrubFinding[];
}

export interface ActiveStateRecord {
  stateKey: string;
  kind: NodeKind;
  content: string;
  priority: number;
  status: 'active' | 'done' | 'archived';
  nodeId: string;
  hlcTs: string;
  updatedAtMs: number;
  branch: string;
}

export interface ConflictWarning {
  existingNodeId: string;
  existingKey: string;
  existingContent: string;
  reason: 'opposite-polarity' | 'conflicting-threshold';
  overlapTerms: string[];
}

export interface IntegrityReport {
  ok: boolean;
  nodeCount: number;
  cycleDetected: boolean;
  missingEdges: number;
  brokenBranchHeads: number;
  ftsDriftCount: number;
}

export interface TokenCountBreakdown {
  tokens: number;
  bpeApprox: number;
  conservative: number;
}

export interface BenchmarkRunOptions {
  seed?: number;
  targetTokens?: number; // default 200_000
  compactionIntervalTokens?: number; // default 40_000
  domains?: Array<'refactor-ts' | 'security-auth' | 'distributed-wal' | 'api-migration'>;
  skipScaleCheck?: boolean;
}

export type BenchmarkStrategyId =
  | 'sliding-window'
  | 'rolling-summary'
  | 'extractive-rule-summary'
  | 'bm25-recency-rag'
  | 'memlock-exoskeleton';

export interface StrategyBenchmarkMetrics {
  strategy: BenchmarkStrategyId;
  totalConstraints: number;
  retainedConstraints: number;
  constraintRetentionPct: number;
  negativeGuardrailsTotal: number;
  negativeGuardrailsSurvived: number;
  negativeGuardrailSurvivalPct: number;
  adversarialTotal: number;
  adversarialPassed: number;
  adversarialPassPct: number;
  silentDriftEvents: number;
  silentDriftRatePct: number;
  recallLatencyP50Ms: number;
  recallLatencyP99Ms: number;
  alwaysOnAnchorTokensMax: number;
  maxTotalScoredTokens: number;
  anchorTokensMax: number;
  anchorBudgetCompliancePct: number;
}

export interface ScaleBenchmarkMetrics {
  nodeCount: number;
  verifyIntegrityMs: number;
  ftsRecallP50Ms: number;
  ftsRecallP99Ms: number;
  symbolRecallMs: number;
  cjkCompoundRecallMs: number;
  paraphraseRecallMs: number;
  fiftyRuleAnchorTokens: number;
  fiftyRuleAnchorHasDeadendAndTodo: boolean;
}

export interface BenchmarkSuiteReport {
  version: '2.0.0';
  seed: number;
  targetTokens: number;
  compactionIntervalTokens: number;
  compactionCyclesPerTrajectory: number;
  trajectories: number;
  generatedAtIso: string;
  strategies: StrategyBenchmarkMetrics[];
  scale10k?: ScaleBenchmarkMetrics;
}
