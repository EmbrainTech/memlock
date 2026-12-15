import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

type SqlParam = string | number | bigint | Uint8Array | null;
import {
  MemlockStore,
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

const NEGATION_RE = /\b(NEVER|FORBIDDEN|MUST\s+NOT|DO\s+NOT|PROHIBITED)\b|禁止|严禁|绝不|不得/i;

export interface CanonicalNodeIdInput {
  kind: NodeKind;
  branch: string;
  tool: SupportedTool;
  key: string | null;
  content: string;
  parents: string[];
  hlcTs: string;
}

export function computeNodeId(input: CanonicalNodeIdInput): string {
  const sortedParents = Array.from(new Set(input.parents)).sort();
  const canonical = JSON.stringify({
    branch: input.branch,
    content: input.content,
    hlcTs: input.hlcTs,
    key: input.key,
    kind: input.kind,
    parents: sortedParents,
    tool: input.tool,
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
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

export function applyNodeActiveState(db: DatabaseSync, node: DagNode): number {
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
        ? `goal:${node.key ?? node.branch}`
        : node.key
          ? `${node.kind}:${node.key}`
          : `${node.kind}:${node.id}`;
    const priority = defaultPriorityForNode(node.kind, node.content);

    const existing = db
      .prepare('SELECT node_id, hlc_ts FROM active_state WHERE state_key = ?')
      .get(stateKey) as Record<string, unknown> | undefined;

    if (!existing) {
      const res = db
        .prepare(
          `
          INSERT INTO active_state (state_key, kind, content, priority, status, node_id, hlc_ts, updated_at_ms)
          VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
        `
        )
        .run(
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
      if (compareHlcAndId(node.hlcTs, node.id, exHlc, exId) > 0) {
        const res = db
          .prepare(
            `
            UPDATE active_state
            SET kind = ?, content = ?, priority = ?, status = 'active', node_id = ?, hlc_ts = ?, updated_at_ms = ?
            WHERE state_key = ?
          `
          )
          .run(
            node.kind,
            node.content,
            priority,
            node.id,
            node.hlcTs,
            node.createdAtMs,
            stateKey
          );
        changes += Number(res.changes);
      }
    }
  } else if (node.kind === 'done') {
    if (node.key !== null && node.key.length > 0) {
      const candidateKeyA = `todo:${node.key}`;
      const candidateKeyB = node.key;
      const rows = db
        .prepare(
          'SELECT state_key, node_id, hlc_ts FROM active_state WHERE state_key = ? OR state_key = ?'
        )
        .all(candidateKeyA, candidateKeyB) as Array<Record<string, unknown>>;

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
                WHERE state_key = ?
              `
              )
              .run(node.id, node.hlcTs, node.createdAtMs, sk);
            changes += Number(res.changes);
          }
        }
      } else {
        const res = db
          .prepare(
            `
            INSERT INTO active_state (state_key, kind, content, priority, status, node_id, hlc_ts, updated_at_ms)
            VALUES (?, 'todo', ?, 60, 'done', ?, ?, ?)
          `
          )
          .run(candidateKeyA, node.content, node.id, node.hlcTs, node.createdAtMs);
        changes += Number(res.changes);
      }
    } else {
      const rows = db
        .prepare(
          "SELECT state_key, node_id, hlc_ts FROM active_state WHERE kind = 'todo' AND status = 'active' AND content = ?"
        )
        .all(node.content) as Array<Record<string, unknown>>;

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
              WHERE state_key = ?
            `
            )
            .run(node.id, node.hlcTs, node.createdAtMs, sk);
          changes += Number(res.changes);
        }
      }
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
    const stmt = this.store.db.prepare('SELECT child_id FROM dag_edges WHERE parent_id = ?');

    while (queue.length > 0) {
      const cur = queue.shift()!;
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
      const metadata = input.metadata ?? {};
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
          'SELECT seq, id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms FROM dag_nodes WHERE id = ?'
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

        db.prepare(
          'INSERT INTO memories_fts (node_id, kind, branch, content, key_text) VALUES (?, ?, ?, ?, ?)'
        ).run(id, node.kind, node.branch, node.content, node.key ?? '');

        db.prepare(
          `
          INSERT INTO branch_heads (branch, head_id, updated_at_ms)
          VALUES (?, ?, ?)
          ON CONFLICT(branch) DO UPDATE SET
            head_id = excluded.head_id,
            updated_at_ms = excluded.updated_at_ms
        `
        ).run(branch, id, createdAtMs);

        applyNodeActiveState(db, node);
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
          'SELECT seq, id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms FROM dag_nodes WHERE id = ?'
        )
        .get(trimmed) as Record<string, unknown> | undefined;
      return row ? parseDagNodeRow(row) : null;
    }

    const rows = this.store.db
      .prepare(
        "SELECT seq, id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms FROM dag_nodes WHERE id LIKE ? || '%' LIMIT 2"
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
    const seen = new Set<string>(includeSelf ? [] : [rootNode.id]);

    const getParentEdges = this.store.db.prepare(
      'SELECT parent_id FROM dag_edges WHERE child_id = ?'
    );
    const getNodeById = this.store.db.prepare(
      'SELECT seq, id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms FROM dag_nodes WHERE id = ?'
    );

    while (queue.length > 0) {
      if (maxCount !== undefined && ancestors.size >= maxCount) break;
      const curId = queue.shift()!;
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

    // Kahn's topological sort over induced subgraph so children always come after parents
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

    const ready: DagNode[] = [];
    for (const [nid, deg] of inDegree) {
      if (deg === 0) {
        ready.push(ancestorMap.get(nid)!);
      }
    }
    ready.sort((a, b) => compareHlcAndId(a.hlcTs, a.id, b.hlcTs, b.id) || a.seq - b.seq);

    const ordered: DagNode[] = [];
    while (ready.length > 0) {
      const cur = ready.shift()!;
      ordered.push(cur);
      for (const childId of childrenMap.get(cur.id) ?? []) {
        const nextDeg = (inDegree.get(childId) ?? 0) - 1;
        inDegree.set(childId, nextDeg);
        if (nextDeg === 0) {
          ready.push(ancestorMap.get(childId)!);
          ready.sort((a, b) => compareHlcAndId(a.hlcTs, a.id, b.hlcTs, b.id) || a.seq - b.seq);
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
          SELECT seq, id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms
          FROM dag_nodes
          WHERE (? IS NULL OR branch = ?)
          ORDER BY seq DESC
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
    const nodeIds = new Set<string>();
    for (const row of nodeRows) {
      nodeIds.add(rowString(row, 'id'));
    }

    const edgeRows = db
      .prepare('SELECT parent_id, child_id FROM dag_edges')
      .all() as Array<Record<string, unknown>>;
    const edgeSet = new Set<string>();
    const inDegree = new Map<string, number>();
    const childrenMap = new Map<string, string[]>();

    for (const id of nodeIds) {
      inDegree.set(id, 0);
      childrenMap.set(id, []);
    }

    let missingEdges = 0;
    for (const er of edgeRows) {
      const p = rowString(er, 'parent_id');
      const c = rowString(er, 'child_id');
      edgeSet.add(`${p}=>${c}`);
      if (!nodeIds.has(p) || !nodeIds.has(c)) {
        missingEdges += 1;
      } else {
        inDegree.set(c, (inDegree.get(c) ?? 0) + 1);
        childrenMap.get(p)!.push(c);
      }
    }

    for (const row of nodeRows) {
      const id = rowString(row, 'id');
      let parents: string[] = [];
      try {
        const parsed = JSON.parse(rowString(row, 'parents_json', '[]')) as unknown;
        if (Array.isArray(parsed)) {
          parents = parsed.filter((p): p is string => typeof p === 'string');
        }
      } catch {
        missingEdges += 1;
      }
      for (const pid of parents) {
        if (!nodeIds.has(pid) || !edgeSet.has(`${pid}=>${id}`)) {
          missingEdges += 1;
        }
      }
    }

    // Kahn's topological cycle detection
    const queue: string[] = [];
    for (const [id, deg] of inDegree) {
      if (deg === 0) queue.push(id);
    }
    let visited = 0;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      visited += 1;
      for (const child of childrenMap.get(cur) ?? []) {
        const nextDeg = (inDegree.get(child) ?? 0) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) queue.push(child);
      }
    }
    const cycleDetected = visited < nodeIds.size;

    const headRows = db.prepare('SELECT head_id FROM branch_heads').all() as Array<
      Record<string, unknown>
    >;
    let brokenBranchHeads = 0;
    for (const hr of headRows) {
      if (!nodeIds.has(rowString(hr, 'head_id'))) {
        brokenBranchHeads += 1;
      }
    }

    const ftsDriftRow = db
      .prepare(
        `
        SELECT
          (SELECT COUNT(*) FROM dag_nodes d WHERE NOT EXISTS (SELECT 1 FROM memories_fts f WHERE f.node_id = d.id))
          +
          (SELECT COUNT(*) FROM memories_fts f WHERE NOT EXISTS (SELECT 1 FROM dag_nodes d WHERE d.id = f.node_id))
          AS drift
      `
      )
      .get() as Record<string, unknown> | undefined;
    const ftsDriftCount = ftsDriftRow ? rowNumber(ftsDriftRow, 'drift') : 0;

    return {
      ok: !cycleDetected && missingEdges === 0 && brokenBranchHeads === 0 && ftsDriftCount === 0,
      nodeCount: nodeIds.size,
      cycleDetected,
      missingEdges,
      brokenBranchHeads,
      ftsDriftCount,
    };
  }
}
