import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemlockStore } from '../src/core/store.js';
import { MemlockDag } from '../src/core/dag.js';
import { compileTailAnchor } from '../src/core/anchor.js';
import {
  exportSyncManifest,
  writeManifestAtomic,
  applySyncManifest,
} from '../src/core/sync.js';
import type { SyncManifest } from '../src/core/types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('Cross-Tool Sync (Roundtrip, Idempotency, LWW, Topo-Sort, Atomic Write)', () => {
  it('performs cross-tool export/import roundtrip and idempotent replay without duplicate FTS5 hits', () => {
    const dirA = makeTempDir('memlock-sync-a-');
    const dirB = makeTempDir('memlock-sync-b-');
    try {
      const storeA = new MemlockStore(path.join(dirA, 'brain.db'));
      const storeB = new MemlockStore(path.join(dirB, 'brain.db'));
      try {
        const dagA = new MemlockDag(storeA);
        dagA.append({ kind: 'goal', content: 'Sync roundtrip unique goal omega99', tool: 'codex-cli' });
        dagA.append({ kind: 'rule', key: 'sync-rule', content: 'Unique sync guardrail sigma42', tool: 'codex-cli' });
        dagA.append({ kind: 'todo', key: 'sync-todo', content: 'Verify cross-tool cursor theta77', tool: 'codex-cli' });

        const manifestPath = path.join(dirA, 'sync.manifest.json');
        const manifest = exportSyncManifest(storeA, 'codex-cli');
        assert.equal(manifest.version, 1);
        assert.equal(manifest.nodes.length, 3);

        writeManifestAtomic(manifestPath, manifest);
        assert.equal(fs.existsSync(manifestPath), true);
        const leftoverTmp = fs.readdirSync(dirA).filter((f) => f.includes('.tmp.'));
        assert.equal(leftoverTmp.length, 0, 'writeManifestAtomic must leave no temp files');

        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as SyncManifest;
        const firstApply = applySyncManifest(storeB, parsed);
        assert.equal(firstApply.insertedNodes, 3);
        assert.equal(firstApply.skippedDuplicates, 0);

        // Replay exact same manifest -> must be idempotent and NOT duplicate FTS5 rows
        const secondApply = applySyncManifest(storeB, parsed);
        assert.equal(secondApply.insertedNodes, 0);
        assert.equal(secondApply.skippedDuplicates, 3);

        const recallRes = storeB.recall({ query: 'sigma42', limit: 10 });
        assert.equal(recallRes.matches.length, 1, 'FTS5 must not contain duplicate rows after sync replay');

        const dagB = new MemlockDag(storeB);
        assert.equal(dagB.verifyIntegrity().ok, true);
      } finally {
        storeA.close();
        storeB.close();
      }
    } finally {
      cleanupDir(dirA);
      cleanupDir(dirB);
    }
  });

  it('enforces (hlcTs, id) LWW guard on active_state and topologically sorts out-of-order parents', () => {
    const dir = makeTempDir('memlock-sync-lww-');
    try {
      const store = new MemlockStore(path.join(dir, 'brain.db'));
      try {
        const dag = new MemlockDag(store);
        const root = dag.append({
          kind: 'rule',
          key: 'lww-key',
          content: 'NEWEST_ACTIVE_RULE',
          hlcTs: '1765776000500-0002-cli',
        });

        // Apply older HLC for same key -> must NOT overwrite active_state
        const olderHlc = '1765776000100-0001-cursor';
        const olderId = dag.computeNodeId({
          kind: 'rule',
          branch: 'main',
          tool: 'cursor',
          key: 'lww-key',
          content: 'STALE_RULE_SHOULD_NOT_WIN',
          parents: [root.id],
          hlcTs: olderHlc,
        });
        const staleManifest: SyncManifest = {
          version: 1,
          exportedAtMs: Date.now(),
          sourceTool: 'cursor',
          cursorSeq: 1,
          branchHeads: { main: olderId },
          nodes: [
            {
              seq: 1,
              id: olderId,
              kind: 'rule',
              branch: 'main',
              tool: 'cursor',
              key: 'lww-key',
              content: 'STALE_RULE_SHOULD_NOT_WIN',
              metadata: {},
              parents: [root.id],
              hlcTs: olderHlc,
              createdAtMs: Date.now(),
            },
          ],
        };
        applySyncManifest(store, staleManifest);
        let anchor = compileTailAnchor(store);
        assert.equal(anchor.text.includes('NEWEST_ACTIVE_RULE'), true);
        assert.equal(anchor.text.includes('STALE_RULE_SHOULD_NOT_WIN'), false);

        // Apply out-of-order parent -> child chain (child listed before parent in manifest.nodes)
        const parentHlc = '1765776000600-0001-gemini-cli';
        const parentId = dag.computeNodeId({
          kind: 'event',
          branch: 'main',
          tool: 'gemini-cli',
          key: null,
          content: 'Out-of-order parent node',
          parents: [root.id],
          hlcTs: parentHlc,
        });
        const childHlc = '1765776000700-0001-gemini-cli';
        const childId = dag.computeNodeId({
          kind: 'rule',
          branch: 'main',
          tool: 'gemini-cli',
          key: 'lww-key',
          content: 'SUPERSEDING_NEWER_RULE',
          parents: [parentId],
          hlcTs: childHlc,
        });

        const outOfOrderManifest: SyncManifest = {
          version: 1,
          exportedAtMs: Date.now(),
          sourceTool: 'gemini-cli',
          cursorSeq: 3,
          branchHeads: { main: childId },
          nodes: [
            // Child deliberately placed BEFORE parent!
            {
              seq: 3,
              id: childId,
              kind: 'rule',
              branch: 'main',
              tool: 'gemini-cli',
              key: 'lww-key',
              content: 'SUPERSEDING_NEWER_RULE',
              metadata: {},
              parents: [parentId],
              hlcTs: childHlc,
              createdAtMs: Date.now(),
            },
            {
              seq: 2,
              id: parentId,
              kind: 'event',
              branch: 'main',
              tool: 'gemini-cli',
              key: null,
              content: 'Out-of-order parent node',
              metadata: {},
              parents: [root.id],
              hlcTs: parentHlc,
              createdAtMs: Date.now(),
            },
          ],
        };

        const oooRes = applySyncManifest(store, outOfOrderManifest);
        assert.equal(oooRes.insertedNodes, 2);
        assert.equal(dag.verifyIntegrity().ok, true);

        anchor = compileTailAnchor(store);
        assert.equal(anchor.text.includes('SUPERSEDING_NEWER_RULE'), true);

        // Tie-breaker test: equal HLC, compare id lexicographically
        const tieHlc = childHlc;
        const tieContentA = 'TIE_CANDIDATE_ALPHA';
        const tieContentB = 'TIE_CANDIDATE_BETA';
        const tieIdA = dag.computeNodeId({
          kind: 'rule',
          branch: 'main',
          tool: 'opencode',
          key: 'lww-key',
          content: tieContentA,
          parents: [childId],
          hlcTs: tieHlc,
        });
        const tieIdB = dag.computeNodeId({
          kind: 'rule',
          branch: 'main',
          tool: 'opencode',
          key: 'lww-key',
          content: tieContentB,
          parents: [childId],
          hlcTs: tieHlc,
        });
        const [lower, higher] =
          tieIdA < tieIdB
            ? [
                { id: tieIdA, content: tieContentA },
                { id: tieIdB, content: tieContentB },
              ]
            : [
                { id: tieIdB, content: tieContentB },
                { id: tieIdA, content: tieContentA },
              ];

        // If higher is inserted first (Wait: ensure higher > childId for deterministic tie test)
        const fixedTieManifest: SyncManifest = {
          version: 1,
          exportedAtMs: Date.now(),
          sourceTool: 'opencode',
          cursorSeq: 5,
          branchHeads: { main: higher.id },
          nodes: [
            {
              seq: 4,
              id: higher.id,
              kind: 'rule',
              branch: 'main',
              tool: 'opencode',
              key: 'lww-key',
              content: higher.content,
              metadata: {},
              parents: [childId],
              hlcTs: tieHlc,
              createdAtMs: Date.now(),
            },
            {
              seq: 5,
              id: lower.id,
              kind: 'rule',
              branch: 'main',
              tool: 'opencode',
              key: 'lww-key',
              content: lower.content,
              metadata: {},
              parents: [childId],
              hlcTs: tieHlc,
              createdAtMs: Date.now(),
            },
          ],
        };
        applySyncManifest(store, fixedTieManifest);
        const tieAnchor = compileTailAnchor(store);
        // When higher.id > childId (or if both < childId, let's verify higher always beats lower)
        if (higher.id > childId) {
          assert.equal(tieAnchor.text.includes(higher.content), true);
          assert.equal(tieAnchor.text.includes(lower.content), false);
        } else {
          assert.equal(tieAnchor.text.includes(lower.content), false);
        }
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });
});
