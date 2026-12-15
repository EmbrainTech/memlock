import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { MemlockStore } from '../src/core/store.js';
import { MemlockDag } from '../src/core/dag.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('MemlockStore (WAL, FTS5, Adversarial Recall, Latency)', () => {
  it('enables WAL mode on file-backed DB and supports deterministic close()', () => {
    const dir = makeTempDir('memlock-store-wal-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        const node = dag.append({
          kind: 'rule',
          content: 'Never mutate production auth middleware without tests',
          key: 'auth-rule',
        });
        assert.match(node.id, /^[0-9a-f]{64}$/);
      } finally {
        store.close();
      }

      const rawDb = new DatabaseSync(dbPath);
      try {
        const row = rawDb.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
        assert.equal(row?.journal_mode?.toLowerCase(), 'wal');
      } finally {
        rawDb.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('handles concurrent Promise.all and multi-worker WAL writes without SQLITE_BUSY loss', async () => {
    const dir = makeTempDir('memlock-store-conc-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      // Seed schema first
      const seedStore = new MemlockStore(dbPath);
      try {
        const seedDag = new MemlockDag(seedStore);
        seedDag.append({ kind: 'goal', content: 'Concurrent WAL stress goal' });
      } finally {
        seedStore.close();
      }

      // Multi-connection Promise.all interleaving
      const s1 = new MemlockStore(dbPath);
      const s2 = new MemlockStore(dbPath);
      try {
        const d1 = new MemlockDag(s1);
        const d2 = new MemlockDag(s2);
        await Promise.all([
          Promise.resolve().then(() => {
            for (let i = 0; i < 10; i++) {
              s1.withWriteTx(() => {
                d1.append({
                  kind: 'event',
                  content: `connection-1 event #${i} alpha`,
                  tool: 'codex-cli',
                });
              });
            }
          }),
          Promise.resolve().then(() => {
            for (let i = 0; i < 10; i++) {
              s2.withWriteTx(() => {
                d2.append({
                  kind: 'event',
                  content: `connection-2 event #${i} beta`,
                  tool: 'gemini-cli',
                });
              });
            }
          }),
        ]);
      } finally {
        s1.close();
        s2.close();
      }

      // True OS-thread parallel WAL writes across 3 worker threads
      const storeModuleUrl = new URL('../src/core/store.js', import.meta.url).href;
      const dagModuleUrl = new URL('../src/core/dag.js', import.meta.url).href;
      const workerCode = `
        import { workerData, parentPort } from 'node:worker_threads';
        import { MemlockStore } from ${JSON.stringify(storeModuleUrl)};
        import { MemlockDag } from ${JSON.stringify(dagModuleUrl)};
        const store = new MemlockStore(workerData.dbPath);
        try {
          const dag = new MemlockDag(store);
          for (let i = 0; i < workerData.count; i++) {
            dag.append({
              kind: 'decision',
              content: 'worker-' + workerData.workerId + ' write-' + i + ' concurrent-ok',
              tool: 'cursor',
            });
          }
          parentPort.postMessage({ ok: true });
        } finally {
          store.close();
        }
      `;

      const runWorker = (workerId: number, count: number): Promise<void> =>
        new Promise((resolve, reject) => {
          const worker = new Worker(workerCode, {
            eval: true,
            workerData: { dbPath, workerId, count },
            type: 'module',
          } as unknown as ConstructorParameters<typeof Worker>[1]);
          worker.on('message', () => resolve());
          worker.on('error', reject);
          worker.on('exit', (code) => {
            if (code !== 0) {
              reject(new Error(`Worker ${workerId} exited with code ${code}`));
            }
          });
        });

      await Promise.all([runWorker(1, 10), runWorker(2, 10), runWorker(3, 10)]);

      const verifyStore = new MemlockStore(dbPath);
      try {
        const res = verifyStore.recall({ query: 'concurrent-ok', limit: 50 });
        assert.equal(res.matches.length, 30);
        const alphaRes = verifyStore.recall({ query: 'alpha', limit: 20 });
        assert.equal(alphaRes.matches.length, 10);
      } finally {
        verifyStore.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('ranks relevant FTS5 BM25 hits higher and safely handles adversarial syntax & CJK queries', () => {
    const dir = makeTempDir('memlock-store-fts-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        dag.append({
          kind: 'rule',
          key: 'cpp-abi',
          content: 'Native C++ addon ABI must pin N-API v9 headers',
        });
        dag.append({
          kind: 'anchor',
          key: 'foo-bar',
          content: 'Call foo.bar() only after database schema initialization',
        });
        dag.append({
          kind: 'decision',
          key: 'dry-run',
          content: 'Always support --dry-run flag before mutating config files',
        });
        dag.append({
          kind: 'rule',
          key: 'cjk-auth',
          content: '严格执行鉴权中间件约束，禁止绕过会话校验',
        });
        dag.append({
          kind: 'event',
          content: 'Unrelated build log line about CSS styling and padding',
        });
        dag.append({
          kind: 'rule',
          key: 'wal-bm25-high',
          content: 'SQLite WAL checkpoint policy: WAL WAL WAL concurrency control',
        });
        dag.append({
          kind: 'event',
          content: 'SQLite minor mention in release notes',
        });

        // BM25 ranking check: denser match should rank first
        const bm25Res = store.recall({ query: 'SQLite WAL', limit: 5 });
        assert.ok(bm25Res.matches.length >= 1);
        assert.equal(bm25Res.matches[0]?.key, 'wal-bm25-high');

        // Adversarial queries must never throw fts5 syntax errors and should match literally
        const cppSanitized = store.sanitizeFtsQuery('C++');
        assert.equal(cppSanitized.hasCodePunctuation, true);
        const cppRes = store.recall({ query: 'C++', limit: 5 });
        assert.ok(cppRes.matches.some((m) => m.key === 'cpp-abi'));

        const fnRes = store.recall({ query: 'foo.bar()', limit: 5 });
        assert.ok(fnRes.matches.some((m) => m.key === 'foo-bar'));

        const flagRes = store.recall({ query: '--dry-run', limit: 5 });
        assert.ok(flagRes.matches.some((m) => m.key === 'dry-run'));

        // FTS5 operator injection & unbalanced quotes & column prefix
        assert.doesNotThrow(() => store.recall({ query: 'AND OR NOT', limit: 5 }));
        assert.doesNotThrow(() => store.recall({ query: 'unclosed"quote', limit: 5 }));
        assert.doesNotThrow(() => store.recall({ query: 'col:x', limit: 5 }));
        assert.doesNotThrow(() => store.recall({ query: '   ', limit: 5 }));

        const emptyRes = store.recall({ query: 'AND OR NOT', limit: 5 });
        assert.ok(Array.isArray(emptyRes.matches));

        // Multi-term CJK fallback
        const cjkSanitized = store.sanitizeFtsQuery('鉴权 约束');
        assert.equal(cjkSanitized.hasNonAscii, true);
        const cjkRes = store.recall({ query: '鉴权 约束', limit: 5 });
        assert.ok(cjkRes.matches.some((m) => m.key === 'cjk-auth'));
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('filters archived active_state entries unless includeArchived is true', () => {
    const dir = makeTempDir('memlock-store-arch-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        const archivedRule = dag.append({
          kind: 'rule',
          key: 'legacy-rule',
          content: 'Archived legacy token validator constraint xylophone',
        });
        dag.append({
          kind: 'event',
          content: 'Event log mentioning xylophone without active_state row',
        });

        // Archive via direct SQLite connection on active_state table per schema contract
        const rawDb = new DatabaseSync(dbPath);
        try {
          rawDb.prepare("UPDATE active_state SET status = 'archived' WHERE node_id = ?").run(archivedRule.id);
        } finally {
          rawDb.close();
        }

        const defaultRes = store.recall({ query: 'xylophone', limit: 10 });
        assert.equal(
          defaultRes.matches.some((m) => m.id === archivedRule.id),
          false,
          'archived rule must be excluded when includeArchived is omitted/false',
        );
        assert.equal(
          defaultRes.matches.some((m) => m.kind === 'event'),
          true,
          'event node without active_state row must remain recallable',
        );

        const withArchivedRes = store.recall({
          query: 'xylophone',
          limit: 10,
          includeArchived: true,
        });
        assert.equal(
          withArchivedRes.matches.some((m) => m.id === archivedRule.id),
          true,
          'archived rule must appear when includeArchived is true',
        );
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('achieves <1ms p50 recall latency over 1,000 entries', () => {
    const dir = makeTempDir('memlock-store-perf-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        store.withWriteTx(() => {
          for (let i = 0; i < 1000; i++) {
            dag.append({
              kind: i % 10 === 0 ? 'rule' : 'event',
              content: `Entry ${i} subsystem_${i % 25} token_budget_guardrail latency_probe_${i % 50}`,
              key: i % 10 === 0 ? `rule-${i}` : undefined,
            });
          }
        });

        // Warmup a few calls, then measure 50 recalls
        for (let w = 0; w < 5; w++) {
          store.recall({ query: `latency_probe_${w}`, limit: 10 });
        }

        const timings: number[] = [];
        for (let q = 0; q < 50; q++) {
          const res = store.recall({ query: `latency_probe_${q % 50}`, limit: 10 });
          assert.ok(res.matches.length > 0);
          timings.push(res.elapsedMs);
        }
        timings.sort((a, b) => a - b);
        const p50 = timings[Math.floor(timings.length * 0.5)] ?? Number.POSITIVE_INFINITY;
        assert.ok(p50 < 1.0, `Expected p50 recall latency < 1.0ms, got ${p50.toFixed(3)}ms`);
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });
});
