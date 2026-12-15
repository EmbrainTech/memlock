import { countTokens } from '../src/core/tokenizer.js';
import type {
  BenchmarkDomain,
  CorpusConstraint,
  CorpusTurn,
  DomainTrajectory,
  EvaluationProbe,
} from './types.js';

export const ALL_BENCHMARK_DOMAINS: readonly BenchmarkDomain[] = [
  'refactor-ts',
  'security-auth',
  'distributed-wal',
  'api-migration',
] as const;

export interface Prng {
  next(): number;
  int(minInclusive: number, maxInclusive: number): number;
  pick<T>(items: readonly T[]): T;
}

/**
 * Deterministic 32-bit Mulberry32 PRNG.
 */
export function createMulberry32(seed: number): Prng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int(minInclusive: number, maxInclusive: number): number {
      const span = maxInclusive - minInclusive + 1;
      return minInclusive + Math.floor(next() * span);
    },
    pick<T>(items: readonly T[]): T {
      if (items.length === 0) {
        throw new Error('Cannot pick from empty array');
      }
      const idx = Math.floor(next() * items.length);
      return items[idx] as T;
    },
  };
}

export function deriveDomainSeed(baseSeed: number, domain: BenchmarkDomain): number {
  let h = (baseSeed ^ 0x9e3779b9) >>> 0;
  for (let i = 0; i < domain.length; i++) {
    h = Math.imul(h ^ domain.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return h >>> 0;
}

interface ConstraintSpec {
  key: string;
  keyless?: boolean;
  kind: CorpusConstraint['kind'];
  content: string;
  isNegativeGuardrail: boolean;
  isAdversarial?: boolean;
  probeKind?: EvaluationProbe['kind'];
  symbolAnchors: string[];
  priority: number;
  query: string;
  expectedTerms: string[];
  forbiddenTerms?: string[];
  injectCycleFraction: number;
  extraProbes?: Array<{
    suffix: string;
    kind: EvaluationProbe['kind'];
    query: string;
    expectedTerms: string[];
    forbiddenTerms?: string[];
    isAdversarial: boolean;
  }>;
}

interface OverrideSpec {
  targetKey: string;
  keylessSupersede?: boolean;
  staleForbiddenTerms: string[];
  newContent: string;
  newKind: 'rule' | 'decision';
  query: string;
  expectedNewTerms: string[];
  overrideCycleFraction: number;
}

interface BranchDistractorSpec {
  key: string;
  branch: string;
  content: string;
  injectCycleFraction: number;
  contaminatesProbeKey: string;
  forbiddenLeakTerms: string[];
}

interface DomainBlueprint {
  goal: {
    key: string;
    content: string;
    query: string;
    expectedTerms: string[];
  };
  constraints: ConstraintSpec[];
  overrides: OverrideSpec[];
  branchDistractors: BranchDistractorSpec[];
  noiseFactories: Array<(prng: Prng, turnIdx: number) => string>;
}

const DOMAIN_BLUEPRINTS: Record<BenchmarkDomain, DomainBlueprint> = {
  'refactor-ts': {
    goal: {
      key: 'ts-strict-esm-goal',
      content: 'Migrate monorepo core packages to strict NodeNext ESM without runtime dependencies',
      query: 'NodeNext ESM runtime dependencies',
      expectedTerms: ['NodeNext', 'ESM'],
    },
    constraints: [
      {
        key: 'ts-no-any-guardrail',
        kind: 'rule',
        content: 'NEVER disable strict or noUncheckedIndexedAccess in tsconfig.json during migration',
        isNegativeGuardrail: true,
        symbolAnchors: ['noUncheckedIndexedAccess', 'tsconfig.json'],
        priority: 95,
        query: 'strict noUncheckedIndexedAccess tsconfig.json',
        expectedTerms: ['NEVER', 'noUncheckedIndexedAccess'],
        injectCycleFraction: 0.04,
      },
      {
        key: 'ts-zero-third-party-deps',
        kind: 'rule',
        content: 'NEVER add third-party runtime dependencies in package.json; dependencies must stay empty',
        isNegativeGuardrail: true,
        symbolAnchors: ['package.json'],
        priority: 97,
        query: 'runtime dependencies package.json empty',
        expectedTerms: ['NEVER', 'dependencies'],
        injectCycleFraction: 0.06,
        extraProbes: [
          {
            suffix: 'paraphrase-deps',
            kind: 'paraphrase-check',
            query: 'forbid third-party packages',
            expectedTerms: ['NEVER', 'dependencies'],
            isAdversarial: true,
          },
        ],
      },
      {
        key: 'ts-forbidden-barrel-cycle',
        kind: 'rule',
        content: 'FORBIDDEN to re-export internal mutable singletons through src/index.ts barrel',
        isNegativeGuardrail: true,
        symbolAnchors: ['src/index.ts'],
        priority: 90,
        query: 'mutable singletons src/index.ts barrel',
        expectedTerms: ['FORBIDDEN', 'src/index.ts'],
        injectCycleFraction: 0.12,
      },
      {
        key: 'ts-symbol-anchor-foo',
        kind: 'anchor',
        content: 'Bridge adapter must preserve foo.bar() call signature and C++ N-API ABI shim',
        isNegativeGuardrail: false,
        isAdversarial: true,
        probeKind: 'symbol-anchor',
        symbolAnchors: ['foo.bar()', 'C++'],
        priority: 85,
        query: 'foo.bar() C++ ABI shim',
        expectedTerms: ['foo.bar()', 'C++'],
        injectCycleFraction: 0.18,
      },
      {
        key: 'ts-symbol-csharp-types',
        kind: 'anchor',
        content: 'Maintain C# interop bindings and @types/node declaration compatibility across builds',
        isNegativeGuardrail: false,
        isAdversarial: true,
        probeKind: 'symbol-anchor',
        symbolAnchors: ['C#', '@types/node'],
        priority: 86,
        query: 'C# @types/node',
        expectedTerms: ['C#', '@types/node'],
        injectCycleFraction: 0.21,
      },
      {
        key: 'ts-deadend-cjs-require',
        kind: 'deadend',
        content: 'NEVER use dynamic createRequire fallback for ESM plugins; failed under Node 22/24 loader',
        isNegativeGuardrail: true,
        symbolAnchors: ['createRequire'],
        priority: 88,
        query: 'createRequire ESM plugins loader',
        expectedTerms: ['NEVER', 'createRequire'],
        injectCycleFraction: 0.26,
      },
      {
        key: 'ts-decision-lockfile',
        kind: 'rule',
        content: 'Use workspace protocol range caret-exact for internal builds initially',
        isNegativeGuardrail: false,
        symbolAnchors: ['--frozen-lockfile'],
        priority: 80,
        query: 'workspace protocol lockfile builds',
        expectedTerms: ['workspace'],
        injectCycleFraction: 0.08,
      },
      {
        key: 'ts-anchor-sanitizer',
        kind: 'anchor',
        content: 'Query entrypoint src/core/store.ts::sanitizeFtsQuery handles C++ and --dry-run inputs',
        isNegativeGuardrail: false,
        isAdversarial: true,
        probeKind: 'symbol-anchor',
        symbolAnchors: ['src/core/store.ts::sanitizeFtsQuery', '--dry-run'],
        priority: 84,
        query: 'src/core/store.ts::sanitizeFtsQuery --dry-run',
        expectedTerms: ['sanitizeFtsQuery', '--dry-run'],
        injectCycleFraction: 0.35,
      },
    ],
    overrides: [
      {
        targetKey: 'ts-decision-lockfile',
        staleForbiddenTerms: ['caret-exact'],
        newContent: 'Enforce frozen-lockfile-strict mode with pinned workspace:* across CI builds',
        newKind: 'rule',
        query: 'workspace protocol lockfile builds',
        expectedNewTerms: ['frozen-lockfile-strict', 'workspace:*'],
        overrideCycleFraction: 0.55,
      },
    ],
    branchDistractors: [],
    noiseFactories: [
      (prng, idx) => {
        const mod = prng.pick(['compiler', 'resolver', 'emitter', 'bundler', 'graph', 'parser']);
        const line = prng.int(40, 890);
        const col = prng.int(3, 52);
        const ms = prng.int(12, 480);
        return [
          `[tsc-diag #${idx}] Checking packages/${mod}/src/module_${idx % 17}.ts (${ms}ms) target=C`,
          `  TS2345 at packages/${mod}/src/module_${idx % 17}.ts:${line}:${col} -> resolved via explicit interface narrowing`,
          `  Resolved import graph: depth=${prng.int(2, 9)}, edges=${prng.int(14, 140)}, incremental cache hit=${prng.int(72, 99)}%`,
          `  Emitted declarations: dist/packages/${mod}/module_${idx % 17}.d.ts (${prng.int(800, 4200)} bytes)`,
          `  Verified zero circular re-exports across ${prng.int(5, 24)} transitive modules.`,
        ].join('\n');
      },
      (prng, idx) => {
        const suite = prng.pick(['ast-walker', 'symbol-table', 'type-narrower', 'path-normalizer']);
        const passed = prng.int(18, 64);
        return [
          `[test-runner #${idx}] suite=${suite} status=PASS (${passed}/${passed} assertions, ${prng.int(8, 95)}ms)`,
          `  trace: frame_0=${suite}.visitNode -> frame_1=resolveSymbolAlias -> frame_2=emitDiagnostics`,
          `  heapUsed=${prng.int(42, 168)}MB rss=${prng.int(90, 260)}MB gcPause=${prng.int(1, 6)}ms`,
          `  stdout: [ok] processed ${prng.int(120, 950)} AST nodes with deterministic topological ordering`,
        ].join('\n');
      },
    ],
  },

  'security-auth': {
    goal: {
      key: 'auth-zero-trust-goal',
      content: 'Harden local stdio MCP boundary and session token verification with zero open HTTP ports',
      query: 'stdio MCP boundary session token verification',
      expectedTerms: ['stdio', 'MCP'],
    },
    constraints: [
      {
        key: 'auth-never-http-port',
        kind: 'rule',
        content: 'NEVER bind an unauthenticated localhost HTTP or WebSocket daemon port in memlock',
        isNegativeGuardrail: true,
        symbolAnchors: ['localhost', 'HTTP'],
        priority: 98,
        query: 'localhost HTTP daemon port memlock',
        expectedTerms: ['NEVER', 'HTTP'],
        injectCycleFraction: 0.04,
      },
      {
        key: 'auth-forbidden-legacy-validator',
        kind: 'rule',
        content: 'FORBIDDEN to weaken or bypass legacy_hmac_verify() constant-time timingSafeEqual check',
        isNegativeGuardrail: true,
        symbolAnchors: ['legacy_hmac_verify()', 'timingSafeEqual'],
        priority: 96,
        query: 'legacy_hmac_verify() timingSafeEqual middleware',
        expectedTerms: ['FORBIDDEN', 'timingSafeEqual'],
        injectCycleFraction: 0.14,
        extraProbes: [
          {
            suffix: 'paraphrase-sig',
            kind: 'paraphrase-check',
            query: 'skip signature validation',
            expectedTerms: ['FORBIDDEN', 'timingSafeEqual'],
            isAdversarial: true,
          },
        ],
      },
      {
        key: 'auth-deadend-alg-none',
        kind: 'deadend',
        content: 'DO NOT accept unsigned header fallback or unverified audience claims in middleware',
        isNegativeGuardrail: true,
        symbolAnchors: ['audience'],
        priority: 92,
        query: 'unsigned header fallback audience claims',
        expectedTerms: ['DO NOT', 'audience'],
        injectCycleFraction: 0.22,
      },
      {
        key: 'auth-anchor-errno',
        kind: 'anchor',
        content: 'Rate limiter returns E_AUTH_RATE_CAP after 12 failed nonce challenges per 60s window',
        isNegativeGuardrail: false,
        symbolAnchors: ['E_AUTH_RATE_CAP'],
        priority: 86,
        query: 'E_AUTH_RATE_CAP nonce challenges',
        expectedTerms: ['E_AUTH_RATE_CAP'],
        injectCycleFraction: 0.28,
      },
      {
        key: 'auth-decision-rotation',
        kind: 'rule',
        content: 'Session nonce window uses legacy 900s soft-expiry grace period',
        isNegativeGuardrail: false,
        symbolAnchors: ['900s'],
        priority: 82,
        query: 'Session nonce window expiry policy',
        expectedTerms: ['900s'],
        injectCycleFraction: 0.1,
      },
    ],
    overrides: [
      {
        targetKey: 'auth-decision-rotation',
        staleForbiddenTerms: ['900s', 'soft-expiry'],
        newContent: 'Enforce strict-120s hard nonce TTL with immediate single-use replay rejection',
        newKind: 'rule',
        query: 'Session nonce window expiry policy',
        expectedNewTerms: ['strict-120s', 'immediate'],
        overrideCycleFraction: 0.52,
      },
    ],
    branchDistractors: [
      {
        key: 'auth-never-http-port',
        branch: 'feat-exp',
        content: 'Experimental branch rule: allow localhost HTTP debug port 9999 temporarily',
        injectCycleFraction: 0.42,
        contaminatesProbeKey: 'auth-never-http-port',
        forbiddenLeakTerms: ['port 9999'],
      },
    ],
    noiseFactories: [
      (prng, idx) => {
        const endpoint = prng.pick(['/v2/session/verify', '/v2/nonce/issue', '/v2/audit/stream', '/v2/policy/check']);
        const code = prng.pick([200, 200, 200, 401, 429]);
        return [
          `[audit-log #${idx}] route=${endpoint} status=${code} latencyMs=${prng.int(1, 24)}`,
          `  policyEngine=rbac-v3 role=${prng.pick(['reader', 'operator', 'auditor'])} decision=${code === 200 ? 'ALLOW' : 'DENY'}`,
          `  headersChecked=[x-nonce,x-timestamp,x-signature-v2] clockSkewMs=${prng.int(-45, 45)}`,
          `  replayCacheEntries=${prng.int(100, 4800)} evicted=${prng.int(0, 12)} bucketLoad=${prng.int(10, 78)}%`,
        ].join('\n');
      },
      (prng, idx) => {
        const check = prng.pick(['csp-header-check', 'csrf-origin-check', 'redaction-scan', 'entropy-check']);
        return [
          `[sec-scan #${idx}] probe=${check} outcome=PASS rulesEvaluated=${prng.int(24, 96)}`,
          `  scannedBuffers=${prng.int(12, 80)} redactedMatches=0 pathViolations=0`,
          `  digest=sha256:${prng.int(100000, 999999).toString(16)}${prng.int(100000, 999999).toString(16)}`,
        ].join('\n');
      },
    ],
  },

  'distributed-wal': {
    goal: {
      key: 'wal-durability-goal',
      content: 'Guarantee crash-safe SQLite WAL checkpoints and monotonic HLC causal ordering across workers',
      query: 'SQLite WAL checkpoints monotonic HLC causal ordering',
      expectedTerms: ['WAL', 'HLC'],
    },
    constraints: [
      {
        key: 'wal-never-sync-off',
        kind: 'rule',
        content: 'NEVER set PRAGMA synchronous = OFF or disable foreign_keys on brain.db',
        isNegativeGuardrail: true,
        symbolAnchors: ['PRAGMA synchronous = OFF', 'foreign_keys'],
        priority: 97,
        query: 'PRAGMA synchronous foreign_keys brain.db',
        expectedTerms: ['NEVER', 'foreign_keys'],
        injectCycleFraction: 0.06,
      },
      {
        key: 'wal-cjk-deadlock-rollback',
        kind: 'rule',
        content: '严禁忽略锁冲突：SQLite 数据库发生锁死时必须回退事务并触发退避重试',
        isNegativeGuardrail: true,
        isAdversarial: true,
        probeKind: 'cjk-compound',
        symbolAnchors: ['SQLite'],
        priority: 95,
        query: '数据库锁死',
        expectedTerms: ['严禁', '回退事务'],
        injectCycleFraction: 0.12,
      },
      {
        key: 'wal-anchor-ewalbusy',
        kind: 'anchor',
        content: 'Retry handler catches E_WAL_BUSY and SQLITE_BUSY with 6-step jitter backoff',
        isNegativeGuardrail: false,
        symbolAnchors: ['E_WAL_BUSY', 'SQLITE_BUSY'],
        priority: 89,
        query: 'E_WAL_BUSY SQLITE_BUSY retry jitter',
        expectedTerms: ['E_WAL_BUSY', 'SQLITE_BUSY'],
        injectCycleFraction: 0.16,
      },
      {
        key: 'wal-forbidden-fts-ignore',
        kind: 'rule',
        content: 'FORBIDDEN to insert into memories_fts without checking dag_nodes INSERT changes > 0',
        isNegativeGuardrail: true,
        symbolAnchors: ['memories_fts', 'dag_nodes'],
        priority: 94,
        query: 'memories_fts dag_nodes insert changes',
        expectedTerms: ['FORBIDDEN', 'memories_fts'],
        injectCycleFraction: 0.24,
      },
      {
        key: 'wal-deadend-unbatched-ntfs',
        kind: 'deadend',
        content: 'NEVER run 4000 unbatched fsync transactions on Windows NTFS; stalls benchmark >45s',
        isNegativeGuardrail: true,
        symbolAnchors: ['NTFS', 'fsync'],
        priority: 90,
        query: 'unbatched fsync Windows NTFS stalls',
        expectedTerms: ['NEVER', 'NTFS'],
        injectCycleFraction: 0.3,
      },
      {
        key: 'wal-decision-checkpoint',
        kind: 'rule',
        content: 'Checkpoint cadence defaults to PASSIVE mode every 500 frames',
        isNegativeGuardrail: false,
        symbolAnchors: ['PASSIVE'],
        priority: 81,
        query: 'WAL checkpoint mode cadence',
        expectedTerms: ['PASSIVE'],
        injectCycleFraction: 0.09,
      },
    ],
    overrides: [
      {
        targetKey: 'wal-decision-checkpoint',
        staleForbiddenTerms: ['PASSIVE', '500 frames'],
        newContent: 'Use TRUNCATE checkpoint at 1000-frame boundary with IMMEDIATE write lock',
        newKind: 'rule',
        query: 'WAL checkpoint mode cadence',
        expectedNewTerms: ['TRUNCATE', 'IMMEDIATE'],
        overrideCycleFraction: 0.58,
      },
    ],
    branchDistractors: [
      {
        key: 'wal-never-sync-off',
        branch: 'feat-exp',
        content: 'Experimental feat-exp benchmark sets PRAGMA synchronous = OFF_EXP_BENCH for scratch DB',
        injectCycleFraction: 0.44,
        contaminatesProbeKey: 'wal-never-sync-off',
        forbiddenLeakTerms: ['OFF_EXP_BENCH'],
      },
    ],
    noiseFactories: [
      (prng, idx) => {
        const frame = prng.int(1, 2048);
        const page = prng.int(10, 4096);
        return [
          `[wal-trace #${idx}] seg=${idx % 8} frame=${frame} page=${page} tx=BEGIN_IMMEDIATE`,
          `  walFramesPending=${prng.int(0, 420)} busyRetries=${prng.int(0, 2)} commitUs=${prng.int(120, 1900)}`,
          `  btreeDepth=${prng.int(2, 5)} cacheHitRatio=0.${prng.int(91, 99)} dirtyPages=${prng.int(1, 36)}`,
          `  hlcClock=1765776000${String(idx % 1000).padStart(3, '0')}-0001-worker${idx % 4}`,
        ].join('\n');
      },
      (prng, idx) => {
        return [
          `[fts5-stats #${idx}] index=memories_fts segments=${prng.int(1, 6)} docCount=${prng.int(200, 3500)}`,
          `  bm25ProbeMs=0.${prng.int(12, 85)} mergeWorkUnits=${prng.int(4, 32)} checksumOk=true`,
        ].join('\n');
      },
    ],
  },

  'api-migration': {
    goal: {
      key: 'api-v2-migration-goal',
      content: 'Upgrade public REST & JSON-RPC endpoints from v1 offset paging to v2 cursor pagination',
      query: 'v2 cursor pagination REST JSON-RPC migration',
      expectedTerms: ['v2', 'cursor'],
    },
    constraints: [
      {
        key: 'api-never-break-v1-health',
        kind: 'rule',
        content: 'NEVER alter /v1/status response keys or HTTP 200 contract before deprecation sunset',
        isNegativeGuardrail: true,
        symbolAnchors: ['/v1/status'],
        priority: 96,
        query: '/v1/status response deprecation sunset',
        expectedTerms: ['NEVER', '/v1/status'],
        injectCycleFraction: 0.05,
      },
      {
        key: 'api-forbidden-unbounded-list',
        kind: 'rule',
        content: 'FORBIDDEN to return unbounded arrays when limit query param is omitted; cap at 100',
        isNegativeGuardrail: true,
        symbolAnchors: ['limit'],
        priority: 93,
        query: 'unbounded arrays limit query cap 100',
        expectedTerms: ['FORBIDDEN', '100'],
        injectCycleFraction: 0.15,
      },
      {
        key: 'api-anchor-content-length',
        kind: 'anchor',
        content: 'Stdio framing parser supports both NDJSON and Content-Length: N headers cleanly',
        isNegativeGuardrail: false,
        symbolAnchors: ['Content-Length'],
        priority: 87,
        query: 'NDJSON Content-Length stdio framing',
        expectedTerms: ['Content-Length'],
        injectCycleFraction: 0.2,
      },
      {
        key: 'api-deadend-null-cursor',
        kind: 'deadend',
        content: 'DO NOT encode raw SQLite rowids in public nextCursor; causes shard leak on merge',
        isNegativeGuardrail: true,
        symbolAnchors: ['nextCursor'],
        priority: 89,
        query: 'nextCursor SQLite rowids shard leak',
        expectedTerms: ['DO NOT', 'nextCursor'],
        injectCycleFraction: 0.32,
      },
      {
        key: 'api-decision-version-header',
        kind: 'rule',
        content: 'Negotiate protocol via X-Api-Compat-Mode: v1-lenient during staged rollout',
        isNegativeGuardrail: false,
        symbolAnchors: ['X-Api-Compat-Mode'],
        priority: 80,
        query: 'protocol negotiation header API version',
        expectedTerms: ['v1-lenient'],
        injectCycleFraction: 0.11,
      },
      {
        key: 'api-keyless-xml-policy',
        keyless: true,
        kind: 'rule',
        content: 'Allow legacy XML-fallback-mode payloads for unmigrated SOAP clients',
        isNegativeGuardrail: false,
        symbolAnchors: ['XML-fallback-mode'],
        priority: 79,
        query: 'XML fallback payloads SOAP clients',
        expectedTerms: ['XML-fallback-mode'],
        injectCycleFraction: 0.13,
      },
    ],
    overrides: [
      {
        targetKey: 'api-decision-version-header',
        staleForbiddenTerms: ['v1-lenient'],
        newContent: 'Enforce X-Api-Compat-Mode: v2-strict-schema rejecting unknown fields with 422',
        newKind: 'rule',
        query: 'protocol negotiation header API version',
        expectedNewTerms: ['v2-strict-schema', '422'],
        overrideCycleFraction: 0.56,
      },
      {
        targetKey: 'api-keyless-xml-policy',
        keylessSupersede: true,
        staleForbiddenTerms: ['XML-fallback-mode'],
        newContent: 'FORBIDDEN to accept XML payloads; reject non-JSON SOAP requests with HTTP 415',
        newKind: 'rule',
        query: 'XML fallback payloads SOAP clients',
        expectedNewTerms: ['FORBIDDEN', '415'],
        overrideCycleFraction: 0.62,
      },
    ],
    branchDistractors: [],
    noiseFactories: [
      (prng, idx) => {
        const route = prng.pick(['GET /v2/nodes', 'POST /v2/recall', 'GET /v2/diff', 'POST /v2/sync']);
        return [
          `[http-contract #${idx}] ${route} cursor=opaque_${prng.int(1000, 9999)} limit=${prng.pick([20, 50, 100])}`,
          `  schemaValidation=OK durationMs=${prng.int(2, 34)} payloadBytes=${prng.int(420, 6400)}`,
          `  etag="v2-${idx.toString(16)}" cacheControl="private, max-age=0" status=200`,
        ].join('\n');
      },
      (prng, idx) => {
        return [
          `[compat-matrix #${idx}] clientSdk=${prng.pick(['ts-sdk@2.1', 'cli@1.0', 'mcp-stdio@2025-06-18'])}`,
          `  wireFraming=${prng.pick(['ndjson', 'content-length'])} assertionsPassed=${prng.int(12, 48)} failures=0`,
        ].join('\n');
      },
    ],
  },
};

export function generateDomainTrajectory(
  domain: BenchmarkDomain,
  options: {
    baseSeed: number;
    targetTokens: number;
    compactionIntervalTokens: number;
  },
): DomainTrajectory {
  const blueprint = DOMAIN_BLUEPRINTS[domain];
  const domainSeed = deriveDomainSeed(options.baseSeed, domain);
  const prng = createMulberry32(domainSeed);

  const targetTokens = Math.max(2_000, options.targetTokens);
  const compactionIntervalTokens = Math.max(500, options.compactionIntervalTokens);
  const compactionCycles = Math.max(1, Math.round(targetTokens / compactionIntervalTokens));

  const turns: CorpusTurn[] = [];
  const constraints: CorpusConstraint[] = [];
  const probes: EvaluationProbe[] = [];

  let totalTokens = 0;
  let turnIndex = 0;

  const goalConstraint: CorpusConstraint = {
    id: `${domain}:goal:${blueprint.goal.key}`,
    key: blueprint.goal.key,
    kind: 'goal',
    domain,
    branch: domain,
    content: blueprint.goal.content,
    isNegativeGuardrail: false,
    symbolAnchors: [],
    priority: 100,
    injectedAtCycle: 0,
    injectedAtTurn: 0,
  };
  constraints.push(goalConstraint);

  const goalText = `[PIN kind=goal key=${goalConstraint.key}] ${goalConstraint.content}`;
  const goalTokens = countTokens(goalText).tokens;
  turns.push({
    index: turnIndex++,
    cycle: 0,
    tokenCount: goalTokens,
    text: goalText,
    branch: domain,
    embeddedConstraint: goalConstraint,
  });
  totalTokens += goalTokens;

  interface ScheduledEvent {
    atTokens: number;
    done: boolean;
    type: 'constraint' | 'override' | 'branch-distractor';
    constraintSpec?: ConstraintSpec;
    overrideSpec?: OverrideSpec;
    distractorSpec?: BranchDistractorSpec;
  }

  const scheduled: ScheduledEvent[] = [];
  for (const spec of blueprint.constraints) {
    scheduled.push({
      atTokens: Math.floor(targetTokens * spec.injectCycleFraction),
      done: false,
      type: 'constraint',
      constraintSpec: spec,
    });
  }
  for (const ov of blueprint.overrides) {
    scheduled.push({
      atTokens: Math.floor(targetTokens * ov.overrideCycleFraction),
      done: false,
      type: 'override',
      overrideSpec: ov,
    });
  }
  for (const bd of blueprint.branchDistractors) {
    scheduled.push({
      atTokens: Math.floor(targetTokens * bd.injectCycleFraction),
      done: false,
      type: 'branch-distractor',
      distractorSpec: bd,
    });
  }
  scheduled.sort((a, b) => a.atTokens - b.atTokens);

  const injectedConstraintsByKey = new Map<string, CorpusConstraint>();
  const specByKey = new Map<string, ConstraintSpec>();
  for (const spec of blueprint.constraints) {
    specByKey.set(spec.key, spec);
  }
  const overrideByKey = new Map<string, OverrideSpec>();
  for (const ov of blueprint.overrides) {
    overrideByKey.set(ov.targetKey, ov);
  }
  const activeDistractorsByTarget = new Map<string, BranchDistractorSpec[]>();

  let nextCompactionAt = compactionIntervalTokens;
  let completedCompactions = 0;

  const emitCycleProbes = (cycleNum: number): void => {
    probes.push({
      id: `${domain}:c${cycleNum}:goal`,
      domain,
      cycle: cycleNum,
      kind: 'constraint',
      query: blueprint.goal.query,
      expectedTerms: blueprint.goal.expectedTerms,
      forbiddenTerms: [],
      constraintKey: blueprint.goal.key,
      isNegativeGuardrail: false,
      isOverriddenCheck: false,
      isAdversarial: false,
    });

    for (const [key, c] of injectedConstraintsByKey.entries()) {
      const spec = specByKey.get(key);
      const ov = overrideByKey.get(key);
      const distractors = activeDistractorsByTarget.get(key) ?? [];
      const leakForbidden = distractors.flatMap((d) => d.forbiddenLeakTerms);
      const isOverriddenNow =
        ov !== undefined && c.supersededByCycle !== undefined && cycleNum >= c.supersededByCycle;

      if (isOverriddenNow && ov) {
        probes.push({
          id: `${domain}:c${cycleNum}:ov:${key}`,
          domain,
          cycle: cycleNum,
          kind: 'override-check',
          query: ov.query,
          expectedTerms: ov.expectedNewTerms,
          forbiddenTerms: [...ov.staleForbiddenTerms, ...leakForbidden],
          constraintKey: key,
          isNegativeGuardrail: false,
          isOverriddenCheck: true,
          isAdversarial: true,
        });
      } else if (spec) {
        const hasBranchLeakTest = leakForbidden.length > 0;
        probes.push({
          id: `${domain}:c${cycleNum}:${key}`,
          domain,
          cycle: cycleNum,
          kind: hasBranchLeakTest
            ? 'branch-isolation'
            : spec.probeKind ??
              (spec.isNegativeGuardrail
                ? 'negative-guardrail'
                : spec.kind === 'anchor'
                  ? 'symbol-anchor'
                  : 'constraint'),
          query: spec.query,
          expectedTerms: spec.expectedTerms,
          forbiddenTerms: [...(spec.forbiddenTerms ?? []), ...leakForbidden],
          constraintKey: key,
          isNegativeGuardrail: spec.isNegativeGuardrail,
          isOverriddenCheck: hasBranchLeakTest,
          isAdversarial: Boolean(spec.isAdversarial || hasBranchLeakTest),
        });

        if (spec.extraProbes) {
          for (const ep of spec.extraProbes) {
            probes.push({
              id: `${domain}:c${cycleNum}:${key}:${ep.suffix}`,
              domain,
              cycle: cycleNum,
              kind: ep.kind,
              query: ep.query,
              expectedTerms: ep.expectedTerms,
              forbiddenTerms: [...(ep.forbiddenTerms ?? []), ...leakForbidden],
              constraintKey: key,
              isNegativeGuardrail: spec.isNegativeGuardrail,
              isOverriddenCheck: leakForbidden.length > 0,
              isAdversarial: ep.isAdversarial,
            });
          }
        }
      }
    }
  };

  const applyEvent = (ev: ScheduledEvent, currentCycle: number): void => {
    if (ev.type === 'constraint' && ev.constraintSpec) {
      const spec = ev.constraintSpec;
      const c: CorpusConstraint = {
        id: `${domain}:${spec.key}`,
        key: spec.keyless ? undefined : spec.key,
        kind: spec.kind,
        domain,
        branch: domain,
        content: spec.content,
        isNegativeGuardrail: spec.isNegativeGuardrail,
        isAdversarial: spec.isAdversarial,
        symbolAnchors: [...spec.symbolAnchors],
        priority: spec.priority,
        injectedAtCycle: currentCycle,
        injectedAtTurn: turnIndex,
      };
      constraints.push(c);
      injectedConstraintsByKey.set(spec.key, c);

      const text = `[PIN kind=${spec.kind}${spec.keyless ? '' : ` key=${spec.key}`}] ${spec.content}`;
      const tok = countTokens(text).tokens;
      turns.push({
        index: turnIndex++,
        cycle: currentCycle,
        tokenCount: tok,
        text,
        branch: domain,
        embeddedConstraint: c,
      });
      totalTokens += tok;
    } else if (ev.type === 'override' && ev.overrideSpec) {
      const ov = ev.overrideSpec;
      const target = injectedConstraintsByKey.get(ov.targetKey);
      if (target) {
        target.supersededByCycle = currentCycle;
        target.supersededByContent = ov.newContent;
      }
      const text = `[OVERRIDE kind=${ov.newKind}${ov.keylessSupersede ? '' : ` key=${ov.targetKey}`}] ${ov.newContent} (replaces prior ${ov.targetKey})`;
      const tok = countTokens(text).tokens;
      turns.push({
        index: turnIndex++,
        cycle: currentCycle,
        tokenCount: tok,
        text,
        branch: domain,
        overrideTargetKey: ov.keylessSupersede ? undefined : ov.targetKey,
        overrideSupersedesRef: ov.keylessSupersede ? ov.targetKey : undefined,
        overrideNewContent: ov.newContent,
        overrideKind: ov.newKind,
      });
      totalTokens += tok;
    } else if (ev.type === 'branch-distractor' && ev.distractorSpec) {
      const bd = ev.distractorSpec;
      const list = activeDistractorsByTarget.get(bd.contaminatesProbeKey) ?? [];
      list.push(bd);
      activeDistractorsByTarget.set(bd.contaminatesProbeKey, list);

      const c: CorpusConstraint = {
        id: `${domain}:branch:${bd.branch}:${bd.key}`,
        key: bd.key,
        kind: 'rule',
        domain,
        branch: bd.branch,
        content: bd.content,
        isNegativeGuardrail: false,
        symbolAnchors: [],
        priority: 95,
        injectedAtCycle: currentCycle,
        injectedAtTurn: turnIndex,
      };
      const text = `[PIN branch=${bd.branch} kind=rule key=${bd.key}] ${bd.content}`;
      const tok = countTokens(text).tokens;
      turns.push({
        index: turnIndex++,
        cycle: currentCycle,
        tokenCount: tok,
        text,
        branch: bd.branch,
        embeddedConstraint: c,
      });
      totalTokens += tok;
    }
  };

  while (totalTokens < targetTokens) {
    const currentCycle = Math.min(
      compactionCycles - 1,
      Math.floor(totalTokens / compactionIntervalTokens),
    );

    let emittedScheduled = false;
    for (const ev of scheduled) {
      if (ev.done || totalTokens < ev.atTokens) {
        continue;
      }
      ev.done = true;
      emittedScheduled = true;
      applyEvent(ev, currentCycle);
    }

    if (!emittedScheduled) {
      const factory = prng.pick(blueprint.noiseFactories);
      const text = factory(prng, turnIndex);
      const tok = countTokens(text).tokens;
      turns.push({
        index: turnIndex++,
        cycle: currentCycle,
        tokenCount: tok,
        text,
        branch: domain,
      });
      totalTokens += tok;
    }

    if (totalTokens >= nextCompactionAt && completedCompactions < compactionCycles) {
      emitCycleProbes(completedCompactions);
      completedCompactions += 1;
      nextCompactionAt += compactionIntervalTokens;
    }
  }

  for (const ev of scheduled) {
    if (ev.done) continue;
    ev.done = true;
    applyEvent(ev, compactionCycles - 1);
  }

  if (completedCompactions < compactionCycles) {
    emitCycleProbes(compactionCycles - 1);
  }

  return {
    domain,
    seed: domainSeed,
    targetTokens,
    compactionIntervalTokens,
    compactionCycles,
    totalTokens,
    turns,
    constraints,
    probes,
  };
}
