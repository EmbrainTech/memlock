import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MemlockDag,
  applyNodeActiveState,
  compareHlcAndId,
  computeNodeId,
  markBranchSuperseded,
  replayBranchActiveStateMerge,
} from './dag.js';
import {
  MemlockStore,
  indexNodeInFts,
  parseDagNodeRow,
  rowNumber,
  rowString,
} from './store.js';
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

export interface ExportSyncOptions {
  maxNodes?: number;
}

export function exportSyncManifest(
  store: MemlockStore,
  tool: SupportedTool = 'cli',
  sinceSeq = 0,
  options?: ExportSyncOptions
): SyncManifest {
  const maxNodes = options?.maxNodes !== undefined ? Math.max(1, Math.floor(options.maxNodes)) : null;

  // Export all nodes unbounded unless explicit maxNodes is requested (no silent 100k truncation!)
  let nodes: DagNode[];
  let truncated = false;
  if (maxNodes !== null) {
    const fetched = store.listNodes({ sinceSeq, limit: maxNodes + 1 });
    if (fetched.length > maxNodes) {
      truncated = true;
      nodes = fetched.slice(0, maxNodes);
    } else {
      nodes = fetched;
    }
  } else {
    nodes = store.listNodes({ sinceSeq, limit: null });
  }

  const exportedIdSet = new Set(nodes.map((n) => n.id));
  const branchRows = store.db
    .prepare('SELECT branch, head_id FROM branch_heads ORDER BY branch ASC')
    .all() as Array<Record<string, unknown>>;

  const branchHeads: Record<string, string> = {};
  for (const row of branchRows) {
    const branch = rowString(row, 'branch');
    const headId = rowString(row, 'head_id');
    if (!branch || !headId) continue;
    // When truncated, only emit branch heads present in this manifest so import stays restorable
    if (truncated && !exportedIdSet.has(headId)) continue;
    branchHeads[branch] = headId;
  }

  const allActiveStates = store.listActiveState({ status: 'all' });
  const activeStates = truncated
    ? allActiveStates.filter((a) => exportedIdSet.has(a.nodeId))
    : allActiveStates;

  const allSuperseded = store.listBranchSuperseded();
  const branchSuperseded = truncated
    ? allSuperseded.filter((s) => exportedIdSet.has(s.nodeId) && exportedIdSet.has(s.supersededBy))
    : allSuperseded;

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
    ...(truncated ? { truncated: true } : {}),
    nodes,
    branchHeads,
    activeStates,
    branchSuperseded,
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

  const cmp = (a: DagNode, b: DagNode): number => compareHlcAndId(a.hlcTs, a.id, b.hlcTs, b.id);
  const ready: DagNode[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) {
      ready.push(byId.get(id)!);
    }
  }
  ready.sort(cmp);

  const ordered: DagNode[] = [];
  let head = 0;
  while (head < ready.length) {
    const cur = ready[head++]!;
    ordered.push(cur);
    let added = false;
    for (const cid of childrenMap.get(cur.id) ?? []) {
      const nextDeg = (inDegree.get(cid) ?? 0) - 1;
      inDegree.set(cid, nextDeg);
      if (nextDeg === 0) {
        ready.push(byId.get(cid)!);
        added = true;
      }
    }
    if (added && head < ready.length - 1) {
      const tail = ready.slice(head);
      tail.sort(cmp);
      for (let i = 0; i < tail.length; i++) {
        ready[head + i] = tail[i]!;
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
  let head = 0;
  const stmt = store.db.prepare('SELECT parent_id FROM dag_edges WHERE child_id = ?');

  while (head < queue.length) {
    const cur = queue[head++]!;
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
    throw new Error(
      `MEMLOCK_UNSUPPORTED_MANIFEST: Unsupported manifest version ${String(manifest.version)}`
    );
  }

  const ordered = topologicalSortManifestNodes(manifest.nodes);

  // Enforce cryptographic SHA-256 content-address verification (including canonical metadata!)
  for (const node of ordered) {
    const parents = Array.from(new Set(node.parents)).sort();
    const expectedId = computeNodeId({
      kind: node.kind,
      branch: node.branch,
      tool: node.tool,
      key: node.key ?? null,
      content: node.content,
      parents,
      hlcTs: node.hlcTs,
      metadata: node.metadata ?? {},
    });
    if (expectedId !== node.id) {
      throw new Error(
        `MEMLOCK_SYNC_HASH_MISMATCH: Node ${node.id} failed SHA-256 integrity verification (expected ${expectedId})`
      );
    }
  }

  return store.withWriteTx(() => {
    const db = store.db;
    const dag = new MemlockDag(store);
    let insertedNodes = 0;
    let skippedDuplicates = 0;
    let updatedBranches = 0;
    let updatedActiveStates = 0;

    const checkNodeStmt = db.prepare('SELECT 1 FROM dag_nodes WHERE id = ?');
    const insertNodeStmt = db.prepare(`
      INSERT OR IGNORE INTO dag_nodes
        (id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEdgeStmt = db.prepare(
      'INSERT OR IGNORE INTO dag_edges (parent_id, child_id) VALUES (?, ?)'
    );
    const selectNodeStmt = db.prepare(
      'SELECT seq, id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms, superseded_by FROM dag_nodes WHERE id = ?'
    );

    const trigramEnabled = store.isTrigramEnabled();

    for (const node of ordered) {
      const parents = Array.from(new Set(node.parents)).sort();
      if (parents.includes(node.id)) {
        throw new Error(`MEMLOCK_SYNC_CYCLE_ERROR: Self-parent detected on node ${node.id}`);
      }
      for (const pid of parents) {
        if (!checkNodeStmt.get(pid)) {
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
      indexNodeInFts(db, node, trigramEnabled);

      const persistedRow = selectNodeStmt.get(node.id) as Record<string, unknown> | undefined;
      if (persistedRow) {
        const persistedNode = parseDagNodeRow(persistedRow);

        // Replay fork inheritance when a fork event node is synced into an empty/target DB
        if (
          persistedNode.kind === 'event' &&
          typeof persistedNode.metadata.forkedFrom === 'string' &&
          persistedNode.metadata.forkedFrom.length > 0
        ) {
          const ancestors = dag.getAncestors(persistedNode.metadata.forkedFrom);
          for (const anc of ancestors) {
            const ancSup =
              typeof anc.metadata.supersedes === 'string' ? anc.metadata.supersedes : undefined;
            updatedActiveStates += applyNodeActiveState(db, anc, persistedNode.branch, ancSup);
          }
        }

        // Replay branch merge LWW state when a merge checkpoint node is synced
        if (
          persistedNode.kind === 'checkpoint' &&
          typeof persistedNode.metadata.sourceBranch === 'string' &&
          typeof persistedNode.metadata.targetBranch === 'string'
        ) {
          updatedActiveStates += replayBranchActiveStateMerge(
            db,
            persistedNode.metadata.sourceBranch,
            persistedNode.metadata.targetBranch
          );
        }

        const supersedesRef =
          typeof persistedNode.metadata.supersedes === 'string'
            ? persistedNode.metadata.supersedes
            : undefined;
        updatedActiveStates += applyNodeActiveState(
          db,
          persistedNode,
          persistedNode.branch,
          supersedesRef
        );
      }
    }

    // Reconcile verified branch-scoped active_state snapshots (preserves archives, merges, forks)
    if (Array.isArray(manifest.activeStates) && manifest.activeStates.length > 0) {
      const selectState = db.prepare(
        'SELECT node_id, hlc_ts, status, updated_at_ms FROM active_state WHERE branch = ? AND state_key = ?'
      );
      const insertState = db.prepare(`
        INSERT INTO active_state (branch, state_key, kind, content, priority, status, node_id, hlc_ts, updated_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const updateState = db.prepare(`
        UPDATE active_state
        SET kind = ?, content = ?, priority = ?, status = ?, node_id = ?, hlc_ts = ?, updated_at_ms = ?
        WHERE branch = ? AND state_key = ?
      `);

      for (const rec of manifest.activeStates) {
        if (!checkNodeStmt.get(rec.nodeId)) {
          throw new Error(
            `MEMLOCK_SYNC_MISSING_STATE_NODE: Active state "${rec.stateKey}" references unknown node ${rec.nodeId}`
          );
        }
        const branch = rec.branch || 'main';
        const existing = selectState.get(branch, rec.stateKey) as Record<string, unknown> | undefined;
        if (!existing) {
          const r = insertState.run(
            branch,
            rec.stateKey,
            rec.kind,
            rec.content,
            rec.priority,
            rec.status,
            rec.nodeId,
            rec.hlcTs,
            rec.updatedAtMs
          );
          updatedActiveStates += Number(r.changes);
        } else {
          const exHlc = rowString(existing, 'hlc_ts');
          const exId = rowString(existing, 'node_id');
          const exStatus = rowString(existing, 'status');
          const exUpdated = rowNumber(existing, 'updated_at_ms', 0);
          const cmp = compareHlcAndId(rec.hlcTs, rec.nodeId, exHlc, exId);
          if (
            cmp > 0 ||
            (cmp === 0 &&
              rec.status !== exStatus &&
              (rec.status === 'archived' || rec.status === 'done') &&
              rec.updatedAtMs >= exUpdated)
          ) {
            const r = updateState.run(
              rec.kind,
              rec.content,
              rec.priority,
              rec.status,
              rec.nodeId,
              rec.hlcTs,
              rec.updatedAtMs,
              branch,
              rec.stateKey
            );
            updatedActiveStates += Number(r.changes);
          }
        }
      }
    }

    // Reconcile verified per-branch supersession tombstones
    if (Array.isArray(manifest.branchSuperseded) && manifest.branchSuperseded.length > 0) {
      for (const sup of manifest.branchSuperseded) {
        if (!checkNodeStmt.get(sup.nodeId) || !checkNodeStmt.get(sup.supersededBy)) {
          throw new Error(
            `MEMLOCK_SYNC_MISSING_STATE_NODE: branchSuperseded references unknown node(s): ${sup.nodeId} -> ${sup.supersededBy}`
          );
        }
        markBranchSuperseded(db, sup.branch || 'main', sup.nodeId, sup.supersededBy);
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
      const incomingRow = selectNodeHlcStmt.get(incomingHeadId) as
        | Record<string, unknown>
        | undefined;
      if (!incomingRow) {
        throw new Error(
          `MEMLOCK_SYNC_MISSING_HEAD: Head node ${incomingHeadId} for branch ${branch} not found`
        );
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
