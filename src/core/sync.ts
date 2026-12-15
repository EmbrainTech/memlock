import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { applyNodeActiveState, compareHlcAndId } from './dag.js';
import { MemlockStore, parseDagNodeRow, rowNumber, rowString } from './store.js';
import type { DagNode, SupportedTool, SyncApplyResult, SyncManifest } from './types.js';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function syncSleepMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function isRetryableFsError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

export function exportSyncManifest(
  store: MemlockStore,
  tool: SupportedTool = 'cli',
  sinceSeq = 0
): SyncManifest {
  const nodes = store.listNodes({ sinceSeq, limit: 100_000 });
  const branchRows = store.db
    .prepare('SELECT branch, head_id FROM branch_heads ORDER BY branch ASC')
    .all() as Array<Record<string, unknown>>;

  const branchHeads: Record<string, string> = {};
  for (const row of branchRows) {
    const branch = rowString(row, 'branch');
    const headId = rowString(row, 'head_id');
    if (branch && headId) {
      branchHeads[branch] = headId;
    }
  }

  let cursorSeq = sinceSeq;
  if (nodes.length > 0) {
    cursorSeq = nodes[nodes.length - 1]!.seq;
  } else {
    const maxRow = store.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM dag_nodes')
      .get() as Record<string, unknown> | undefined;
    cursorSeq = maxRow ? rowNumber(maxRow, 'max_seq', sinceSeq) : sinceSeq;
  }

  return {
    version: 1,
    exportedAtMs: Date.now(),
    sourceTool: tool,
    cursorSeq,
    nodes,
    branchHeads,
  };
}

