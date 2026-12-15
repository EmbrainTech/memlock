import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MemlockStore } from '../src/core/store.js';
import { MemlockDag } from '../src/core/dag.js';
import { compileTailAnchor } from '../src/core/anchor.js';
import { applySyncManifest } from '../src/core/sync.js';
import type { SyncManifest } from '../src/core/types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('MemlockDag (SHA-256 Addressing, HLC, Cycles, Fork/Merge/Diff, Done)', () => {
  it('computes deterministic SHA-256 node IDs and monotonically increasing fixed-width HLC timestamps', () => {
    const dir = makeTempDir('memlock-dag-sha-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        const id1 = dag.computeNodeId({
          kind: 'rule',
          branch: 'main',
          tool: 'cli',
          key: 'k1',
          content: 'Never drop constraints',
          parents: ['b'.repeat(64), 'a'.repeat(64), 'a'.repeat(64)],
          hlcTs: '1765776000000-0001-cli',
        });
        const id2 = dag.computeNodeId({
          kind: 'rule',
          branch: 'main',
          tool: 'cli',
          key: 'k1',
          content: 'Never drop constraints',
          parents: ['a'.repeat(64), 'b'.repeat(64)],
          hlcTs: '1765776000000-0001-cli',
        });
        assert.match(id1, /^[0-9a-f]{64}$/);
        assert.equal(id1, id2, 'canonical parents sorting/dedup must yield identical SHA-256');

        const n1 = dag.append({ kind: 'goal', content: 'Root goal' });
        const n2 = dag.append({ kind: 'rule', content: 'Rule 1', key: 'r1' });
        const n3 = dag.append({ kind: 'decision', content: 'Decision 1' });

        assert.match(n1.hlcTs, /^\d{13}-\d{4}-/);
        assert.ok(n1.hlcTs < n2.hlcTs, 'HLC must be strictly monotonic');
        assert.ok(n2.hlcTs < n3.hlcTs, 'HLC must be strictly monotonic');
        assert.deepEqual(n1.parents, []);
        assert.deepEqual(n2.parents, [n1.id]);
        assert.deepEqual(n3.parents, [n2.id]);
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('rejects missing parents and cycle injection, and verifies DAG integrity', () => {
    const dir = makeTempDir('memlock-dag-cycle-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        const root = dag.append({ kind: 'goal', content: 'Root' });

        assert.throws(() => {
          dag.append({
            kind: 'event',
            content: 'Orphaned child',
            parents: ['f'.repeat(64)],
          });
        });

        // Self-parent cycle via sync payload
        const selfHlc = '1765776000001-0001-cli';
        const selfId = dag.computeNodeId({
          kind: 'event',
          branch: 'main',
          tool: 'cli',
          key: null,
          content: 'Self cycle',
          parents: [root.id],
          hlcTs: selfHlc,
        });
        const selfCycleManifest: SyncManifest = {
          version: 1,
          exportedAtMs: Date.now(),
          sourceTool: 'cli',
          cursorSeq: 1,
          branchHeads: { main: selfId },
          nodes: [
            {
              seq: 1,
              id: selfId,
              kind: 'event',
              branch: 'main',
              tool: 'cli',
              key: null,
              content: 'Self cycle',
              metadata: {},
              parents: [selfId],
              hlcTs: selfHlc,
              createdAtMs: Date.now(),
            },
          ],
        };
        assert.throws(() => applySyncManifest(store, selfCycleManifest));

        // 2-node cycle A <-> B via sync payload
        const cycleA = '1'.repeat(64);
        const cycleB = '2'.repeat(64);
        const twoNodeCycleManifest: SyncManifest = {
          version: 1,
          exportedAtMs: Date.now(),
          sourceTool: 'cli',
          cursorSeq: 2,
          branchHeads: { main: cycleB },
          nodes: [
            {
              seq: 1,
              id: cycleA,
              kind: 'event',
              branch: 'main',
              tool: 'cli',
              key: null,
              content: 'Cycle A',
              metadata: {},
              parents: [cycleB],
              hlcTs: '1765776000002-0001-cli',
              createdAtMs: Date.now(),
            },
            {
              seq: 2,
              id: cycleB,
              kind: 'event',
              branch: 'main',
              tool: 'cli',
              key: null,
              content: 'Cycle B',
              metadata: {},
              parents: [cycleA],
              hlcTs: '1765776000003-0001-cli',
              createdAtMs: Date.now(),
            },
          ],
        };
        assert.throws(() => applySyncManifest(store, twoNodeCycleManifest));

        const integrity = dag.verifyIntegrity();
        assert.equal(integrity.ok, true);
        assert.equal(integrity.cycleDetected, false);
        assert.equal(integrity.missingEdges, 0);
        assert.equal(integrity.nodeCount, 1);

        // Inject a cycle directly in SQLite to confirm verifyIntegrity catches cycles
        const child = dag.append({ kind: 'event', content: 'Child', parents: [root.id] });
        const rawDb = new DatabaseSync(dbPath);
        try {
          rawDb.prepare('INSERT INTO dag_edges (parent_id, child_id) VALUES (?, ?)').run(child.id, root.id);
        } finally {
          rawDb.close();
        }
        const corrupted = dag.verifyIntegrity();
        assert.equal(corrupted.ok, false);
        assert.equal(corrupted.cycleDetected, true);
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('supports fork, merge, diff, prefix lookup, timeline, and topological ancestor traversal', () => {
    const dir = makeTempDir('memlock-dag-branch-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        const n0 = dag.append({ kind: 'goal', content: 'Ship memlock v1' });
        const n1 = dag.append({ kind: 'rule', key: 'deps', content: 'Zero runtime dependencies' });

        const forked = dag.forkBranch('feature-wal', n1.id);
        assert.equal(forked.branch, 'feature-wal');
        assert.deepEqual(forked.parents, [n1.id]);

        const featNode = dag.append({
          kind: 'decision',
          branch: 'feature-wal',
          content: 'Use BEGIN IMMEDIATE with jitter backoff',
        });
        const mainNode = dag.append({
          kind: 'decision',
          branch: 'main',
          content: 'Document MIT license',
        });

        const diffBefore = dag.diff('main', 'feature-wal');
        assert.ok(diffBefore.onlyInFrom.some((n) => n.id === mainNode.id));
        assert.ok(diffBefore.onlyInTo.some((n) => n.id === featNode.id));
        assert.ok(diffBefore.commonAncestors.includes(n1.id));

        const mergeNode = dag.mergeBranch('feature-wal', 'main', 'cli');
        assert.equal(mergeNode.branch, 'main');
        assert.equal(mergeNode.parents.length, 2);
        assert.ok(mergeNode.parents.includes(mainNode.id));
        assert.ok(mergeNode.parents.includes(featNode.id));

        // Topological ancestor traversal: children after parents
        const ancestors = dag.getAncestors(mergeNode.id);
        const ids = ancestors.map((n) => n.id);
        assert.ok(ids.includes(n0.id));
        assert.ok(ids.includes(n1.id));
        assert.ok(ids.includes(mainNode.id));
        assert.ok(ids.includes(featNode.id));
        assert.ok(ids.indexOf(n0.id) < ids.indexOf(n1.id));
        assert.ok(ids.indexOf(n1.id) < ids.indexOf(featNode.id));
        assert.ok(ids.indexOf(featNode.id) < ids.indexOf(mergeNode.id));
        assert.ok(ids.indexOf(mainNode.id) < ids.indexOf(mergeNode.id));

        // Prefix lookup
        const prefix = featNode.id.slice(0, 10);
        const found = dag.getNode(prefix);
        assert.equal(found?.id, featNode.id);

        // Timeline & checkpoint
        const cp = dag.createCheckpoint('pre-release', 'main', 'cli');
        assert.equal(cp.kind, 'checkpoint');
        const mainTimeline = dag.timeline('main', 20);
        assert.ok(mainTimeline.some((n) => n.id === cp.id));
        assert.equal(dag.verifyIntegrity().ok, true);
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('handles done transitions both with key and by exact content without key', () => {
    const dir = makeTempDir('memlock-dag-done-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        dag.append({ kind: 'goal', content: 'Complete all todos' });
        dag.append({ kind: 'todo', key: 'task-a', content: 'Implement keyed task' });
        dag.append({ kind: 'todo', content: 'Implement unkeyed task' });
        dag.append({ kind: 'todo', content: 'Keep this open task' });

        let anchor = compileTailAnchor(store, { branch: 'main' });
        assert.equal(anchor.counts.todos, 3);

        // Close keyed todo
        dag.append({ kind: 'done', key: 'task-a', content: 'Finished task A' });
        anchor = compileTailAnchor(store, { branch: 'main' });
        assert.equal(anchor.counts.todos, 2);
        assert.equal(anchor.text.includes('Implement keyed task'), false);

        // Close unkeyed todo by exact content match
        dag.append({ kind: 'done', content: 'Implement unkeyed task' });
        anchor = compileTailAnchor(store, { branch: 'main' });
        assert.equal(anchor.counts.todos, 1);
        assert.equal(anchor.text.includes('Implement unkeyed task'), false);
        assert.equal(anchor.text.includes('Keep this open task'), true);
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });
});
