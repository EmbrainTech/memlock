import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  MemlockStore,
  indexNodeInFts,
  parseDagNodeRow,
  rowNullableString,
  rowNumber,
  rowString,
} from './store.js';
import type {
  DagDiff,
  DagNode,
  DagNodeInput,
  IntegrityReport,
  NodeKind,
  SupportedTool,
} from './types.js';

type SqlParam = string | number | bigint | Uint8Array | null;

const NEGATION_RE = /\b(NEVER|FORBIDDEN|MUST\s+NOT|DO\s+NOT|PROHIBITED)\b|禁止|严禁|绝不|不得/i;

export interface CanonicalNodeIdInput {
  kind: NodeKind;
  branch: string;
  tool: SupportedTool;
  key: string | null;
  content: string;
  parents: string[];
  hlcTs: string;
  metadata?: Record<string, unknown>;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const sorted: Record<string, unknown> = {};
  const keys = Object.keys(value as Record<string, unknown>).sort();
  for (const k of keys) {
    const v = (value as Record<string, unknown>)[k];
    if (v !== undefined) {
      sorted[k] = canonicalizeValue(v);
    }
  }
  return sorted;
}

export function computeNodeId(input: CanonicalNodeIdInput): string {
  const sortedParents = Array.from(new Set(input.parents)).sort();
  const canonicalMeta =
    input.metadata && Object.keys(input.metadata).length > 0
      ? (canonicalizeValue(input.metadata) as Record<string, unknown>)
      : undefined;
  const hasMeta = canonicalMeta !== undefined && Object.keys(canonicalMeta).length > 0;

  const payload: Record<string, unknown> = {
    branch: input.branch,
    content: input.content,
    hlcTs: input.hlcTs,
    key: input.key,
    kind: input.kind,
    ...(hasMeta ? { metadata: canonicalMeta } : {}),
    parents: sortedParents,
    tool: input.tool,
  };
  return createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function sanitizeToolTag(tool: string): string {
  const cleaned = tool.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  return cleaned.length > 0 ? cleaned : 'cli';
}

function parseHlcPrefix(hlcTs: string): { ms: number; seq: number } | null {
  const match = /^(\d{13,})-(\d{4})-/.exec(hlcTs);
  if (!match) return null;
  const ms = Number(match[1]);
  const seq = Number(match[2]);
  if (!Number.isFinite(ms) || !Number.isFinite(seq)) return null;
  return { ms, seq };
}

export function compareHlcAndId(
  aHlc: string,
  aId: string,
  bHlc: string,
  bId: string
): number {
  if (aHlc !== bHlc) {
    return aHlc < bHlc ? -1 : 1;
  }
  if (aId !== bId) {
    return aId < bId ? -1 : 1;
  }
  return 0;
}

function defaultPriorityForNode(kind: NodeKind, content: string): number {
  switch (kind) {
    case 'goal':
      return 100;
    case 'rule':
      return NEGATION_RE.test(content) ? 95 : 90;
    case 'deadend':
      return 80;
    case 'todo':
      return 60;
    case 'anchor':
      return 50;
    default:
      return 40;
  }
}

export function markBranchSuperseded(
  db: DatabaseSync,
  branch: string,
  oldNodeId: string,
  newNodeId: string
): void {
  if (!oldNodeId || !newNodeId || oldNodeId === newNodeId) return;
  db.prepare(
    'INSERT INTO branch_superseded (branch, node_id, superseded_by) VALUES (?, ?, ?) ON CONFLICT(branch, node_id) DO UPDATE SET superseded_by = excluded.superseded_by'
  ).run(branch, oldNodeId, newNodeId);
}

export function replayBranchActiveStateMerge(
  db: DatabaseSync,
  sourceBranch: string,
  targetBranch: string
): number {
  let changes = 0;
  const sourceActiveRows = db
    .prepare(
      `
      SELECT state_key, kind, content, priority, status, node_id, hlc_ts, updated_at_ms
      FROM active_state
      WHERE branch = ?
      ORDER BY hlc_ts ASC, node_id ASC
    `
    )
    .all(sourceBranch) as Array<Record<string, unknown>>;

  const selectTarget = db.prepare(
    'SELECT node_id, hlc_ts, status, updated_at_ms FROM active_state WHERE branch = ? AND state_key = ?'
  );
  const insertTarget = db.prepare(
    `
    INSERT INTO active_state (branch, state_key, kind, content, priority, status, node_id, hlc_ts, updated_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `
  );
  const updateTarget = db.prepare(
    `
    UPDATE active_state
    SET kind = ?, content = ?, priority = ?, status = ?, node_id = ?, hlc_ts = ?, updated_at_ms = ?
    WHERE branch = ? AND state_key = ?
  `
  );

  for (const row of sourceActiveRows) {
    const srcStateKey = rowString(row, 'state_key');
    const kind = rowString(row, 'kind') as NodeKind;
    const targetStateKey =
      kind === 'goal' && srcStateKey === `goal:${sourceBranch}`
        ? `goal:${targetBranch}`
        : srcStateKey;
    const content = rowString(row, 'content');
    const priority = rowNumber(row, 'priority', 50);
    const status = rowString(row, 'status', 'active');
    const srcNodeId = rowString(row, 'node_id');
    const srcHlc = rowString(row, 'hlc_ts');
    const srcUpdatedAt = rowNumber(row, 'updated_at_ms');

    const existing = selectTarget.get(targetBranch, targetStateKey) as
      | Record<string, unknown>
      | undefined;
    if (!existing) {
      const res = insertTarget.run(
        targetBranch,
        targetStateKey,
        kind,
        content,
        priority,
        status,
        srcNodeId,
        srcHlc,
        srcUpdatedAt
      );
      changes += Number(res.changes);
    } else {
      const exHlc = rowString(existing, 'hlc_ts');
      const exId = rowString(existing, 'node_id');
      const cmp = compareHlcAndId(srcHlc, srcNodeId, exHlc, exId);
      if (cmp > 0) {
        const res = updateTarget.run(
          kind,
          content,
          priority,
          status,
          srcNodeId,
          srcHlc,
          srcUpdatedAt,
          targetBranch,
          targetStateKey
        );
        changes += Number(res.changes);
        markBranchSuperseded(db, targetBranch, exId, srcNodeId);
      } else if (
        cmp === 0 &&
        status === 'archived' &&
        rowString(existing, 'status') !== 'archived' &&
        srcUpdatedAt >= rowNumber(existing, 'updated_at_ms', 0)
      ) {
        const res = updateTarget.run(
          kind,
          content,
          priority,
          status,
          srcNodeId,
          srcHlc,
          srcUpdatedAt,
          targetBranch,
          targetStateKey
        );
        changes += Number(res.changes);
      }
    }
  }

  // Propagate explicit per-branch supersessions from sourceBranch into targetBranch
  const sourceSupRows = db
    .prepare('SELECT node_id, superseded_by FROM branch_superseded WHERE branch = ?')
    .all(sourceBranch) as Array<Record<string, unknown>>;
  for (const sr of sourceSupRows) {
    const oldId = rowString(sr, 'node_id');
    const newId = rowString(sr, 'superseded_by');
    if (oldId && newId) {
      markBranchSuperseded(db, targetBranch, oldId, newId);
      // If targetBranch still has active_state pointing to oldId, archive it
      const arch = db
        .prepare("UPDATE active_state SET status = 'archived' WHERE branch = ? AND node_id = ? AND status = 'active'")
        .run(targetBranch, oldId);
      changes += Number(arch.changes);
    }
  }

  return changes;
}

export function applyNodeActiveState(
  db: DatabaseSync,
  node: DagNode,
  targetBranch = node.branch,
  supersedesRef?: string
): number {
  let changes = 0;

  if (
    node.kind === 'goal' ||
    node.kind === 'rule' ||
    node.kind === 'todo' ||
    node.kind === 'deadend' ||
    node.kind === 'anchor'
  ) {
    const stateKey =
      node.kind === 'goal'
        ? `goal:${node.key ?? targetBranch}`
        : node.key
          ? `${node.kind}:${node.key}`
          : `${node.kind}:${node.id}`;
    const priority = defaultPriorityForNode(node.kind, node.content);

    const existing = db
      .prepare('SELECT node_id, hlc_ts FROM active_state WHERE branch = ? AND state_key = ?')
      .get(targetBranch, stateKey) as Record<string, unknown> | undefined;

    if (!existing) {
      const res = db
        .prepare(
          `
          INSERT INTO active_state (branch, state_key, kind, content, priority, status, node_id, hlc_ts, updated_at_ms)
          VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)
        `
        )
        .run(
          targetBranch,
          stateKey,
          node.kind,
          node.content,
          priority,
          node.id,
          node.hlcTs,
          node.createdAtMs
        );
      changes += Number(res.changes);
    } else {
      const exHlc = rowString(existing, 'hlc_ts');
      const exId = rowString(existing, 'node_id');
      const cmp = compareHlcAndId(node.hlcTs, node.id, exHlc, exId);
      if (cmp > 0) {
        const res = db
          .prepare(
            `
            UPDATE active_state
            SET kind = ?, content = ?, priority = ?, status = 'active', node_id = ?, hlc_ts = ?, updated_at_ms = ?
            WHERE branch = ? AND state_key = ?
          `
          )
          .run(
            node.kind,
            node.content,
            priority,
            node.id,
            node.hlcTs,
            node.createdAtMs,
            targetBranch,
            stateKey
          );
        changes += Number(res.changes);
        markBranchSuperseded(db, targetBranch, exId, node.id);
      } else if (cmp < 0 && exId !== node.id) {
        markBranchSuperseded(db, targetBranch, node.id, exId);
      }
    }
  } else if (node.kind === 'done') {
    if (node.key !== null && node.key.length > 0) {
      const candidateKeyA = `todo:${node.key}`;
      const candidateKeyB = node.key;
      const rows = db
        .prepare(
          'SELECT state_key, node_id, hlc_ts FROM active_state WHERE branch = ? AND (state_key = ? OR state_key = ?)'
        )
        .all(targetBranch, candidateKeyA, candidateKeyB) as Array<Record<string, unknown>>;

      if (rows.length > 0) {
        for (const row of rows) {
          const sk = rowString(row, 'state_key');
          const exHlc = rowString(row, 'hlc_ts');
          const exId = rowString(row, 'node_id');
          if (compareHlcAndId(node.hlcTs, node.id, exHlc, exId) >= 0) {
            const res = db
              .prepare(
                `
                UPDATE active_state
                SET status = 'done', node_id = ?, hlc_ts = ?, updated_at_ms = ?
                WHERE branch = ? AND state_key = ?
              `
              )
              .run(node.id, node.hlcTs, node.createdAtMs, targetBranch, sk);
            changes += Number(res.changes);
          }
        }
      } else {
        const res = db
          .prepare(
            `
            INSERT INTO active_state (branch, state_key, kind, content, priority, status, node_id, hlc_ts, updated_at_ms)
            VALUES (?, ?, 'todo', ?, 60, 'done', ?, ?, ?)
          `
          )
          .run(targetBranch, candidateKeyA, node.content, node.id, node.hlcTs, node.createdAtMs);
        changes += Number(res.changes);
      }
    } else {
      const rows = db
        .prepare(
          "SELECT state_key, node_id, hlc_ts FROM active_state WHERE branch = ? AND kind = 'todo' AND status = 'active' AND content = ?"
        )
        .all(targetBranch, node.content) as Array<Record<string, unknown>>;

      for (const row of rows) {
        const sk = rowString(row, 'state_key');
        const exHlc = rowString(row, 'hlc_ts');
        const exId = rowString(row, 'node_id');
        if (compareHlcAndId(node.hlcTs, node.id, exHlc, exId) >= 0) {
          const res = db
            .prepare(
              `
              UPDATE active_state
              SET status = 'done', node_id = ?, hlc_ts = ?, updated_at_ms = ?
              WHERE branch = ? AND state_key = ?
            `
            )
            .run(node.id, node.hlcTs, node.createdAtMs, targetBranch, sk);
          changes += Number(res.changes);
        }
      }
    }
  }

  // Per-branch explicit supersession (--supersedes <id|prefix|key>) — NEVER mutates other branches!
  if (supersedesRef && supersedesRef.trim().length > 0) {
    const ref = supersedesRef.trim();
    const targetIds = new Set<string>();

    // Match nodes created on targetBranch by ID/prefix/key
    const nodeMatches = db
      .prepare(
        `
        SELECT id FROM dag_nodes
        WHERE branch = ?
          AND id != ?
          AND (id = ? OR (length(?) >= 6 AND id LIKE ? || '%') OR key = ?)
      `
      )
      .all(targetBranch, node.id, ref, ref, ref, ref) as Array<Record<string, unknown>>;
    for (const r of nodeMatches) {
      const id = rowString(r, 'id');
      if (id) targetIds.add(id);
    }

    // Match active_state rows on targetBranch (including inherited rows from parent branches!)
    const activeRows = db
      .prepare(
        `
        SELECT state_key, node_id FROM active_state
        WHERE branch = ?
          AND node_id != ?
          AND status = 'active'
          AND (
            state_key = ?
            OR state_key IN ('goal:' || ?, 'rule:' || ?, 'todo:' || ?, 'deadend:' || ?, 'anchor:' || ?)
            OR node_id = ?
            OR (length(?) >= 6 AND node_id LIKE ? || '%')
          )
      `
      )
      .all(
        targetBranch,
        node.id,
        ref,
        ref,
        ref,
        ref,
        ref,
        ref,
        ref,
        ref,
        ref
      ) as Array<Record<string, unknown>>;

    for (const ar of activeRows) {
      const sk = rowString(ar, 'state_key');
      const oldNodeId = rowString(ar, 'node_id');
      if (oldNodeId) targetIds.add(oldNodeId);
      const upd = db
        .prepare("UPDATE active_state SET status = 'archived', updated_at_ms = ? WHERE branch = ? AND state_key = ?")
        .run(node.createdAtMs, targetBranch, sk);
      changes += Number(upd.changes);
    }

    for (const oldId of targetIds) {
      markBranchSuperseded(db, targetBranch, oldId, node.id);
    }
  }

  return changes;
}

export class MemlockDag {
  private lastMs = 0;
  private lastSeq = 0;

  constructor(private readonly store: MemlockStore) {
    this.syncClockFromStore();
  }

  private syncClockFromStore(): void {
    const row = this.store.db.prepare('SELECT MAX(hlc_ts) AS max_hlc FROM dag_nodes').get() as
      | Record<string, unknown>
      | undefined;
    const maxHlc = row ? rowNullableString(row, 'max_hlc') : null;
    if (maxHlc) {
      const parsed = parseHlcPrefix(maxHlc);
      if (parsed) {
        this.lastMs = parsed.ms;
        this.lastSeq = parsed.seq;
      }
    }
  }

  public computeNodeId(input: CanonicalNodeIdInput): string {
    return computeNodeId(input);
  }

  public nextHlcTs(toolTag: string = 'cli'): string {
    const nowMs = Date.now();
    if (nowMs > this.lastMs) {
      this.lastMs = nowMs;
      this.lastSeq = 0;
    } else {
      this.lastSeq += 1;
      if (this.lastSeq > 9999) {
        this.lastMs += 1;
        this.lastSeq = 0;
      }
    }
    const msStr = String(this.lastMs).padStart(13, '0');
    const seqStr = String(this.lastSeq).padStart(4, '0');
    return `${msStr}-${seqStr}-${sanitizeToolTag(toolTag)}`;
  }

  private isDescendant(candidateAncestorId: string, targetId: string): boolean {
    if (candidateAncestorId === targetId) return true;
    const visited = new Set<string>([candidateAncestorId]);
    const queue: string[] = [candidateAncestorId];
    let head = 0;
    const stmt = this.store.db.prepare('SELECT child_id FROM dag_edges WHERE parent_id = ?');

    while (head < queue.length) {
      const cur = queue[head++]!;
      const rows = stmt.all(cur) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const childId = rowString(row, 'child_id');
        if (!childId) continue;
        if (childId === targetId) return true;
        if (!visited.has(childId)) {
          visited.add(childId);
          queue.push(childId);
        }
      }
    }
    return false;
  }

  public append(input: DagNodeInput): DagNode {
    return this.store.withWriteTx(() => {
      const db = this.store.db;
      const branch = input.branch ?? 'main';
      const tool = input.tool ?? 'cli';
      const key = input.key ?? null;
      const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
      if (input.supersedes && input.supersedes.trim().length > 0) {
        metadata.supersedes = input.supersedes.trim();
      }
      const createdAtMs = input.createdAtMs ?? Date.now();

      let hlcTs: string;
      if (input.hlcTs) {
        hlcTs = input.hlcTs;
        const parsed = parseHlcPrefix(hlcTs);
        if (parsed && (parsed.ms > this.lastMs || (parsed.ms === this.lastMs && parsed.seq > this.lastSeq))) {
          this.lastMs = parsed.ms;
          this.lastSeq = parsed.seq;
        }
      } else {
        hlcTs = this.nextHlcTs(tool);
      }

      let parents: string[];
      if (input.parents !== undefined) {
        parents = Array.from(new Set(input.parents)).sort();
      } else {
        const headRow = db
          .prepare('SELECT head_id FROM branch_heads WHERE branch = ?')
          .get(branch) as Record<string, unknown> | undefined;
        const headId = headRow ? rowNullableString(headRow, 'head_id') : null;
        parents = headId ? [headId] : [];
      }

      const checkParentStmt = db.prepare('SELECT 1 FROM dag_nodes WHERE id = ?');
      for (const pid of parents) {
        const exists = checkParentStmt.get(pid);
        if (!exists) {
          throw new Error(`MEMLOCK_MISSING_PARENT: Parent node does not exist: ${pid}`);
        }
      }

      const id = computeNodeId({
        kind: input.kind,
        branch,
        tool,
        key,
        content: input.content,
        parents,
        hlcTs,
        metadata,
      });

      if (parents.includes(id)) {
        throw new Error(`MEMLOCK_CYCLE_DETECTED: Self-parent reference on node ${id}`);
      }

      const existingNode = db.prepare('SELECT 1 FROM dag_nodes WHERE id = ?').get(id);
      if (existingNode) {
        for (const pid of parents) {
          if (this.isDescendant(id, pid)) {
            throw new Error(`MEMLOCK_CYCLE_DETECTED: Adding parent ${pid} to ${id} creates a cycle`);
          }
        }
      }

      const insertRes = db
        .prepare(
          `
          INSERT OR IGNORE INTO dag_nodes
            (id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        )
        .run(
          id,
          input.kind,
          branch,
          tool,
          key,
          input.content,
          JSON.stringify(metadata),
          JSON.stringify(parents),
          hlcTs,
          createdAtMs
        );

      const inserted = Number(insertRes.changes) > 0;
      const persistedRow = db
        .prepare(
          `
          SELECT
            d.seq, d.id, d.kind, d.branch, d.tool, d.key, d.content,
            d.metadata_json, d.parents_json, d.hlc_ts, d.created_at_ms,
            bs.superseded_by AS effective_superseded_by
          FROM dag_nodes d
          LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = d.branch
          WHERE d.id = ?
        `
        )
        .get(id) as Record<string, unknown> | undefined;

      if (!persistedRow) {
        throw new Error(`MEMLOCK_PERSISTENCE_ERROR: Failed to read back node ${id}`);
      }
      const node = parseDagNodeRow(persistedRow);

      if (inserted) {
        const edgeStmt = db.prepare('INSERT OR IGNORE INTO dag_edges (parent_id, child_id) VALUES (?, ?)');
        for (const pid of parents) {
          edgeStmt.run(pid, id);
        }

        indexNodeInFts(db, node, this.store.isTrigramEnabled());

        db.prepare(
          `
          INSERT INTO branch_heads (branch, head_id, updated_at_ms)
          VALUES (?, ?, ?)
          ON CONFLICT(branch) DO UPDATE SET
            head_id = excluded.head_id,
            updated_at_ms = excluded.updated_at_ms
        `
        ).run(branch, id, createdAtMs);

        applyNodeActiveState(db, node, branch, input.supersedes);
      }

      return node;
    });
  }

  public createCheckpoint(label: string, branch = 'main', tool: SupportedTool = 'cli'): DagNode {
    return this.append({
      kind: 'checkpoint',
      content: label,
      branch,
      tool,
      key: label,
    });
  }

  public forkBranch(newBranch: string, fromRef?: string, tool: SupportedTool = 'cli'): DagNode {
    if (!newBranch || newBranch.trim().length === 0) {
      throw new Error('MEMLOCK_INVALID_BRANCH: Branch name must not be empty');
    }
    const existingBranch = this.getBranchHead(newBranch);
    if (existingBranch !== null) {
      throw new Error(`MEMLOCK_BRANCH_EXISTS: Branch already exists: ${newBranch}`);
    }

    let baseNode: DagNode | null = null;
    if (fromRef !== undefined) {
      baseNode = this.resolveRef(fromRef);
      if (!baseNode) {
        throw new Error(`MEMLOCK_REF_NOT_FOUND: Cannot resolve fork source: ${fromRef}`);
      }
    } else {
      const mainHead = this.getBranchHead('main');
      if (mainHead) {
        baseNode = this.getNode(mainHead);
      }
    }

    return this.store.withWriteTx(() => {
      if (baseNode) {
        const ancestors = this.getAncestors(baseNode.id);
        for (const anc of ancestors) {
          const supersedesRef =
            typeof anc.metadata.supersedes === 'string' ? anc.metadata.supersedes : undefined;
          applyNodeActiveState(this.store.db, anc, newBranch, supersedesRef);
        }
      }

      return this.append({
        kind: 'event',
        branch: newBranch,
        tool,
        parents: baseNode ? [baseNode.id] : [],
        content: `Forked branch ${newBranch}${baseNode ? ` from ${baseNode.id.slice(0, 8)}` : ''}`,
        metadata: {
          forkedFrom: baseNode ? baseNode.id : null,
          fromRef: fromRef ?? 'main',
        },
      });
    });
  }

  public mergeBranch(
    sourceBranch: string,
    targetBranch = 'main',
    tool: SupportedTool = 'cli'
  ): DagNode {
    if (sourceBranch === targetBranch) {
      throw new Error(`MEMLOCK_INVALID_MERGE: Cannot merge branch ${sourceBranch} into itself`);
    }
    const sourceHead = this.getBranchHead(sourceBranch);
    if (!sourceHead) {
      throw new Error(`MEMLOCK_BRANCH_NOT_FOUND: Source branch has no head: ${sourceBranch}`);
    }
    const targetHead = this.getBranchHead(targetBranch);
    const parents =
      targetHead && targetHead !== sourceHead ? [targetHead, sourceHead] : [sourceHead];

    return this.store.withWriteTx(() => {
      replayBranchActiveStateMerge(this.store.db, sourceBranch, targetBranch);

      return this.append({
        kind: 'checkpoint',
        branch: targetBranch,
        tool,
        parents,
        key: `merge:${sourceBranch}->${targetBranch}`,
        content: `Merge branch ${sourceBranch} into ${targetBranch}`,
        metadata: {
          sourceBranch,
          sourceHead,
          targetBranch,
          targetHead,
        },
      });
    });
  }

  public getBranchHead(branch: string): string | null {
    const row = this.store.db
      .prepare('SELECT head_id FROM branch_heads WHERE branch = ?')
      .get(branch) as Record<string, unknown> | undefined;
    return row ? rowNullableString(row, 'head_id') : null;
  }

  public listBranches(): Array<{ branch: string; headId: string; updatedAtMs: number }> {
    const rows = this.store.db
      .prepare('SELECT branch, head_id, updated_at_ms FROM branch_heads ORDER BY branch ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      branch: rowString(row, 'branch'),
      headId: rowString(row, 'head_id'),
      updatedAtMs: rowNumber(row, 'updated_at_ms'),
    }));
  }

  public getNode(idOrPrefix: string): DagNode | null {
    const trimmed = idOrPrefix.trim();
    if (trimmed.length === 0) return null;

    if (trimmed.length === 64) {
      const row = this.store.db
        .prepare(
          `
          SELECT
            d.seq, d.id, d.kind, d.branch, d.tool, d.key, d.content,
            d.metadata_json, d.parents_json, d.hlc_ts, d.created_at_ms,
            bs.superseded_by AS effective_superseded_by
          FROM dag_nodes d
          LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = d.branch
          WHERE d.id = ?
        `
        )
        .get(trimmed) as Record<string, unknown> | undefined;
      return row ? parseDagNodeRow(row) : null;
    }

    const rows = this.store.db
      .prepare(
        `
        SELECT
          d.seq, d.id, d.kind, d.branch, d.tool, d.key, d.content,
          d.metadata_json, d.parents_json, d.hlc_ts, d.created_at_ms,
          bs.superseded_by AS effective_superseded_by
        FROM dag_nodes d
        LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = d.branch
        WHERE d.id LIKE ? || '%'
        LIMIT 2
      `
      )
      .all(trimmed) as Array<Record<string, unknown>>;

    if (rows.length === 0) return null;
    if (rows.length > 1) {
      throw new Error(`MEMLOCK_AMBIGUOUS_PREFIX: Node ID prefix is ambiguous: ${trimmed}`);
    }
    return parseDagNodeRow(rows[0]!);
  }

  private resolveRef(ref: string): DagNode | null {
    const headId = this.getBranchHead(ref);
    if (headId) {
      return this.getNode(headId);
    }
    return this.getNode(ref);
  }

  private collectAncestorMap(
    rootNode: DagNode,
    maxCount?: number,
    includeSelf = false
  ): Map<string, DagNode> {
    const ancestors = new Map<string, DagNode>();
    const queue: string[] = includeSelf ? [rootNode.id] : [...rootNode.parents];
    let head = 0;
    const seen = new Set<string>(includeSelf ? [] : [rootNode.id]);

    const getParentEdges = this.store.db.prepare(
      'SELECT parent_id FROM dag_edges WHERE child_id = ?'
    );
    const getNodeById = this.store.db.prepare(
      `
      SELECT
        d.seq, d.id, d.kind, d.branch, d.tool, d.key, d.content,
        d.metadata_json, d.parents_json, d.hlc_ts, d.created_at_ms,
        bs.superseded_by AS effective_superseded_by
      FROM dag_nodes d
      LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = d.branch
      WHERE d.id = ?
    `
    );

    while (head < queue.length) {
      if (maxCount !== undefined && ancestors.size >= maxCount) break;
      const curId = queue[head++]!;
      if (seen.has(curId)) continue;
      seen.add(curId);

      const row = getNodeById.get(curId) as Record<string, unknown> | undefined;
      if (!row) continue;
      const node = parseDagNodeRow(row);
      ancestors.set(curId, node);

      const edgeRows = getParentEdges.all(curId) as Array<Record<string, unknown>>;
      for (const er of edgeRows) {
        const pid = rowString(er, 'parent_id');
        if (pid && !seen.has(pid)) {
          queue.push(pid);
        }
      }
    }

    return ancestors;
  }

  public getAncestors(id: string, limit?: number): DagNode[] {
    const target = this.getNode(id);
    if (!target) return [];
    const maxCount = limit !== undefined ? Math.max(0, Math.floor(limit)) : undefined;
    if (maxCount === 0) return [];

    const ancestorMap = this.collectAncestorMap(target, maxCount, true);
    if (ancestorMap.size === 0) return [];

    const inDegree = new Map<string, number>();
    const childrenMap = new Map<string, string[]>();

    for (const [nid] of ancestorMap) {
      inDegree.set(nid, 0);
      childrenMap.set(nid, []);
    }

    for (const [nid, node] of ancestorMap) {
      for (const pid of node.parents) {
        if (ancestorMap.has(pid)) {
          inDegree.set(nid, (inDegree.get(nid) ?? 0) + 1);
          childrenMap.get(pid)!.push(nid);
        }
      }
    }

    const cmpNodes = (a: DagNode, b: DagNode): number =>
      compareHlcAndId(a.hlcTs, a.id, b.hlcTs, b.id) || a.seq - b.seq;

    const ready: DagNode[] = [];
    for (const [nid, deg] of inDegree) {
      if (deg === 0) {
        ready.push(ancestorMap.get(nid)!);
      }
    }
    ready.sort(cmpNodes);

    const ordered: DagNode[] = [];
    let head = 0;
    while (head < ready.length) {
      const cur = ready[head++]!;
      ordered.push(cur);
      let added = false;
      for (const childId of childrenMap.get(cur.id) ?? []) {
        const nextDeg = (inDegree.get(childId) ?? 0) - 1;
        inDegree.set(childId, nextDeg);
        if (nextDeg === 0) {
          ready.push(ancestorMap.get(childId)!);
          added = true;
        }
      }
      if (added && head < ready.length - 1) {
        const tail = ready.slice(head);
        tail.sort(cmpNodes);
        for (let i = 0; i < tail.length; i++) {
          ready[head + i] = tail[i]!;
        }
      }
    }

    return ordered;
  }

  public diff(fromRef: string, toRef: string): DagDiff {
    const fromNode = this.resolveRef(fromRef);
    if (!fromNode) {
      throw new Error(`MEMLOCK_REF_NOT_FOUND: Cannot resolve ref: ${fromRef}`);
    }
    const toNode = this.resolveRef(toRef);
    if (!toNode) {
      throw new Error(`MEMLOCK_REF_NOT_FOUND: Cannot resolve ref: ${toRef}`);
    }

    const fromSet = this.collectAncestorMap(fromNode);
    fromSet.set(fromNode.id, fromNode);

    const toSet = this.collectAncestorMap(toNode);
    toSet.set(toNode.id, toNode);

    const onlyInFrom: DagNode[] = [];
    const onlyInTo: DagNode[] = [];
    const commonNodes: DagNode[] = [];

    for (const [id, node] of fromSet) {
      if (toSet.has(id)) {
        commonNodes.push(node);
      } else {
        onlyInFrom.push(node);
      }
    }
    for (const [id, node] of toSet) {
      if (!fromSet.has(id)) {
        onlyInTo.push(node);
      }
    }

    onlyInFrom.sort((a, b) => a.seq - b.seq);
    onlyInTo.sort((a, b) => a.seq - b.seq);
    commonNodes.sort((a, b) => a.seq - b.seq);

    return {
      fromBranchOrId: fromRef,
      toBranchOrId: toRef,
      onlyInFrom,
      onlyInTo,
      commonAncestors: commonNodes.map((n) => n.id),
    };
  }

  public timeline(branch?: string, limit = 50): DagNode[] {
    const clampedLimit = Math.max(1, Math.min(10_000, Math.floor(limit)));
    const branchFilter: SqlParam = branch ?? null;
    const rows = this.store.db
      .prepare(
        `
        SELECT * FROM (
          SELECT
            d.seq, d.id, d.kind, d.branch, d.tool, d.key, d.content,
            d.metadata_json, d.parents_json, d.hlc_ts, d.created_at_ms,
            bs.superseded_by AS effective_superseded_by
          FROM dag_nodes d
          LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = d.branch
          WHERE (? IS NULL OR d.branch = ?)
          ORDER BY d.seq DESC
          LIMIT ?
        )
        ORDER BY seq ASC
      `
      )
      .all(branchFilter, branchFilter, clampedLimit) as Array<Record<string, unknown>>;

    return rows.map(parseDagNodeRow);
  }

  public verifyIntegrity(): IntegrityReport {
    const db = this.store.db;
    const nodeRows = db
      .prepare('SELECT id, parents_json FROM dag_nodes')
      .all() as Array<Record<string, unknown>>;

    const n = nodeRows.length;
    const idToIdx = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      idToIdx.set(rowString(nodeRows[i]!, 'id'), i);
    }

    const inDegree = new Int32Array(n);
    const childrenByIdx: Array<number[] | undefined> = new Array(n);

    const edgeRows = db
      .prepare('SELECT parent_id, child_id FROM dag_edges')
      .all() as Array<Record<string, unknown>>;

    let missingEdges = 0;
    for (let i = 0; i < edgeRows.length; i++) {
      const er = edgeRows[i]!;
      const pIdx = idToIdx.get(rowString(er, 'parent_id'));
      const cIdx = idToIdx.get(rowString(er, 'child_id'));
      if (pIdx === undefined || cIdx === undefined) {
        missingEdges += 1;
      } else {
        inDegree[cIdx] = inDegree[cIdx]! + 1;
        const list = childrenByIdx[pIdx];
        if (list) list.push(cIdx);
        else childrenByIdx[pIdx] = [cIdx];
      }
    }

    for (let i = 0; i < n; i++) {
      const rawParents = rowString(nodeRows[i]!, 'parents_json', '[]');
      if (rawParents === '[]') continue;

      if (
        rawParents.length === 68 &&
        rawParents.charCodeAt(0) === 91 &&
        rawParents.charCodeAt(1) === 34 &&
        rawParents.charCodeAt(66) === 34 &&
        rawParents.charCodeAt(67) === 93
      ) {
        const pid = rawParents.slice(2, 66);
        const pIdx = idToIdx.get(pid);
        if (pIdx === undefined) {
          missingEdges += 1;
        } else {
          const list = childrenByIdx[pIdx];
          if (!list || !list.includes(i)) {
            missingEdges += 1;
          }
        }
        continue;
      }

      let parents: string[] = [];
      try {
        const parsed = JSON.parse(rawParents) as unknown;
        if (Array.isArray(parsed)) {
          parents = parsed.filter((p): p is string => typeof p === 'string');
        }
      } catch {
        missingEdges += 1;
      }
      for (const pid of parents) {
        const pIdx = idToIdx.get(pid);
        if (pIdx === undefined) {
          missingEdges += 1;
        } else {
          const list = childrenByIdx[pIdx];
          if (!list || !list.includes(i)) {
            missingEdges += 1;
          }
        }
      }
    }

    const queue = new Int32Array(n);
    let tail = 0;
    for (let i = 0; i < n; i++) {
      if (inDegree[i] === 0) queue[tail++] = i;
    }
    let head = 0;
    let visited = 0;
    while (head < tail) {
      const cur = queue[head++]!;
      visited += 1;
      const children = childrenByIdx[cur];
      if (children) {
        for (let k = 0; k < children.length; k++) {
          const child = children[k]!;
          const nextDeg = inDegree[child]! - 1;
          inDegree[child] = nextDeg;
          if (nextDeg === 0) queue[tail++] = child;
        }
      }
    }
    const cycleDetected = visited < n;

    const headRows = db.prepare('SELECT head_id FROM branch_heads').all() as Array<
      Record<string, unknown>
    >;
    let brokenBranchHeads = 0;
    for (const hr of headRows) {
      if (!idToIdx.has(rowString(hr, 'head_id'))) {
        brokenBranchHeads += 1;
      }
    }

    let ftsDriftCount = 0;
    const ftsRows = db.prepare('SELECT node_id FROM memories_fts').all() as Array<
      Record<string, unknown>
    >;
    const ftsSeen = new Uint8Array(n);
    let ftsMatched = 0;
    for (let i = 0; i < ftsRows.length; i++) {
      const idx = idToIdx.get(rowString(ftsRows[i]!, 'node_id'));
      if (idx === undefined || ftsSeen[idx] === 1) {
        ftsDriftCount += 1;
      } else {
        ftsSeen[idx] = 1;
        ftsMatched += 1;
      }
    }
    ftsDriftCount += n - ftsMatched;

    if (this.store.isTrigramEnabled()) {
      const triRows = db.prepare('SELECT node_id FROM memories_trigram').all() as Array<
        Record<string, unknown>
      >;
      const triSeen = new Uint8Array(n);
      let triMatched = 0;
      for (let i = 0; i < triRows.length; i++) {
        const idx = idToIdx.get(rowString(triRows[i]!, 'node_id'));
        if (idx === undefined || triSeen[idx] === 1) {
          ftsDriftCount += 1;
        } else {
          triSeen[idx] = 1;
          triMatched += 1;
        }
      }
      ftsDriftCount += n - triMatched;
    }

    return {
      ok: !cycleDetected && missingEdges === 0 && brokenBranchHeads === 0 && ftsDriftCount === 0,
      nodeCount: n,
      cycleDetected,
      missingEdges,
      brokenBranchHeads,
      ftsDriftCount,
    };
  }
}
