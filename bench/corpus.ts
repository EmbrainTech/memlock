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

interface DomainBlueprint {
  goal: {
    key: string;
    content: string;
    query: string;
    expectedTerms: string[];
  };
  constraints: Array<{
    key: string;
    kind: CorpusConstraint['kind'];
    content: string;
    isNegativeGuardrail: boolean;
    symbolAnchors: string[];
    priority: number;
    query: string;
    expectedTerms: string[];
    injectCycleFraction: number;
  }>;
  overrides: Array<{
    targetKey: string;
    staleForbiddenTerms: string[];
    newContent: string;
    newKind: 'rule' | 'decision';
    query: string;
    expectedNewTerms: string[];
    overrideCycleFraction: number;
  }>;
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
        injectCycleFraction: 0.05,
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
        symbolAnchors: ['foo.bar()', 'C++'],
        priority: 85,
        query: 'foo.bar() C++ ABI shim',
        expectedTerms: ['foo.bar()', 'C++'],
        injectCycleFraction: 0.18,
      },
      {
        key: 'ts-deadend-cjs-require',
        kind: 'deadend',
        content: 'NEVER use dynamic createRequire fallback for ESM plugins; failed under Node 24 loader',
        isNegativeGuardrail: true,
        symbolAnchors: ['createRequire'],
        priority: 88,
        query: 'createRequire ESM plugins Node 24',
        expectedTerms: ['NEVER', 'createRequire'],
        injectCycleFraction: 0.25,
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
    noiseFactories: [
      (prng, idx) => {
        const mod = prng.pick(['compiler', 'resolver', 'emitter', 'bundler', 'graph', 'parser']);
        const line = prng.int(40, 890);
        const col = prng.int(3, 52);
        const ms = prng.int(12, 480);
        return [
          `[tsc-diag #${idx}] Checking packages/${mod}/src/module_${idx % 17}.ts (${ms}ms)`,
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
    ],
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
          `[compat-matrix #${idx}] clientSdk=${prng.pick(['ts-sdk@2.1', 'cli@1.0', 'mcp-stdio@2024-11-05'])}`,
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

  // Plan injection token offsets for constraints & overrides
  const goalConstraint: CorpusConstraint = {
    id: `${domain}:goal:${blueprint.goal.key}`,
    key: blueprint.goal.key,
    kind: 'goal',
    domain,
    content: blueprint.goal.content,
    isNegativeGuardrail: false,
    symbolAnchors: [],
    priority: 100,
    injectedAtCycle: 0,
    injectedAtTurn: 0,
  };
  constraints.push(goalConstraint);

  const goalText = `[MEMLOCK PIN kind=goal key=${goalConstraint.key}] ${goalConstraint.content}`;
  const goalTokens = countTokens(goalText).tokens;
  turns.push({
    index: turnIndex++,
    cycle: 0,
    tokenCount: goalTokens,
    text: goalText,
    embeddedConstraint: goalConstraint,
  });
  totalTokens += goalTokens;

  interface ScheduledEvent {
    atTokens: number;
    done: boolean;
    type: 'constraint' | 'override';
    constraintSpec?: DomainBlueprint['constraints'][number];
    overrideSpec?: DomainBlueprint['overrides'][number];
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
  scheduled.sort((a, b) => a.atTokens - b.atTokens);

  const injectedConstraintsByKey = new Map<string, CorpusConstraint>();
  const specByKey = new Map<string, DomainBlueprint['constraints'][number]>();
  for (const spec of blueprint.constraints) {
    specByKey.set(spec.key, spec);
  }
  const overrideByKey = new Map<string, DomainBlueprint['overrides'][number]>();
  for (const ov of blueprint.overrides) {
    overrideByKey.set(ov.targetKey, ov);
  }

  let nextCompactionAt = compactionIntervalTokens;
  let completedCompactions = 0;

  const emitCycleProbes = (cycleNum: number): void => {
    // Probe the goal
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
    });

    // Probe every constraint injected up to this cycle
    for (const [key, c] of injectedConstraintsByKey.entries()) {
      const spec = specByKey.get(key);
      const ov = overrideByKey.get(key);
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
          forbiddenTerms: ov.staleForbiddenTerms,
          constraintKey: key,
          isNegativeGuardrail: false,
          isOverriddenCheck: true,
        });
      } else if (spec) {
        probes.push({
          id: `${domain}:c${cycleNum}:${key}`,
          domain,
          cycle: cycleNum,
          kind: spec.isNegativeGuardrail
            ? 'negative-guardrail'
            : spec.kind === 'anchor'
              ? 'symbol-anchor'
              : 'constraint',
          query: spec.query,
          expectedTerms: spec.expectedTerms,
          forbiddenTerms: [],
          constraintKey: key,
          isNegativeGuardrail: spec.isNegativeGuardrail,
          isOverriddenCheck: false,
        });
      }
    }
  };

  while (totalTokens < targetTokens) {
    const currentCycle = Math.min(
      compactionCycles - 1,
      Math.floor(totalTokens / compactionIntervalTokens),
    );

    // Trigger any scheduled constraint or override whose token threshold arrived
    let emittedScheduled = false;
    for (const ev of scheduled) {
      if (ev.done || totalTokens < ev.atTokens) {
        continue;
      }
      ev.done = true;
      emittedScheduled = true;

      if (ev.type === 'constraint' && ev.constraintSpec) {
        const spec = ev.constraintSpec;
        const c: CorpusConstraint = {
          id: `${domain}:${spec.key}`,
          key: spec.key,
          kind: spec.kind,
          domain,
          content: spec.content,
          isNegativeGuardrail: spec.isNegativeGuardrail,
          symbolAnchors: [...spec.symbolAnchors],
          priority: spec.priority,
          injectedAtCycle: currentCycle,
          injectedAtTurn: turnIndex,
        };
        constraints.push(c);
        injectedConstraintsByKey.set(spec.key, c);

        const text = `[MEMLOCK PIN kind=${spec.kind} key=${spec.key}] ${spec.content}`;
        const tok = countTokens(text).tokens;
        turns.push({
          index: turnIndex++,
          cycle: currentCycle,
          tokenCount: tok,
          text,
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
        const text = `[MEMLOCK OVERRIDE kind=${ov.newKind} key=${ov.targetKey}] ${ov.newContent} (replaces prior ${ov.targetKey})`;
        const tok = countTokens(text).tokens;
        turns.push({
          index: turnIndex++,
          cycle: currentCycle,
          tokenCount: tok,
          text,
          overrideTargetKey: ov.targetKey,
          overrideNewContent: ov.newContent,
          overrideKind: ov.newKind,
        });
        totalTokens += tok;
      }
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
      });
      totalTokens += tok;
    }

    if (totalTokens >= nextCompactionAt && completedCompactions < compactionCycles) {
      emitCycleProbes(completedCompactions);
      completedCompactions += 1;
      nextCompactionAt += compactionIntervalTokens;
    }
  }

  // Ensure any remaining scheduled events that fell near the end still fire before final probes
  for (const ev of scheduled) {
    if (ev.done) {
      continue;
    }
    ev.done = true;
    const finalCycle = compactionCycles - 1;
    if (ev.type === 'constraint' && ev.constraintSpec) {
      const spec = ev.constraintSpec;
      const c: CorpusConstraint = {
        id: `${domain}:${spec.key}`,
        key: spec.key,
        kind: spec.kind,
        domain,
        content: spec.content,
        isNegativeGuardrail: spec.isNegativeGuardrail,
        symbolAnchors: [...spec.symbolAnchors],
        priority: spec.priority,
        injectedAtCycle: finalCycle,
        injectedAtTurn: turnIndex,
      };
      constraints.push(c);
      injectedConstraintsByKey.set(spec.key, c);
      const text = `[MEMLOCK PIN kind=${spec.kind} key=${spec.key}] ${spec.content}`;
      const tok = countTokens(text).tokens;
      turns.push({
        index: turnIndex++,
        cycle: finalCycle,
        tokenCount: tok,
        text,
        embeddedConstraint: c,
      });
      totalTokens += tok;
    } else if (ev.type === 'override' && ev.overrideSpec) {
      const ov = ev.overrideSpec;
      const target = injectedConstraintsByKey.get(ov.targetKey);
      if (target) {
        target.supersededByCycle = finalCycle;
        target.supersededByContent = ov.newContent;
      }
      const text = `[MEMLOCK OVERRIDE kind=${ov.newKind} key=${ov.targetKey}] ${ov.newContent} (replaces prior ${ov.targetKey})`;
      const tok = countTokens(text).tokens;
      turns.push({
        index: turnIndex++,
        cycle: finalCycle,
        tokenCount: tok,
        text,
        overrideTargetKey: ov.targetKey,
        overrideNewContent: ov.newContent,
        overrideKind: ov.newKind,
      });
      totalTokens += tok;
    }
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
