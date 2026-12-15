import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { MemlockStore } from '../src/core/store.js';
import { MemlockDag, computeNodeId } from '../src/core/dag.js';
import { compileTailAnchor } from '../src/core/anchor.js';
import { applySyncManifest } from '../src/core/sync.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

describe('Challenger Regression Probes', () => {
  it('sets PRAGMA busy_timeout before PRAGMA journal_mode = WAL so concurrent open waits instead of throwing database is locked', async () => {
    const dir = makeTempDir('memlock-reg-busy-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const holder = new DatabaseSync(dbPath);
      holder.exec('CREATE TABLE IF NOT EXISTS seed_t (x INTEGER); BEGIN IMMEDIATE;');
      const releaseTimer = setTimeout(() => {
        try {
          holder.exec('ROLLBACK;');
        } catch {
          // ignore if already rolled back
        }
      }, 400);

      try {
        const storeModuleUrl = new URL('../src/core/store.js', import.meta.url).href;
        const childCode = `
          import { MemlockStore } from ${JSON.stringify(storeModuleUrl)};
          const s = new MemlockStore(process.argv[1]);
          s.close();
        `;
        const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, dbPath], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let stderr = '';
          child.stderr.on('data', (d: Buffer) => {
            stderr += d.toString('utf8');
          });
          child.on('exit', (code) => resolve({ code, stderr }));
        });
        assert.equal(result.code, 0, `Concurrent open failed while lock held <200ms: ${result.stderr}`);
      } finally {
        clearTimeout(releaseTimer);
        try {
          holder.exec('ROLLBACK;');
        } catch {
          // already rolled back
        }
        holder.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('recalls mixed code+CJK queries (e.g. "C++ 鉴权") even when distractor nodes contain the ASCII token', () => {
    const dir = makeTempDir('memlock-reg-cjk-mix-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        dag.append({
          kind: 'rule',
          key: 'target-mix',
          content: '混合规则：C++ 模块必须通过鉴权校验',
        });
        for (let i = 0; i < 5; i++) {
          dag.append({
            kind: 'event',
            content: `C C C option C diagnostic log #${i}`,
          });
        }

        const res = store.recall({ query: 'C++ 鉴权', limit: 3 });
        assert.equal(
          res.matches.some((m) => m.key === 'target-mix'),
          true,
          `Expected mixed code+CJK match "target-mix", got: ${JSON.stringify(res.matches.map((m) => m.content))}`,
        );
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('prevents an older todo from resurrecting active_state after a newer done node was already synced', () => {
    const dir = makeTempDir('memlock-reg-sync-ooo-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const todoHlc = '1765776000100-0001-cli';
        const doneHlc = '1765776000200-0001-codex-cli';
        const todoId = computeNodeId({
          kind: 'todo',
          branch: 'main',
          tool: 'cli',
          key: 'ooo-task',
          content: 'Finish task X',
          parents: [],
          hlcTs: todoHlc,
        });
        const doneId = computeNodeId({
          kind: 'done',
          branch: 'main',
          tool: 'codex-cli',
          key: 'ooo-task',
          content: 'Finished task X',
          parents: [],
          hlcTs: doneHlc,
        });

        applySyncManifest(store, {
          version: 1,
          exportedAtMs: Date.now(),
          sourceTool: 'codex-cli',
          cursorSeq: 1,
          branchHeads: {},
          nodes: [
            {
              seq: 1,
              id: doneId,
              kind: 'done',
              branch: 'main',
              tool: 'codex-cli',
              key: 'ooo-task',
              content: 'Finished task X',
              metadata: {},
              parents: [],
              hlcTs: doneHlc,
              createdAtMs: 1765776000200,
            },
          ],
        });

        applySyncManifest(store, {
          version: 1,
          exportedAtMs: Date.now(),
          sourceTool: 'cli',
          cursorSeq: 1,
          branchHeads: {},
          nodes: [
            {
              seq: 1,
              id: todoId,
              kind: 'todo',
              branch: 'main',
              tool: 'cli',
              key: 'ooo-task',
              content: 'Finish task X',
              metadata: {},
              parents: [],
              hlcTs: todoHlc,
              createdAtMs: 1765776000100,
            },
          ],
        });

        const anchor = compileTailAnchor(store);
        assert.equal(
          anchor.text.includes('Finish task X'),
          false,
          `Completed todo must not reappear in active anchor when newer done node exists:\n${anchor.text}`,
        );
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });
});