export function writeManifestAtomic(manifestPath: string, manifest: SyncManifest): void {
  mkdirSync(dirname(manifestPath), { recursive: true });
  const tmpPath = `${manifestPath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const payload = JSON.stringify(manifest, null, 2) + '\n';

  try {
    writeFileSync(tmpPath, payload, 'utf8');
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        renameSync(tmpPath, manifestPath);
        return;
      } catch (err) {
        if (isRetryableFsError(err) && attempt < maxAttempts - 1) {
          syncSleepMs(15 * (1 << attempt));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup ENOENT
    }
    throw err;
  }
}

export function readSyncManifest(manifestPath: string): SyncManifest {
  const raw = readFileSync(manifestPath, 'utf8');
  const parsed = JSON.parse(raw) as unknown;
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    (parsed as { version?: unknown }).version !== 1 ||
    !Array.isArray((parsed as { nodes?: unknown }).nodes)
  ) {
    throw new Error(`MEMLOCK_INVALID_MANIFEST: Invalid sync manifest format at ${manifestPath}`);
  }
  return parsed as SyncManifest;
}

function topologicalSortManifestNodes(nodes: DagNode[]): DagNode[] {
  const byId = new Map<string, DagNode>();
  for (const node of nodes) {
    if (!byId.has(node.id)) {
      byId.set(node.id, node);
    }
  }

  const inDegree = new Map<string, number>();
  const childrenMap = new Map<string, string[]>();
  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    childrenMap.set(id, []);
  }

  for (const [id, node] of byId) {
    const uniqueParents = Array.from(new Set(node.parents));
    for (const pid of uniqueParents) {
      if (pid === id) {
        throw new Error(`MEMLOCK_SYNC_CYCLE_ERROR: Self-parent detected on node ${id}`);
      }
      if (byId.has(pid)) {
        inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
        childrenMap.get(pid)!.push(id);
      }
    }
  }

  const ready: DagNode[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) {
      ready.push(byId.get(id)!);
    }
  }
  ready.sort((a, b) => compareHlcAndId(a.hlcTs, a.id, b.hlcTs, b.id));

  const ordered: DagNode[] = [];
  while (ready.length > 0) {
    const cur = ready.shift()!;
    ordered.push(cur);
    for (const cid of childrenMap.get(cur.id) ?? []) {
      const nextDeg = (inDegree.get(cid) ?? 0) - 1;
      inDegree.set(cid, nextDeg);
      if (nextDeg === 0) {
        ready.push(byId.get(cid)!);
        ready.sort((a, b) => compareHlcAndId(a.hlcTs, a.id, b.hlcTs, b.id));
      }
    }
  }

  if (ordered.length < byId.size) {
    throw new Error('MEMLOCK_SYNC_CYCLE_ERROR: Cycle detected in sync manifest nodes');
  }
  return ordered;
}

function isAncestorInDb(store: MemlockStore, ancestorId: string, nodeId: string): boolean {
  if (ancestorId === nodeId) return true;
  const visited = new Set<string>([nodeId]);
  const queue: string[] = [nodeId];
  const stmt = store.db.prepare('SELECT parent_id FROM dag_edges WHERE child_id = ?');

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const rows = stmt.all(cur) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const pid = rowString(row, 'parent_id');
      if (!pid) continue;
      if (pid === ancestorId) return true;
      if (!visited.has(pid)) {
        visited.add(pid);
        queue.push(pid);
      }
    }
  }
  return false;
}

export function applySyncManifest(
  store: MemlockStore,
  manifest: SyncManifest
): SyncApplyResult {
  if (manifest.version !== 1) {
    throw new Error(`MEMLOCK_UNSUPPORTED_MANIFEST: Unsupported manifest version ${String(manifest.version)}`);
  }

  const ordered = topologicalSortManifestNodes(manifest.nodes);

  return store.withWriteTx(() => {
    const db = store.db;
    let insertedNodes = 0;
    let skippedDuplicates = 0;
    let updatedBranches = 0;
    let updatedActiveStates = 0;

    const checkParentStmt = db.prepare('SELECT 1 FROM dag_nodes WHERE id = ?');
    const insertNodeStmt = db.prepare(`
      INSERT OR IGNORE INTO dag_nodes
        (id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEdgeStmt = db.prepare(
      'INSERT OR IGNORE INTO dag_edges (parent_id, child_id) VALUES (?, ?)'
    );
    const insertFtsStmt = db.prepare(
      'INSERT INTO memories_fts (node_id, kind, branch, content, key_text) VALUES (?, ?, ?, ?, ?)'
    );
    const selectNodeStmt = db.prepare(
      'SELECT seq, id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms FROM dag_nodes WHERE id = ?'
    );

    for (const node of ordered) {
      const parents = Array.from(new Set(node.parents)).sort();
      if (parents.includes(node.id)) {
        throw new Error(`MEMLOCK_SYNC_CYCLE_ERROR: Self-parent detected on node ${node.id}`);
      }
      for (const pid of parents) {
        if (!checkParentStmt.get(pid)) {
          throw new Error(`MEMLOCK_SYNC_MISSING_PARENT: Missing parent ${pid} for node ${node.id}`);
        }
      }

      const res = insertNodeStmt.run(
        node.id,
        node.kind,
        node.branch,
        node.tool,
        node.key,
        node.content,
        JSON.stringify(node.metadata ?? {}),
        JSON.stringify(parents),
        node.hlcTs,
        node.createdAtMs
      );

      if (Number(res.changes) === 0) {
        skippedDuplicates += 1;
        continue;
      }

      insertedNodes += 1;
      for (const pid of parents) {
        insertEdgeStmt.run(pid, node.id);
      }
      insertFtsStmt.run(node.id, node.kind, node.branch, node.content, node.key ?? '');

      const persistedRow = selectNodeStmt.get(node.id) as Record<string, unknown> | undefined;
      if (persistedRow) {
        const persistedNode = parseDagNodeRow(persistedRow);
        updatedActiveStates += applyNodeActiveState(db, persistedNode);
      }
    }

    const selectHeadStmt = db.prepare('SELECT head_id FROM branch_heads WHERE branch = ?');
    const selectNodeHlcStmt = db.prepare('SELECT hlc_ts, created_at_ms FROM dag_nodes WHERE id = ?');
    const upsertHeadStmt = db.prepare(`
      INSERT INTO branch_heads (branch, head_id, updated_at_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(branch) DO UPDATE SET
        head_id = excluded.head_id,
        updated_at_ms = excluded.updated_at_ms
    `);

    for (const [branch, incomingHeadId] of Object.entries(manifest.branchHeads ?? {})) {
      const incomingRow = selectNodeHlcStmt.get(incomingHeadId) as Record<string, unknown> | undefined;
      if (!incomingRow) {
        throw new Error(`MEMLOCK_SYNC_MISSING_HEAD: Head node ${incomingHeadId} for branch ${branch} not found`);
      }
      const incomingHlc = rowString(incomingRow, 'hlc_ts');
      const incomingMs = rowNumber(incomingRow, 'created_at_ms', Date.now());

      const existingHeadRow = selectHeadStmt.get(branch) as Record<string, unknown> | undefined;
      if (!existingHeadRow) {
        upsertHeadStmt.run(branch, incomingHeadId, incomingMs);
        updatedBranches += 1;
        continue;
      }

      const existingHeadId = rowString(existingHeadRow, 'head_id');
      if (existingHeadId === incomingHeadId) continue;

      if (isAncestorInDb(store, existingHeadId, incomingHeadId)) {
        upsertHeadStmt.run(branch, incomingHeadId, incomingMs);
        updatedBranches += 1;
      } else if (!isAncestorInDb(store, incomingHeadId, existingHeadId)) {
        const existingRow = selectNodeHlcStmt.get(existingHeadId) as
          | Record<string, unknown>
          | undefined;
        const existingHlc = existingRow ? rowString(existingRow, 'hlc_ts') : '';
        if (compareHlcAndId(incomingHlc, incomingHeadId, existingHlc, existingHeadId) > 0) {
          upsertHeadStmt.run(branch, incomingHeadId, incomingMs);
          updatedBranches += 1;
        }
      }
    }

    const maxSeqRow = db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM dag_nodes')
      .get() as Record<string, unknown> | undefined;
    const maxSeq = maxSeqRow ? rowNumber(maxSeqRow, 'max_seq', 0) : 0;
    const nextCursor = Math.max(store.getSyncCursor(), manifest.cursorSeq ?? 0, maxSeq);
    store.setSyncCursor(nextCursor);

    return {
      insertedNodes,
      skippedDuplicates,
      updatedBranches,
      updatedActiveStates,
      cursorSeq: nextCursor,
    };
  });
}
