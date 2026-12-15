import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemlockStore } from '../src/core/store.js';
import { MemlockDag } from '../src/core/dag.js';
import { compileTailAnchor } from '../src/core/anchor.js';
import { countTokens, HARD_ANCHOR_TOKEN_CAP } from '../src/core/tokenizer.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('Tail-Anchor Compiler (<=280 Token Budget & Priority Packing)', () => {
  it('handles empty store, maxTokens=0, and tight maxTokens < 32 cleanly', () => {
    const dir = makeTempDir('memlock-anchor-bounds-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const emptyLedger = compileTailAnchor(store);
        assert.equal(emptyLedger.maxTokens, HARD_ANCHOR_TOKEN_CAP);
        assert.ok(emptyLedger.tokens <= HARD_ANCHOR_TOKEN_CAP);
        assert.equal(emptyLedger.counts.goals, 0);
        assert.equal(emptyLedger.counts.rules, 0);
        assert.equal(emptyLedger.counts.todos, 0);

        const dag = new MemlockDag(store);
        dag.append({ kind: 'goal', content: 'Keep memory compact across compactions' });
        dag.append({ kind: 'rule', key: 'r1', content: 'Never exceed 280 tokens in tail anchor' });

        const zeroLedger = compileTailAnchor(store, { maxTokens: 0 });
        assert.equal(zeroLedger.maxTokens, 0);
        assert.equal(zeroLedger.tokens, 0);
        assert.equal(zeroLedger.text, '');

        const negLedger = compileTailAnchor(store, { maxTokens: -15 });
        assert.equal(negLedger.maxTokens, 0);
        assert.equal(negLedger.tokens, 0);
        assert.equal(negLedger.text, '');

        const tinyLedger = compileTailAnchor(store, { maxTokens: 20 });
        assert.equal(tinyLedger.maxTokens, 20);
        assert.ok(tinyLedger.tokens <= 20, `Expected tokens <= 20, got ${tinyLedger.tokens}`);
        assert.ok(countTokens(tinyLedger.text).tokens <= 20);

        // Even if caller asks for >280, cap must clamp to 280
        const clampedLedger = compileTailAnchor(store, { maxTokens: 999 });
        assert.equal(clampedLedger.maxTokens, 280);
        assert.ok(clampedLedger.tokens <= 280);
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('caps long branch names (>60 chars) and enforces <=280 tokens on CJK+symbol heavy inputs', () => {
    const dir = makeTempDir('memlock-anchor-cjk-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        const longBranch = 'feature/super-long-branch-name-that-exceeds-sixty-characters-1234567890';
        dag.append({
          kind: 'goal',
          branch: longBranch,
          content: '重构 src/auth/jwt_verify.ts::verifyToken() 并在 C++ 模块保持零内存泄漏',
        });
        dag.append({
          kind: 'rule',
          branch: longBranch,
          key: 'cjk-sym-1',
          content: '禁止绕过鉴权检查: requireAuth(req, res) && verifyHmac(payload, sig)!',
        });
        dag.append({
          kind: 'deadend',
          branch: longBranch,
          key: 'de-1',
          content: '已踩坑：不要用正则表达式解析嵌套 JSON/TOML 配置，会破坏用户自定义字段',
        });
        dag.append({
          kind: 'todo',
          branch: longBranch,
          key: 'td-1',
          content: '补充 --dry-run 与 Content-Length: N\\r\\n\\r\\n 分帧测试',
        });
        dag.append({
          kind: 'anchor',
          branch: longBranch,
          key: 'anc-1',
          content: 'src/core/store.ts::sanitizeFtsQuery & src/mcp/server.ts',
        });

        const ledger = compileTailAnchor(store, { branch: longBranch });
        assert.ok(ledger.tokens <= 280, `Expected <=280 tokens, got ${ledger.tokens}`);
        assert.equal(countTokens(ledger.text).tokens <= 280, true);
        // Header branch must be capped to <=24 chars
        const firstLine = ledger.text.split('\n')[0] ?? '';
        const branchMatch = firstLine.match(/b:([^|\s\]]+)/);
        assert.ok(branchMatch?.[1], 'Header must contain b:<branch>');
        assert.ok(branchMatch[1].length <= 24, `Displayed branch length ${branchMatch[1].length} exceeds 24`);
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('enforces priority ordering (goal > rule > deadend > todo > anchor) and survives adversarial 50KB constraints', () => {
    const dir = makeTempDir('memlock-anchor-50kb-');
    const dbPath = path.join(dir, 'brain.db');
    try {
      const store = new MemlockStore(dbPath);
      try {
        const dag = new MemlockDag(store);
        dag.append({
          kind: 'goal',
          content: 'PRIMARY_GOAL_SURVIVES',
        });
        dag.append({
          kind: 'rule',
          key: 'critical-rule',
          content: 'CRITICAL_RULE_SURVIVES: ' + 'NEVER_LEAK_SECRETS '.repeat(2600), // ~50KB
        });
        for (let i = 0; i < 20; i++) {
          dag.append({
            kind: 'deadend',
            key: `de-${i}`,
            content: `DEADEND_${i}: avoid failing strategy ${i} with long diagnostic payload`,
          });
        }
        for (let i = 0; i < 30; i++) {
          dag.append({
            kind: 'todo',
            key: `todo-${i}`,
            content: `TODO_${i}: low priority backlog item number ${i}`,
          });
        }
        for (let i = 0; i < 15; i++) {
          dag.append({
            kind: 'anchor',
            key: `anc-${i}`,
            content: `src/module_${i}/handler.ts::symbol_${i}`,
          });
        }

        const ledger = compileTailAnchor(store);
        assert.ok(ledger.tokens <= 280, `Expected <=280 tokens on 50KB input, got ${ledger.tokens}`);
        assert.ok(countTokens(ledger.text).tokens <= 280);
        assert.ok(ledger.counts.truncatedItems + ledger.counts.omittedItems > 0);
        assert.ok(ledger.text.includes('PRIMARY_GOAL_SURVIVES'));
        assert.ok(ledger.text.includes('CRITICAL_RULE_SURVIVES'));

        // Verify strict section ordering on normal multi-section anchor
        const dir2 = makeTempDir('memlock-anchor-order-');
        try {
          const store2 = new MemlockStore(path.join(dir2, 'brain.db'));
          try {
            const dag2 = new MemlockDag(store2);
            // Insert in reverse priority order to ensure compiler sorts by priority
            dag2.append({ kind: 'anchor', key: 'a1', content: 'ANCHOR_SYM' });
            dag2.append({ kind: 'todo', key: 't1', content: 'TODO_ITEM' });
            dag2.append({ kind: 'deadend', key: 'x1', content: 'DEADEND_ITEM' });
            dag2.append({ kind: 'rule', key: 'r1', content: 'RULE_ITEM' });
            dag2.append({ kind: 'goal', content: 'GOAL_ITEM' });

            const ordered = compileTailAnchor(store2);
            assert.ok(ordered.tokens <= 280);
            const gIdx = ordered.text.indexOf('G:');
            const rIdx = ordered.text.indexOf('R:');
            const xIdx = ordered.text.indexOf('X:');
            const tIdx = ordered.text.indexOf('T:');
            const aIdx = ordered.text.indexOf('A:');
            assert.ok(gIdx >= 0 && rIdx > gIdx && xIdx > rIdx && tIdx > xIdx && aIdx > tIdx,
              `Expected G < R < X < T < A order, got:\n${ordered.text}`);
          } finally {
            store2.close();
          }
        } finally {
          cleanupDir(dir2);
        }
      } finally {
        store.close();
      }
    } finally {
      cleanupDir(dir);
    }
  });
});
