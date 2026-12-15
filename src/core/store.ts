import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildSynonymFtsQueries } from './synonyms.js';
import type {
  ActiveStateRecord,
  DagNode,
  NodeKind,
  RecallMatch,
  RecallMatchMode,
  RecallOptions,
  RecallResult,
  SupportedTool,
} from './types.js';

type SqlParam = string | number | bigint | Uint8Array | null;
type PreparedStmt = ReturnType<DatabaseSync['prepare']>;

export interface SanitizedFtsQuery {
  ftsQuery: string;
  ftsAndQuery: string;
  phraseQuery: string;
  safeTokens: string[];
  literalTerms: string[];
  trigramTerms: string[];
  shortLiteralTerms: string[];
  cjkBigrams: string[];
  cjkChars: string[];
  hasCodePunctuation: boolean;
  hasNonAscii: boolean;
  hasCjk: boolean;
}

export interface StoreStats {
  nodeCount: number;
  activeCount: number;
  branchCount: number;
  journalMode: string;
  fts5Available: boolean;
  trigramAvailable: boolean;
  syncCursor: number;
}

export interface BranchSupersededRecord {
  branch: string;
  nodeId: string;
  supersededBy: string;
}

const FTS5_OPERATORS = new Set(['AND', 'OR', 'NOT', 'NEAR']);
const CODE_PUNCT_RE = /(?:[+./:()[\]*#@$=?&|!<>~%^'"\\]|(?:^|\s)-|-(?:\s|$)|--)/;
const NON_ASCII_RE = /[^\x00-\x7F]/;
const CJK_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const CJK_RUN_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+/g;
const TOKEN_EXTRACT_RE = /[\p{L}\p{N}_]+/gu;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function syncSleepMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function isBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const errcode = (err as { errcode?: unknown }).errcode;
  if (errcode === 5 || errcode === 6) return true;
  const msg = err.message.toUpperCase();
  return msg.includes('SQLITE_BUSY') || msg.includes('DATABASE IS LOCKED') || msg.includes('BUSY');
}

export function rowString(row: Record<string, unknown>, key: string, fallback = ''): string {
  const val = row[key];
  return typeof val === 'string' ? val : fallback;
}

export function rowNullableString(row: Record<string, unknown>, key: string): string | null {
  const val = row[key];
  return typeof val === 'string' ? val : null;
}

export function rowNumber(row: Record<string, unknown>, key: string, fallback = 0): number {
  const val = row[key];
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return Number(val);
  return fallback;
}

export function extractCjkBigrams(text: string): string {
  const runs = text.match(CJK_RUN_RE);
  if (!runs || runs.length === 0) return '';
  const out = new Set<string>();
  for (const run of runs) {
    if (run.length === 1) {
      out.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        out.add(run.slice(i, i + 2));
      }
    }
  }
  return Array.from(out).join(' ');
}

export function extractNormTokens(text: string): string {
  const rawTokens = text.match(/[A-Za-z0-9_]+/g);
  if (!rawTokens || rawTokens.length === 0) return '';
  const out = new Set<string>();
  for (const tok of rawTokens) {
    const lower = tok.toLowerCase();
    if (lower.length > 0) out.add(lower);
    for (const seg of tok.split('_')) {
      if (seg.length === 0) continue;
      const camel = seg
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
      for (const part of camel.split(' ')) {
        const norm = part.toLowerCase();
        if (norm.length > 0) out.add(norm);
      }
    }
  }
  return Array.from(out).join(' ');
}

export function indexNodeInFts(
  db: DatabaseSync,
  node: Pick<DagNode, 'id' | 'kind' | 'branch' | 'content' | 'key'>,
  trigramAvailable = true
): void {
  const keyText = node.key ?? '';
  const combined = keyText.length > 0 ? `${node.content} ${keyText}` : node.content;
  const cjkBigrams = extractCjkBigrams(combined);
  const normTokens = extractNormTokens(combined);

  db.prepare(
    'INSERT INTO memories_fts (node_id, kind, branch, content, key_text, cjk_bigrams, norm_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(node.id, node.kind, node.branch, node.content, keyText, cjkBigrams, normTokens);

  if (trigramAvailable) {
    db.prepare(
      'INSERT INTO memories_trigram (node_id, kind, branch, content, key_text) VALUES (?, ?, ?, ?, ?)'
    ).run(node.id, node.kind, node.branch, node.content, keyText);
  }
}

export function parseDagNodeRow(row: Record<string, unknown>): DagNode {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(rowString(row, 'metadata_json', '{}')) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    metadata = {};
  }

  let parents: string[] = [];
  try {
    const parsed = JSON.parse(rowString(row, 'parents_json', '[]')) as unknown;
    if (Array.isArray(parsed)) {
      parents = parsed.filter((p): p is string => typeof p === 'string');
    }
  } catch {
    parents = [];
  }

  const supersededBy =
    rowNullableString(row, 'effective_superseded_by') ?? rowNullableString(row, 'superseded_by');

  return {
    seq: rowNumber(row, 'seq'),
    id: rowString(row, 'id'),
    kind: rowString(row, 'kind') as NodeKind,
    branch: rowString(row, 'branch', 'main'),
    tool: rowString(row, 'tool', 'cli') as SupportedTool,
    key: rowNullableString(row, 'key'),
    content: rowString(row, 'content'),
    metadata,
    parents,
    hlcTs: rowString(row, 'hlc_ts'),
    createdAtMs: rowNumber(row, 'created_at_ms'),
    ...(supersededBy !== null ? { supersededBy } : {}),
  };
}

function makeLiteralSnippet(content: string, terms: string[]): string {
  if (content.length <= 140) return content;
  const lower = content.toLowerCase();
  let firstIdx = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t.toLowerCase());
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }
  if (firstIdx === -1) {
    return content.slice(0, 137) + '...';
  }
  const start = Math.max(0, firstIdx - 40);
  const end = Math.min(content.length, firstIdx + 100);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < content.length ? '...' : '';
  return `${prefix}${content.slice(start, end)}${suffix}`;
}

function escapeFtsQuote(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

export class MemlockStore {
  public readonly dbPath: string;
  private readonly database: DatabaseSync;
  private closed = false;
  private txDepth = 0;
  private trigramEnabled = false;

  private stmtFts: PreparedStmt | null = null;
  private stmtHasInherited: PreparedStmt | null = null;
  private stmtGetMeta: PreparedStmt | null = null;
  private stmtSetMeta: PreparedStmt | null = null;
  private readonly stmtFtsCodeCache = new Map<number, PreparedStmt>();
  private readonly stmtTrigramCache = new Map<number, PreparedStmt>();
  private readonly stmtLiteralCache = new Map<number, PreparedStmt>();

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    this.database = new DatabaseSync(dbPath);
    try {
      this.configurePragmas();
      this.migrateSchemaWithRetry();
    } catch (err) {
      try {
        this.database.close();
      } catch {
        // ignore handle cleanup error
      }
      throw err;
    }
  }

  public get db(): DatabaseSync {
    return this.database;
  }

  public getDb(): DatabaseSync {
    return this.database;
  }

  public isTrigramEnabled(): boolean {
    return this.trigramEnabled;
  }

  public isClosed(): boolean {
    return this.closed;
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.stmtFts = null;
      this.stmtHasInherited = null;
      this.stmtGetMeta = null;
      this.stmtSetMeta = null;
      this.stmtFtsCodeCache.clear();
      this.stmtTrigramCache.clear();
      this.stmtLiteralCache.clear();
      this.database.close();
    }
  }

  private configurePragmas(): void {
    this.database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
    `);
    if (this.dbPath !== ':memory:') {
      const maxAttempts = 12;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        try {
          const modeRow = this.database.prepare('PRAGMA journal_mode;').get() as
            | Record<string, unknown>
            | undefined;
          const currentMode = modeRow ? rowString(modeRow, 'journal_mode', '').toLowerCase() : '';
          if (currentMode === 'wal') {
            return;
          }
          this.database.exec('PRAGMA journal_mode = WAL;');
          return;
        } catch (err) {
          if (isBusyError(err) && attempt < maxAttempts - 1) {
            const baseMs = Math.min(350, 20 * (1 << Math.min(attempt, 5)));
            const jitterMs = (attempt * 7 + (Date.now() % 11)) % 15;
            syncSleepMs(baseMs + jitterMs);
            continue;
          }
          throw err;
        }
      }
    }
  }

  private migrateSchemaWithRetry(): void {
    const maxAttempts = 12;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        this.migrateSchemaAtomic();
        return;
      } catch (err) {
        if (isBusyError(err) && attempt < maxAttempts - 1) {
          const baseMs = Math.min(350, 20 * (1 << Math.min(attempt, 5)));
          const jitterMs = (attempt * 7 + (Date.now() % 11)) % 15;
          syncSleepMs(baseMs + jitterMs);
          continue;
        }
        throw err;
      }
    }
  }

  private getTableColumns(tableName: string): Set<string> {
    const rows = this.database
      .prepare(`PRAGMA table_info(${tableName})`)
      .all() as Array<Record<string, unknown>>;
    const cols = new Set<string>();
    for (const r of rows) {
      const name = rowString(r, 'name');
      if (name) cols.add(name);
    }
    return cols;
  }

  private tableExists(tableName: string): boolean {
    const row = this.database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName);
    return Boolean(row);
  }

  private migrateSchemaAtomic(): void {
    // Fast-path check: if already at schema_version = '3', verify trigram flag without write lock
    if (this.tableExists('meta')) {
      const verRow = this.database
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as Record<string, unknown> | undefined;
      if (verRow && rowString(verRow, 'value') === '3') {
        this.trigramEnabled = this.tableExists('memories_trigram');
        return;
      }
    }

    // Wrap entire schema creation, v1->v3 migration, index backfill, and superseded backfill atomically
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS dag_nodes (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL CHECK (kind IN ('goal','rule','todo','done','deadend','decision','anchor','checkpoint','event')),
          branch TEXT NOT NULL DEFAULT 'main',
          tool TEXT NOT NULL DEFAULT 'cli',
          key TEXT,
          content TEXT NOT NULL,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          parents_json TEXT NOT NULL DEFAULT '[]',
          hlc_ts TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          superseded_by TEXT DEFAULT NULL
        );

        CREATE TABLE IF NOT EXISTS dag_edges (
          parent_id TEXT NOT NULL,
          child_id TEXT NOT NULL,
          PRIMARY KEY (parent_id, child_id),
          FOREIGN KEY (parent_id) REFERENCES dag_nodes(id) ON DELETE CASCADE,
          FOREIGN KEY (child_id) REFERENCES dag_nodes(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS branch_heads (
          branch TEXT PRIMARY KEY,
          head_id TEXT NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          FOREIGN KEY (head_id) REFERENCES dag_nodes(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS branch_superseded (
          branch TEXT NOT NULL,
          node_id TEXT NOT NULL,
          superseded_by TEXT NOT NULL,
          PRIMARY KEY (branch, node_id)
        );
      `);

      const nodeCols = this.getTableColumns('dag_nodes');
      if (!nodeCols.has('superseded_by')) {
        this.database.exec('ALTER TABLE dag_nodes ADD COLUMN superseded_by TEXT DEFAULT NULL;');
      }

      if (!this.tableExists('active_state')) {
        this.database.exec(`
          CREATE TABLE active_state (
            branch TEXT NOT NULL DEFAULT 'main',
            state_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            content TEXT NOT NULL,
            priority INTEGER NOT NULL DEFAULT 50,
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','done','archived')),
            node_id TEXT NOT NULL,
            hlc_ts TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (branch, state_key)
          );
        `);
      } else {
        const activeCols = this.getTableColumns('active_state');
        if (!activeCols.has('branch')) {
          this.database.exec(`
            CREATE TABLE active_state_v2 (
              branch TEXT NOT NULL DEFAULT 'main',
              state_key TEXT NOT NULL,
              kind TEXT NOT NULL,
              content TEXT NOT NULL,
              priority INTEGER NOT NULL DEFAULT 50,
              status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','done','archived')),
              node_id TEXT NOT NULL,
              hlc_ts TEXT NOT NULL,
              updated_at_ms INTEGER NOT NULL,
              PRIMARY KEY (branch, state_key)
            );
            INSERT OR REPLACE INTO active_state_v2
              (branch, state_key, kind, content, priority, status, node_id, hlc_ts, updated_at_ms)
            SELECT
              COALESCE(d.branch, 'main'),
              a.state_key,
              a.kind,
              a.content,
              a.priority,
              a.status,
              a.node_id,
              a.hlc_ts,
              a.updated_at_ms
            FROM active_state a
            LEFT JOIN dag_nodes d ON d.id = a.node_id;
            DROP TABLE active_state;
            ALTER TABLE active_state_v2 RENAME TO active_state;
          `);
        }
      }

      let needFtsBackfill = false;
      if (!this.tableExists('memories_fts')) {
        this.database.exec(`
          CREATE VIRTUAL TABLE memories_fts USING fts5(
            node_id UNINDEXED,
            kind UNINDEXED,
            branch UNINDEXED,
            content,
            key_text,
            cjk_bigrams,
            norm_tokens,
            tokenize = 'porter unicode61'
          );
        `);
        needFtsBackfill = true;
      } else {
        const ftsCols = this.getTableColumns('memories_fts');
        if (!ftsCols.has('cjk_bigrams') || !ftsCols.has('norm_tokens')) {
          this.database.exec(`
            DROP TABLE memories_fts;
            CREATE VIRTUAL TABLE memories_fts USING fts5(
              node_id UNINDEXED,
              kind UNINDEXED,
              branch UNINDEXED,
              content,
              key_text,
              cjk_bigrams,
              norm_tokens,
              tokenize = 'porter unicode61'
            );
          `);
          needFtsBackfill = true;
        }
      }

      let needTrigramBackfill = false;
      try {
        if (!this.tableExists('memories_trigram')) {
          this.database.exec(`
            CREATE VIRTUAL TABLE memories_trigram USING fts5(
              node_id UNINDEXED,
              kind UNINDEXED,
              branch UNINDEXED,
              content,
              key_text,
              tokenize = 'trigram'
            );
          `);
          needTrigramBackfill = true;
        }
        this.trigramEnabled = true;
      } catch {
        this.trigramEnabled = false;
      }

      const existingNodes = this.database
        .prepare('SELECT id, kind, branch, key, content, hlc_ts, superseded_by FROM dag_nodes ORDER BY seq ASC')
        .all() as Array<Record<string, unknown>>;

      if (existingNodes.length > 0) {
        if (needFtsBackfill || (needTrigramBackfill && this.trigramEnabled)) {
          const insFts = this.database.prepare(
            'INSERT INTO memories_fts (node_id, kind, branch, content, key_text, cjk_bigrams, norm_tokens) VALUES (?, ?, ?, ?, ?, ?, ?)'
          );
          const insTri = this.trigramEnabled
            ? this.database.prepare(
                'INSERT INTO memories_trigram (node_id, kind, branch, content, key_text) VALUES (?, ?, ?, ?, ?)'
              )
            : null;
          for (const r of existingNodes) {
            const id = rowString(r, 'id');
            const kind = rowString(r, 'kind');
            const branch = rowString(r, 'branch', 'main');
            const keyText = rowNullableString(r, 'key') ?? '';
            const content = rowString(r, 'content');
            const combined = keyText.length > 0 ? `${content} ${keyText}` : content;
            if (needFtsBackfill) {
              insFts.run(
                id,
                kind,
                branch,
                content,
                keyText,
                extractCjkBigrams(combined),
                extractNormTokens(combined)
              );
            }
            if (needTrigramBackfill && insTri) {
              insTri.run(id, kind, branch, content, keyText);
            }
          }
        }

        // Backfill per-branch superseded rules atomically for migrated v1/v2 databases
        const insSup = this.database.prepare(
          'INSERT OR IGNORE INTO branch_superseded (branch, node_id, superseded_by) VALUES (?, ?, ?)'
        );
        for (const r of existingNodes) {
          const supBy = rowNullableString(r, 'superseded_by');
          if (supBy) {
            insSup.run(rowString(r, 'branch', 'main'), rowString(r, 'id'), supBy);
          }
        }

        const activeRows = this.database
          .prepare('SELECT branch, state_key, kind, node_id, hlc_ts FROM active_state')
          .all() as Array<Record<string, unknown>>;
        const winnerByBranchState = new Map<string, { nodeId: string; hlcTs: string }>();
        for (const ar of activeRows) {
          const b = rowString(ar, 'branch', 'main');
          const sk = rowString(ar, 'state_key');
          winnerByBranchState.set(`${b}\0${sk}`, {
            nodeId: rowString(ar, 'node_id'),
            hlcTs: rowString(ar, 'hlc_ts'),
          });
        }

        for (const r of existingNodes) {
          const kind = rowString(r, 'kind');
          if (
            kind !== 'goal' &&
            kind !== 'rule' &&
            kind !== 'todo' &&
            kind !== 'deadend' &&
            kind !== 'anchor'
          ) {
            continue;
          }
          const branch = rowString(r, 'branch', 'main');
          const key = rowNullableString(r, 'key');
          const id = rowString(r, 'id');
          const hlcTs = rowString(r, 'hlc_ts');
          const stateKey =
            kind === 'goal' ? `goal:${key ?? branch}` : key ? `${kind}:${key}` : `${kind}:${id}`;
          const winner = winnerByBranchState.get(`${branch}\0${stateKey}`);
          if (
            winner &&
            winner.nodeId !== id &&
            (hlcTs < winner.hlcTs || (hlcTs === winner.hlcTs && id < winner.nodeId))
          ) {
            insSup.run(branch, id, winner.nodeId);
          }
        }
      }

      this.database.exec(`
        CREATE INDEX IF NOT EXISTS idx_dag_nodes_branch_seq ON dag_nodes(branch, seq);
        CREATE INDEX IF NOT EXISTS idx_dag_nodes_kind ON dag_nodes(kind);
        CREATE INDEX IF NOT EXISTS idx_dag_nodes_superseded_by ON dag_nodes(superseded_by);
        CREATE INDEX IF NOT EXISTS idx_branch_superseded_node ON branch_superseded(node_id);
        CREATE INDEX IF NOT EXISTS idx_active_state_branch_status_prio ON active_state(branch, status, priority DESC, updated_at_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_active_state_status_prio ON active_state(status, priority DESC, updated_at_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_active_state_node_id ON active_state(node_id);
        CREATE INDEX IF NOT EXISTS idx_dag_edges_child_id ON dag_edges(child_id);
      `);

      this.database
        .prepare(
          `INSERT INTO meta (key, value) VALUES ('schema_version', '3') ON CONFLICT(key) DO UPDATE SET value = '3'`
        )
        .run();
      this.database.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('sync_cursor', '0')`).run();
      this.database.exec('COMMIT;');
    } catch (err) {
      try {
        this.database.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  public withWriteTx<T>(fn: () => T): T {
    if (this.closed) {
      throw new Error('MemlockStore is closed');
    }

    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`;
      this.database.exec(`SAVEPOINT ${sp};`);
      this.txDepth += 1;
      try {
        const result = fn();
        this.database.exec(`RELEASE SAVEPOINT ${sp};`);
        return result;
      } catch (err) {
        try {
          this.database.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    const maxRetries = 6;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      let began = false;
      try {
        this.database.exec('BEGIN IMMEDIATE;');
        began = true;
        this.txDepth = 1;
        const result = fn();
        this.database.exec('COMMIT;');
        this.txDepth = 0;
        return result;
      } catch (err) {
        this.txDepth = 0;
        if (began) {
          try {
            this.database.exec('ROLLBACK;');
          } catch {
            // ignore rollback errors
          }
        }
        if (isBusyError(err) && attempt < maxRetries - 1) {
          const baseMs = 8 * (1 << attempt);
          const jitterMs = (attempt * 7 + (Date.now() % 11)) % 15;
          syncSleepMs(baseMs + jitterMs);
          continue;
        }
        throw err;
      }
    }

    throw new Error('Failed to acquire SQLite write transaction after retries');
  }

  public sanitizeFtsQuery(raw: string): SanitizedFtsQuery {
    const trimmed = raw.trim();
    const literalTerms = trimmed.length === 0 ? [] : trimmed.split(/\s+/).filter((t) => t.length > 0);
    const hasCodePunctuation = CODE_PUNCT_RE.test(trimmed);
    const hasNonAscii = NON_ASCII_RE.test(trimmed);
    const hasCjk = CJK_CHAR_RE.test(trimmed);

    const extracted = trimmed.match(TOKEN_EXTRACT_RE) ?? [];
    const safeTokens: string[] = [];
    for (const tok of extracted) {
      if (FTS5_OPERATORS.has(tok)) continue;
      if (!safeTokens.includes(tok)) {
        safeTokens.push(tok);
      }
    }

    const trigramTerms: string[] = [];
    const shortLiteralTerms: string[] = [];
    for (const term of literalTerms) {
      if (term.length >= 3) {
        trigramTerms.push(term);
      } else {
        shortLiteralTerms.push(term);
      }
    }

    const cjkBigramsStr = extractCjkBigrams(trimmed);
    const cjkBigrams = cjkBigramsStr.length > 0 ? cjkBigramsStr.split(' ') : [];
    const cjkCharSet = new Set<string>();
    for (const ch of trimmed) {
      if (CJK_CHAR_RE.test(ch)) {
        cjkCharSet.add(ch);
      }
    }
    const cjkChars = Array.from(cjkCharSet);

    const ftsQuery =
      safeTokens.length === 0
        ? ''
        : safeTokens.length === 1
          ? escapeFtsQuote(safeTokens[0]!)
          : safeTokens.map(escapeFtsQuote).join(' OR ');

    const ftsAndQuery =
      safeTokens.length === 0
        ? ''
        : safeTokens.length === 1
          ? escapeFtsQuote(safeTokens[0]!)
          : safeTokens.map(escapeFtsQuote).join(' ');

    const phraseQuery = safeTokens.length >= 2 ? escapeFtsQuote(safeTokens.join(' ')) : '';

    return {
      ftsQuery,
      ftsAndQuery,
      phraseQuery,
      safeTokens,
      literalTerms,
      trigramTerms,
      shortLiteralTerms,
      cjkBigrams,
      cjkChars,
      hasCodePunctuation,
      hasNonAscii,
      hasCjk,
    };
  }

  private hasCrossBranchInheritance(branch: string | null): boolean {
    if (!branch) return false;
    if (!this.stmtHasInherited) {
      this.stmtHasInherited = this.database.prepare(
        `
        SELECT 1
        FROM active_state a
        JOIN dag_nodes d ON d.id = a.node_id
        WHERE a.branch = ? AND d.branch != ?
        LIMIT 1
      `
      );
    }
    return Boolean(this.stmtHasInherited.get(branch, branch));
  }

  private getTrigramStatement(extraLiteralCount: number): PreparedStmt {
    const cached = this.stmtTrigramCache.get(extraLiteralCount);
    if (cached) return cached;

    const clauses: string[] = [];
    for (let i = 0; i < extraLiteralCount; i++) {
      clauses.push("(instr(lower(d.content), lower(?)) > 0 OR instr(lower(COALESCE(d.key, '')), lower(?)) > 0)");
    }
    const extraSql = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : '';

    const sql = `
      SELECT
        d.seq,
        d.id,
        d.kind,
        d.branch,
        d.tool,
        d.key,
        d.content,
        d.hlc_ts,
        d.created_at_ms,
        bs.superseded_by AS effective_superseded_by,
        bm25(memories_trigram) AS bm25_score
      FROM memories_trigram
      JOIN dag_nodes d ON d.id = memories_trigram.node_id
      LEFT JOIN active_state a ON a.node_id = d.id AND a.branch = COALESCE(?, d.branch)
      LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = COALESCE(?, d.branch)
      WHERE memories_trigram MATCH ?
        AND (? = 1 OR a.status IS NULL OR a.status != 'archived')
        AND (? = 1 OR bs.superseded_by IS NULL)
        AND (? IS NULL OR d.branch = ? OR a.node_id IS NOT NULL)
        AND (? IS NULL OR d.kind = ?)
        ${extraSql}
      ORDER BY bm25_score ASC, d.seq DESC
      LIMIT ?
    `;

    const stmt = this.database.prepare(sql);
    this.stmtTrigramCache.set(extraLiteralCount, stmt);
    return stmt;
  }

  private getFtsCodeStatement(termCount: number): PreparedStmt {
    const cached = this.stmtFtsCodeCache.get(termCount);
    if (cached) return cached;

    const clauses: string[] = [];
    for (let i = 0; i < termCount; i++) {
      clauses.push("(instr(lower(d.content), lower(?)) > 0 OR instr(lower(COALESCE(d.key, '')), lower(?)) > 0)");
    }

    const sql = `
      SELECT
        d.seq,
        d.id,
        d.kind,
        d.branch,
        d.tool,
        d.key,
        d.content,
        d.hlc_ts,
        d.created_at_ms,
        bs.superseded_by AS effective_superseded_by,
        memories_fts.rank AS bm25_score
      FROM memories_fts
      JOIN dag_nodes d ON d.id = memories_fts.node_id
      LEFT JOIN active_state a ON a.node_id = d.id AND a.branch = COALESCE(?, d.branch)
      LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = COALESCE(?, d.branch)
      WHERE memories_fts MATCH ?
        AND (? = 1 OR a.status IS NULL OR a.status != 'archived')
        AND (? = 1 OR bs.superseded_by IS NULL)
        AND (? IS NULL OR d.branch = ? OR a.node_id IS NOT NULL)
        AND (? IS NULL OR d.kind = ?)
        AND ${clauses.join(' AND ')}
      ORDER BY memories_fts.rank ASC, d.seq DESC
      LIMIT ?
    `;

    const stmt = this.database.prepare(sql);
    this.stmtFtsCodeCache.set(termCount, stmt);
    return stmt;
  }

  private getLiteralStatement(termCount: number): PreparedStmt {
    const cached = this.stmtLiteralCache.get(termCount);
    if (cached) return cached;

    const clauses: string[] = [];
    for (let i = 0; i < termCount; i++) {
      clauses.push("(instr(lower(d.content), lower(?)) > 0 OR instr(lower(COALESCE(d.key, '')), lower(?)) > 0)");
    }

    const sql = `
      SELECT
        d.seq,
        d.id,
        d.kind,
        d.branch,
        d.tool,
        d.key,
        d.content,
        d.hlc_ts,
        d.created_at_ms,
        bs.superseded_by AS effective_superseded_by
      FROM dag_nodes d
      LEFT JOIN active_state a ON a.node_id = d.id AND a.branch = COALESCE(?, d.branch)
      LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = COALESCE(?, d.branch)
      WHERE (? = 1 OR a.status IS NULL OR a.status != 'archived')
        AND (? = 1 OR bs.superseded_by IS NULL)
        AND (? IS NULL OR d.branch = ? OR a.node_id IS NOT NULL)
        AND (? IS NULL OR d.kind = ?)
        AND ${clauses.join(' AND ')}
      ORDER BY d.seq DESC
      LIMIT ?
    `;

    const stmt = this.database.prepare(sql);
    this.stmtLiteralCache.set(termCount, stmt);
    return stmt;
  }

  private getFtsStatement(): PreparedStmt {
    if (!this.stmtFts) {
      this.stmtFts = this.database.prepare(`
        SELECT
          d.seq,
          d.id,
          d.kind,
          d.branch,
          d.tool,
          d.key,
          d.content,
          d.hlc_ts,
          d.created_at_ms,
          bs.superseded_by AS effective_superseded_by,
          f.rank AS bm25_score
        FROM (
          SELECT node_id, rank
          FROM memories_fts
          WHERE memories_fts MATCH ?
            AND (? IS NULL OR branch = ?)
            AND (? IS NULL OR kind = ?)
          ORDER BY rank
          LIMIT ?
        ) f
        JOIN dag_nodes d ON d.id = f.node_id
        LEFT JOIN active_state a ON a.node_id = d.id AND a.branch = COALESCE(?, d.branch)
        LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = COALESCE(?, d.branch)
        WHERE (? = 1 OR a.status IS NULL OR a.status != 'archived')
          AND (? = 1 OR bs.superseded_by IS NULL)
          AND (? IS NULL OR d.branch = ? OR a.node_id IS NOT NULL)
        ORDER BY f.rank ASC, d.seq DESC
        LIMIT ?
      `);
    }
    return this.stmtFts;
  }

  public recall(opts: RecallOptions): RecallResult {
    const t0 = performance.now();
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 10)));
    const includeArchivedFlag = opts.includeArchived ? 1 : 0;
    const includeSupersededFlag = opts.includeSuperseded ? 1 : 0;
    const branchFilter: SqlParam = opts.branch ?? null;
    const kindFilter: SqlParam = opts.kind ?? null;
    const inheritedFork = this.hasCrossBranchInheritance(opts.branch ?? null);
    const ftsBranchFilter: SqlParam = inheritedFork ? null : branchFilter;
    const sanitized = this.sanitizeFtsQuery(opts.query);

    const byId = new Map<string, RecallMatch>();

    const recordMatch = (
      row: Record<string, unknown>,
      score: number,
      matchMode: RecallMatchMode,
      snippetOverride?: string
    ): void => {
      const id = rowString(row, 'id');
      if (!id) return;
      const existing = byId.get(id);
      if (existing) {
        if (score > existing.score) {
          existing.score = Number(score.toFixed(6));
          existing.matchMode = matchMode;
        }
        return;
      }
      const content = rowString(row, 'content');
      const supersededBy = rowNullableString(row, 'effective_superseded_by');
      byId.set(id, {
        id,
        seq: rowNumber(row, 'seq'),
        kind: rowString(row, 'kind') as NodeKind,
        branch: rowString(row, 'branch', 'main'),
        tool: rowString(row, 'tool', 'cli') as SupportedTool,
        key: rowNullableString(row, 'key'),
        content,
        snippet:
          snippetOverride ??
          makeLiteralSnippet(content, sanitized.literalTerms),
        score: Number(score.toFixed(6)),
        matchMode,
        createdAtMs: rowNumber(row, 'created_at_ms'),
        hlcTs: rowString(row, 'hlc_ts'),
        superseded: supersededBy !== null,
        ...(supersededBy !== null ? { supersededBy } : {}),
      });
    };

    const runFts = (
      queryText: string,
      mode: RecallMatchMode,
      scoreOffset: number,
      fetchLimit = limit
    ): Array<Record<string, unknown>> => {
      if (queryText.length === 0) return [];
      try {
        const stmt = this.getFtsStatement();
        const candidateLimit = Math.min(2000, Math.max(fetchLimit * 8, inheritedFork ? 200 : 80));
        const rows = stmt.all(
          queryText,
          ftsBranchFilter,
          ftsBranchFilter,
          kindFilter,
          kindFilter,
          candidateLimit,
          branchFilter,
          branchFilter,
          includeArchivedFlag,
          includeSupersededFlag,
          branchFilter,
          branchFilter,
          fetchLimit
        ) as Array<Record<string, unknown>>;

        for (const row of rows) {
          const rawBm25 = rowNumber(row, 'bm25_score', 0);
          const content = rowString(row, 'content');
          recordMatch(
            row,
            scoreOffset - rawBm25,
            mode,
            makeLiteralSnippet(content, sanitized.safeTokens)
          );
        }
        return rows;
      } catch {
        return [];
      }
    };

    const runTrigram = (
      triTerms: readonly string[],
      extraTerms: readonly string[],
      scoreBase: number,
      fetchLimit = limit
    ): boolean => {
      if (!this.trigramEnabled || triTerms.length === 0) return false;
      const triQuery = triTerms.slice(0, 10).map(escapeFtsQuote).join(' ');
      const extras = extraTerms.slice(0, 8);
      const params: SqlParam[] = [
        branchFilter,
        branchFilter,
        triQuery,
        includeArchivedFlag,
        includeSupersededFlag,
        branchFilter,
        branchFilter,
        kindFilter,
        kindFilter,
      ];
      for (const ex of extras) {
        params.push(ex, ex);
      }
      params.push(fetchLimit);

      try {
        const rows = this.getTrigramStatement(extras.length).all(...params) as Array<
          Record<string, unknown>
        >;
        for (const row of rows) {
          const rawBm25 = rowNumber(row, 'bm25_score', 0);
          const content = rowString(row, 'content');
          const keyVal = rowNullableString(row, 'key');
          let exactBonus = 0;
          for (const term of sanitized.literalTerms) {
            if (content.includes(term) || (keyVal !== null && keyVal.includes(term))) {
              exactBonus += 10;
            }
          }
          recordMatch(
            row,
            scoreBase + exactBonus - rawBm25,
            'fts5-trigram',
            makeLiteralSnippet(content, sanitized.literalTerms)
          );
        }
        return rows.length > 0;
      } catch {
        return false;
      }
    };

    const runCjkBigramSearch = (): void => {
      if (sanitized.cjkBigrams.length === 0) return;
      const asciiTokens = sanitized.safeTokens.filter((t) => !CJK_CHAR_RE.test(t));
      const asciiPart = asciiTokens.map(escapeFtsQuote).join(' ');

      if (sanitized.cjkBigrams.length <= 16) {
        const andCjk = `cjk_bigrams:(${sanitized.cjkBigrams.map(escapeFtsQuote).join(' ')})`;
        const combinedAnd = asciiPart.length > 0 ? `${andCjk} ${asciiPart}` : andCjk;
        runFts(combinedAnd, 'fts5-cjk-bigram', 360, limit);
      }

      if (byId.size < limit) {
        const orCjk = `cjk_bigrams:(${sanitized.cjkBigrams.slice(0, 24).map(escapeFtsQuote).join(' OR ')})`;
        const combinedOr = asciiPart.length > 0 ? `${orCjk} ${asciiPart}` : orCjk;
        try {
          const fetchCap = Math.min(200, limit * 5);
          const rows = this.getFtsStatement().all(
            combinedOr,
            ftsBranchFilter,
            ftsBranchFilter,
            kindFilter,
            kindFilter,
            Math.min(2000, Math.max(fetchCap * 4, 160)),
            branchFilter,
            branchFilter,
            includeArchivedFlag,
            includeSupersededFlag,
            branchFilter,
            branchFilter,
            fetchCap
          ) as Array<Record<string, unknown>>;

          const totalCjkChars = sanitized.cjkChars.length;
          for (const row of rows) {
            const content = rowString(row, 'content');
            const keyVal = rowNullableString(row, 'key') ?? '';
            const haystack = `${content} ${keyVal}`;
            let covered = 0;
            for (const ch of sanitized.cjkChars) {
              if (haystack.includes(ch)) covered += 1;
            }
            const coverage = totalCjkChars > 0 ? covered / totalCjkChars : 0;
            if (totalCjkChars >= 3 && coverage < 0.6) {
              continue;
            }
            const rawBm25 = rowNumber(row, 'bm25_score', 0);
            const coverageBonus = coverage >= 1 ? 300 : coverage * 180;
            recordMatch(
              row,
              180 + coverageBonus - rawBm25,
              'fts5-cjk-bigram',
              makeLiteralSnippet(content, sanitized.literalTerms)
            );
          }
        } catch {
          // ignore edge case
        }
      }
    };

    const runLiteralScan = (scoreBase: number): void => {
      if (sanitized.literalTerms.length === 0) return;
      const terms = sanitized.literalTerms.slice(0, 12);
      const params: SqlParam[] = [
        branchFilter,
        branchFilter,
        includeArchivedFlag,
        includeSupersededFlag,
        branchFilter,
        branchFilter,
        kindFilter,
        kindFilter,
      ];

      for (const term of terms) {
        params.push(term, term);
      }
      params.push(limit * 2);

      const rows = this.getLiteralStatement(terms.length).all(...params) as Array<
        Record<string, unknown>
      >;
      for (const row of rows) {
        const id = rowString(row, 'id');
        if (!id) continue;
        const content = rowString(row, 'content');
        const keyVal = rowNullableString(row, 'key');
        const existing = byId.get(id);
        if (existing) {
          existing.score = Number((existing.score + 25).toFixed(6));
          continue;
        }

        let exactBonus = 0;
        for (const term of terms) {
          if (content.includes(term) || (keyVal !== null && keyVal.includes(term))) {
            exactBonus += 10;
          }
        }
        const seq = rowNumber(row, 'seq');
        recordMatch(
          row,
          scoreBase + exactBonus + seq * 1e-6,
          'literal-symbol',
          makeLiteralSnippet(content, terms)
        );
      }
    };

    const runSynonymFallback = (): void => {
      if (sanitized.safeTokens.length === 0) return;
      const { strictAndQuery, conceptAndQuery, broadOrQuery } = buildSynonymFtsQueries(
        sanitized.safeTokens
      );
      if (strictAndQuery.length > 0) {
        runFts(strictAndQuery, 'synonym-fallback', 140, limit);
      }
      if (byId.size === 0 && conceptAndQuery.length > 0 && conceptAndQuery !== strictAndQuery) {
        runFts(conceptAndQuery, 'synonym-fallback', 120, limit);
      }
      if (byId.size === 0 && broadOrQuery.length > 0) {
        runFts(broadOrQuery, 'synonym-fallback', 45, limit);
      }
    };

    if (sanitized.hasCodePunctuation) {
      if (this.trigramEnabled && sanitized.trigramTerms.length > 0) {
        runTrigram(sanitized.trigramTerms, sanitized.shortLiteralTerms, 520, limit);
        if (byId.size === 0) {
          const punctTrigrams = sanitized.trigramTerms.filter((t) => CODE_PUNCT_RE.test(t));
          if (punctTrigrams.length > 0 && punctTrigrams.length < sanitized.trigramTerms.length) {
            runTrigram(punctTrigrams, sanitized.shortLiteralTerms, 420, limit);
          }
        }
      }

      if (byId.size === 0 && sanitized.ftsAndQuery.length > 0 && sanitized.literalTerms.length > 0) {
        const terms = sanitized.literalTerms.slice(0, 12);
        const stmt = this.getFtsCodeStatement(terms.length);
        const params: SqlParam[] = [
          branchFilter,
          branchFilter,
          sanitized.ftsAndQuery,
          includeArchivedFlag,
          includeSupersededFlag,
          branchFilter,
          branchFilter,
          kindFilter,
          kindFilter,
        ];
        for (const term of terms) {
          params.push(term, term);
        }
        params.push(limit);

        try {
          const rows = stmt.all(...params) as Array<Record<string, unknown>>;
          for (const row of rows) {
            const rawBm25 = rowNumber(row, 'bm25_score', 0);
            const content = rowString(row, 'content');
            const keyVal = rowNullableString(row, 'key');
            let exactBonus = 0;
            for (const term of terms) {
              if (content.includes(term) || (keyVal !== null && keyVal.includes(term))) {
                exactBonus += 10;
              }
            }
            recordMatch(
              row,
              500 + exactBonus - rawBm25,
              'literal-symbol',
              makeLiteralSnippet(content, terms)
            );
          }
        } catch {
          // fall through cleanly
        }
      }

      if (byId.size === 0 && sanitized.ftsAndQuery.length > 0) {
        runFts(sanitized.ftsAndQuery, 'fts5-tokens', 200, limit);
      }
      if (byId.size === 0 && sanitized.hasCjk) {
        runCjkBigramSearch();
      }
      if (byId.size === 0) {
        runSynonymFallback();
      }
    } else if (sanitized.hasCjk) {
      runCjkBigramSearch();
      if (this.trigramEnabled && sanitized.trigramTerms.length > 0 && byId.size < limit) {
        runTrigram(sanitized.trigramTerms, sanitized.shortLiteralTerms, 480, limit);
      }
      if (byId.size === 0 && sanitized.ftsAndQuery.length > 0) {
        runFts(sanitized.ftsAndQuery, 'fts5-tokens', 200, limit);
      }
      if (byId.size === 0) {
        runSynonymFallback();
      }
    } else if (sanitized.hasNonAscii) {
      if (sanitized.ftsAndQuery.length > 0) {
        runFts(sanitized.ftsAndQuery, 'fts5-tokens', 200, limit);
      }
      if (this.trigramEnabled && sanitized.trigramTerms.length > 0 && byId.size < limit) {
        runTrigram(sanitized.trigramTerms, sanitized.shortLiteralTerms, 480, limit);
      }
      if (byId.size === 0 && sanitized.ftsQuery.length > 0 && sanitized.ftsQuery !== sanitized.ftsAndQuery) {
        runFts(sanitized.ftsQuery, 'fts5-tokens', 100, limit);
      }
    } else {
      if (sanitized.ftsAndQuery.length > 0) {
        runFts(sanitized.ftsAndQuery, 'fts5-tokens', 200, limit);
        if (sanitized.phraseQuery.length > 0 && byId.size > 0) {
          const rawPhrase = sanitized.phraseQuery.slice(1, -1).toLowerCase();
          for (const match of byId.values()) {
            if (match.content.toLowerCase().includes(rawPhrase)) {
              match.matchMode = 'fts5-phrase';
              match.score = Number((match.score + 800).toFixed(6));
            }
          }
        }
      }
      if (byId.size === 0) {
        runSynonymFallback();
      }
      if (byId.size === 0 && sanitized.ftsQuery.length > 0 && sanitized.ftsQuery !== sanitized.ftsAndQuery) {
        runFts(sanitized.ftsQuery, 'fts5-tokens', 100, limit);
      }
    }

    if (byId.size === 0 && sanitized.literalTerms.length > 0) {
      runLiteralScan(50);
    }

    const sorted = Array.from(byId.values())
      .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.seq - a.seq))
      .slice(0, limit);

    const elapsedMs = Number((performance.now() - t0).toFixed(4));
    return {
      query: opts.query,
      sanitizedFtsQuery: sanitized.ftsQuery,
      elapsedMs,
      totalHits: byId.size,
      matches: sorted,
    };
  }

  public getMeta(key: string): string | null {
    if (!this.stmtGetMeta) {
      this.stmtGetMeta = this.database.prepare('SELECT value FROM meta WHERE key = ?');
    }
    const row = this.stmtGetMeta.get(key) as Record<string, unknown> | undefined;
    return row ? rowString(row, 'value') : null;
  }

  public setMeta(key: string, value: string): void {
    if (!this.stmtSetMeta) {
      this.stmtSetMeta = this.database.prepare(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      );
    }
    this.stmtSetMeta.run(key, value);
  }

  public getSyncCursor(): number {
    const raw = this.getMeta('sync_cursor');
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) ? parsed : 0;
  }

  public setSyncCursor(seq: number): void {
    this.setMeta('sync_cursor', String(Math.max(0, Math.floor(seq))));
  }

  public getJournalMode(): string {
    const row = this.database.prepare('PRAGMA journal_mode;').get() as Record<string, unknown> | undefined;
    return row ? rowString(row, 'journal_mode', 'unknown').toLowerCase() : 'unknown';
  }

  public checkFts5(): boolean {
    try {
      this.database.prepare('SELECT count(*) AS cnt FROM memories_fts').get();
      return true;
    } catch {
      return false;
    }
  }

  public listActiveState(opts?: {
    status?: 'active' | 'done' | 'archived' | 'all';
    branch?: string;
    kind?: NodeKind;
  }): ActiveStateRecord[] {
    const status = opts?.status ?? 'active';
    const statusFilter: SqlParam = status === 'all' ? null : status;
    const branchFilter: SqlParam = opts?.branch ?? null;
    const kindFilter: SqlParam = opts?.kind ?? null;
    const rows = this.database
      .prepare(
        `
        SELECT
          branch,
          state_key,
          kind,
          content,
          priority,
          status,
          node_id,
          hlc_ts,
          updated_at_ms
        FROM active_state
        WHERE (? IS NULL OR status = ?)
          AND (? IS NULL OR branch = ?)
          AND (? IS NULL OR kind = ?)
        ORDER BY priority DESC, updated_at_ms DESC, hlc_ts DESC
      `
      )
      .all(statusFilter, statusFilter, branchFilter, branchFilter, kindFilter, kindFilter) as Array<
      Record<string, unknown>
    >;

    return rows.map((row) => ({
      stateKey: rowString(row, 'state_key'),
      kind: rowString(row, 'kind') as NodeKind,
      content: rowString(row, 'content'),
      priority: rowNumber(row, 'priority', 50),
      status: rowString(row, 'status', 'active') as 'active' | 'done' | 'archived',
      nodeId: rowString(row, 'node_id'),
      hlcTs: rowString(row, 'hlc_ts'),
      updatedAtMs: rowNumber(row, 'updated_at_ms'),
      branch: rowString(row, 'branch', 'main'),
    }));
  }

  public listBranchSuperseded(branch?: string): BranchSupersededRecord[] {
    const branchFilter: SqlParam = branch ?? null;
    const rows = this.database
      .prepare(
        `
        SELECT branch, node_id, superseded_by
        FROM branch_superseded
        WHERE (? IS NULL OR branch = ?)
        ORDER BY branch ASC, node_id ASC
      `
      )
      .all(branchFilter, branchFilter) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      branch: rowString(row, 'branch', 'main'),
      nodeId: rowString(row, 'node_id'),
      supersededBy: rowString(row, 'superseded_by'),
    }));
  }

  public archiveState(stateKeyOrId: string, branch?: string): boolean {
    const target = stateKeyOrId.trim();
    if (target.length === 0) return false;
    const branchFilter: SqlParam = branch ?? null;
    const now = Date.now();
    const res = this.withWriteTx(() =>
      this.database
        .prepare(
          `
          UPDATE active_state
          SET status = 'archived', updated_at_ms = CASE WHEN updated_at_ms >= ? THEN updated_at_ms + 1 ELSE ? END
          WHERE (? IS NULL OR branch = ?)
            AND (
              state_key = ?
              OR state_key IN ('goal:' || ?, 'rule:' || ?, 'todo:' || ?, 'deadend:' || ?, 'anchor:' || ?)
              OR node_id = ?
              OR (length(?) >= 6 AND node_id LIKE ? || '%')
            )
            AND status != 'archived'
        `
        )
        .run(
          now,
          now,
          branchFilter,
          branchFilter,
          target,
          target,
          target,
          target,
          target,
          target,
          target,
          target,
          target
        )
    );
    return Number(res.changes) > 0;
  }

  public listNodes(opts?: {
    branch?: string;
    kind?: NodeKind;
    sinceSeq?: number;
    limit?: number | null;
  }): DagNode[] {
    const branchFilter: SqlParam = opts?.branch ?? null;
    const kindFilter: SqlParam = opts?.kind ?? null;
    const sinceSeq = opts?.sinceSeq ?? 0;

    if (opts?.limit === null) {
      const rows = this.database
        .prepare(
          `
          SELECT
            d.seq, d.id, d.kind, d.branch, d.tool, d.key, d.content,
            d.metadata_json, d.parents_json, d.hlc_ts, d.created_at_ms,
            bs.superseded_by AS effective_superseded_by
          FROM dag_nodes d
          LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = d.branch
          WHERE d.seq > ?
            AND (? IS NULL OR d.branch = ?)
            AND (? IS NULL OR d.kind = ?)
          ORDER BY d.seq ASC
        `
        )
        .all(sinceSeq, branchFilter, branchFilter, kindFilter, kindFilter) as Array<
        Record<string, unknown>
      >;
      return rows.map(parseDagNodeRow);
    }

    const limit = Math.max(1, Math.floor(opts?.limit ?? 10_000));
    const rows = this.database
      .prepare(
        `
        SELECT
          d.seq, d.id, d.kind, d.branch, d.tool, d.key, d.content,
          d.metadata_json, d.parents_json, d.hlc_ts, d.created_at_ms,
          bs.superseded_by AS effective_superseded_by
        FROM dag_nodes d
        LEFT JOIN branch_superseded bs ON bs.node_id = d.id AND bs.branch = d.branch
        WHERE d.seq > ?
          AND (? IS NULL OR d.branch = ?)
          AND (? IS NULL OR d.kind = ?)
        ORDER BY d.seq ASC
        LIMIT ?
      `
      )
      .all(sinceSeq, branchFilter, branchFilter, kindFilter, kindFilter, limit) as Array<
      Record<string, unknown>
    >;

    return rows.map(parseDagNodeRow);
  }

  public getStats(): StoreStats {
    const nodeRow = this.database.prepare('SELECT COUNT(*) AS cnt FROM dag_nodes').get() as
      | Record<string, unknown>
      | undefined;
    const activeRow = this.database
      .prepare("SELECT COUNT(*) AS cnt FROM active_state WHERE status = 'active'")
      .get() as Record<string, unknown> | undefined;
    const branchRow = this.database.prepare('SELECT COUNT(*) AS cnt FROM branch_heads').get() as
      | Record<string, unknown>
      | undefined;

    return {
      nodeCount: nodeRow ? rowNumber(nodeRow, 'cnt') : 0,
      activeCount: activeRow ? rowNumber(activeRow, 'cnt') : 0,
      branchCount: branchRow ? rowNumber(branchRow, 'cnt') : 0,
      journalMode: this.getJournalMode(),
      fts5Available: this.checkFts5(),
      trigramAvailable: this.trigramEnabled,
      syncCursor: this.getSyncCursor(),
    };
  }
}
