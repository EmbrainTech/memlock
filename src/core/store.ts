import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

type SqlParam = string | number | bigint | Uint8Array | null;
type PreparedStmt = ReturnType<DatabaseSync['prepare']>;
import type {
  ActiveStateRecord,
  DagNode,
  NodeKind,
  RecallMatch,
  RecallOptions,
  RecallResult,
  SupportedTool,
} from './types.js';

export interface SanitizedFtsQuery {
  ftsQuery: string;
  ftsAndQuery: string;
  phraseQuery: string;
  literalTerms: string[];
  hasCodePunctuation: boolean;
  hasNonAscii: boolean;
}

export interface StoreStats {
  nodeCount: number;
  activeCount: number;
  branchCount: number;
  journalMode: string;
  fts5Available: boolean;
  syncCursor: number;
}

const FTS5_OPERATORS = new Set(['AND', 'OR', 'NOT', 'NEAR']);
const CODE_PUNCT_RE = /[+./:\-()[\]*]/;
const NON_ASCII_RE = /[^\x00-\x7F]/;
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

export class MemlockStore {
  public readonly dbPath: string;
  private readonly database: DatabaseSync;
  private closed = false;
  private txDepth = 0;

  private stmtFtsPhrase: PreparedStmt | null = null;
  private stmtFtsTokens: PreparedStmt | null = null;
  private stmtGetMeta: PreparedStmt | null = null;
  private stmtSetMeta: PreparedStmt | null = null;
  private readonly stmtFtsCodeCache = new Map<number, PreparedStmt>();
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

  public isClosed(): boolean {
    return this.closed;
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.stmtFtsPhrase = null;
      this.stmtFtsTokens = null;
      this.stmtGetMeta = null;
      this.stmtSetMeta = null;
      this.stmtFtsCodeCache.clear();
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
        this.migrateSchema();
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

  private migrateSchema(): void {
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
        created_at_ms INTEGER NOT NULL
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

      CREATE TABLE IF NOT EXISTS active_state (
        state_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 50,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','done','archived')),
        node_id TEXT NOT NULL,
        hlc_ts TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        node_id UNINDEXED,
        kind UNINDEXED,
        branch UNINDEXED,
        content,
        key_text,
        tokenize = 'porter unicode61'
      );

      CREATE INDEX IF NOT EXISTS idx_dag_nodes_branch_seq ON dag_nodes(branch, seq);
      CREATE INDEX IF NOT EXISTS idx_dag_nodes_kind ON dag_nodes(kind);
      CREATE INDEX IF NOT EXISTS idx_active_state_status_prio ON active_state(status, priority DESC, updated_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_active_state_node_id ON active_state(node_id);
      CREATE INDEX IF NOT EXISTS idx_dag_edges_child_id ON dag_edges(child_id);
    `);

    this.database.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')`).run();
    this.database.prepare(`INSERT OR IGNORE INTO meta (key, value) VALUES ('sync_cursor', '0')`).run();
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

    const extracted = trimmed.match(TOKEN_EXTRACT_RE) ?? [];
    const safeTokens: string[] = [];
    for (const tok of extracted) {
      if (FTS5_OPERATORS.has(tok)) continue;
      if (!safeTokens.includes(tok)) {
        safeTokens.push(tok);
      }
    }

    const ftsQuery =
      safeTokens.length === 0
        ? ''
        : safeTokens.length === 1
          ? `"${safeTokens[0]!}"`
          : safeTokens.map((t) => `"${t}"`).join(' OR ');

    const ftsAndQuery =
      safeTokens.length === 0
        ? ''
        : safeTokens.length === 1
          ? `"${safeTokens[0]!}"`
          : safeTokens.map((t) => `"${t}"`).join(' ');

    const phraseQuery = safeTokens.length >= 2 ? `"${safeTokens.join(' ')}"` : '';

    return {
      ftsQuery,
      ftsAndQuery,
      phraseQuery,
      literalTerms,
      hasCodePunctuation,
      hasNonAscii,
    };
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
        bm25(memories_fts) AS bm25_score,
        snippet(memories_fts, 3, '[', ']', '...', 16) AS fts_snippet
      FROM memories_fts
      JOIN dag_nodes d ON d.id = memories_fts.node_id
      LEFT JOIN active_state a ON a.node_id = d.id
      WHERE memories_fts MATCH ?
        AND (? = 1 OR a.status IS NULL OR a.status != 'archived')
        AND (? IS NULL OR d.branch = ?)
        AND (? IS NULL OR d.kind = ?)
        AND ${clauses.join(' AND ')}
      ORDER BY bm25_score ASC, d.seq DESC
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
        d.created_at_ms
      FROM dag_nodes d
      LEFT JOIN active_state a ON a.node_id = d.id
      WHERE (? = 1 OR a.status IS NULL OR a.status != 'archived')
        AND (? IS NULL OR d.branch = ?)
        AND (? IS NULL OR d.kind = ?)
        AND ${clauses.join(' AND ')}
      ORDER BY d.seq DESC
      LIMIT ?
    `;

    const stmt = this.database.prepare(sql);
    this.stmtLiteralCache.set(termCount, stmt);
    return stmt;
  }

  private getFtsStatement(mode: 'phrase' | 'tokens'): PreparedStmt {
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
        bm25(memories_fts) AS bm25_score,
        snippet(memories_fts, 3, '[', ']', '...', 16) AS fts_snippet
      FROM memories_fts
      JOIN dag_nodes d ON d.id = memories_fts.node_id
      LEFT JOIN active_state a ON a.node_id = d.id
      WHERE memories_fts MATCH ?
        AND (? = 1 OR a.status IS NULL OR a.status != 'archived')
        AND (? IS NULL OR d.branch = ?)
        AND (? IS NULL OR d.kind = ?)
      ORDER BY bm25_score ASC, d.seq DESC
      LIMIT ?
    `;

    if (mode === 'phrase') {
      if (!this.stmtFtsPhrase) {
        this.stmtFtsPhrase = this.database.prepare(sql);
      }
      return this.stmtFtsPhrase;
    }
    if (!this.stmtFtsTokens) {
      this.stmtFtsTokens = this.database.prepare(sql);
    }
    return this.stmtFtsTokens;
  }

  public recall(opts: RecallOptions): RecallResult {
    const t0 = performance.now();
    const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 10)));
    const includeArchivedFlag = opts.includeArchived ? 1 : 0;
    const branchFilter: SqlParam = opts.branch ?? null;
    const kindFilter: SqlParam = opts.kind ?? null;
    const sanitized = this.sanitizeFtsQuery(opts.query);

    const byId = new Map<string, RecallMatch>();

    const runFts = (queryText: string, mode: 'fts5-phrase' | 'fts5-tokens', scoreOffset: number): void => {
      if (queryText.length === 0) return;
      const stmt = this.getFtsStatement(mode === 'fts5-phrase' ? 'phrase' : 'tokens');
      const rows = stmt.all(
        queryText,
        includeArchivedFlag,
        branchFilter,
        branchFilter,
        kindFilter,
        kindFilter,
        limit
      ) as Array<Record<string, unknown>>;

      for (const row of rows) {
        const id = rowString(row, 'id');
        if (!id || byId.has(id)) continue;
        const rawBm25 = rowNumber(row, 'bm25_score', 0);
        const content = rowString(row, 'content');
        const snippet = rowString(row, 'fts_snippet', content.slice(0, 140));
        byId.set(id, {
          id,
          seq: rowNumber(row, 'seq'),
          kind: rowString(row, 'kind') as NodeKind,
          branch: rowString(row, 'branch', 'main'),
          tool: rowString(row, 'tool', 'cli') as SupportedTool,
          key: rowNullableString(row, 'key'),
          content,
          snippet,
          score: Number((scoreOffset - rawBm25).toFixed(6)),
          matchMode: mode,
          createdAtMs: rowNumber(row, 'created_at_ms'),
          hlcTs: rowString(row, 'hlc_ts'),
        });
      }
    };

    const runLiteralScan = (scoreBase: number): void => {
      if (sanitized.literalTerms.length === 0) return;
      const terms = sanitized.literalTerms.slice(0, 12);
      const params: SqlParam[] = [
        includeArchivedFlag,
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
          // Boost FTS hit if it also satisfies literal multi-term match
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
        byId.set(id, {
          id,
          seq,
          kind: rowString(row, 'kind') as NodeKind,
          branch: rowString(row, 'branch', 'main'),
          tool: rowString(row, 'tool', 'cli') as SupportedTool,
          key: keyVal,
          content,
          snippet: makeLiteralSnippet(content, terms),
          score: Number((scoreBase + exactBonus + seq * 1e-6).toFixed(6)),
          matchMode: 'literal-symbol',
          createdAtMs: rowNumber(row, 'created_at_ms'),
          hlcTs: rowString(row, 'hlc_ts'),
        });
      }
    };

    if (
      sanitized.hasCodePunctuation &&
      !sanitized.hasNonAscii &&
      sanitized.ftsAndQuery.length > 0 &&
      sanitized.literalTerms.length > 0
    ) {
      const terms = sanitized.literalTerms.slice(0, 12);
      const stmt = this.getFtsCodeStatement(terms.length);
      const params: SqlParam[] = [
        sanitized.ftsAndQuery,
        includeArchivedFlag,
        branchFilter,
        branchFilter,
        kindFilter,
        kindFilter,
      ];
      for (const term of terms) {
        params.push(term, term);
      }
      params.push(limit);

      const rows = stmt.all(...params) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const id = rowString(row, 'id');
        if (!id || byId.has(id)) continue;
        const rawBm25 = rowNumber(row, 'bm25_score', 0);
        const content = rowString(row, 'content');
        const keyVal = rowNullableString(row, 'key');
        let exactBonus = 0;
        for (const term of terms) {
          if (content.includes(term) || (keyVal !== null && keyVal.includes(term))) {
            exactBonus += 10;
          }
        }
        const snippet = rowString(row, 'fts_snippet', makeLiteralSnippet(content, terms));
        byId.set(id, {
          id,
          seq: rowNumber(row, 'seq'),
          kind: rowString(row, 'kind') as NodeKind,
          branch: rowString(row, 'branch', 'main'),
          tool: rowString(row, 'tool', 'cli') as SupportedTool,
          key: keyVal,
          content,
          snippet,
          score: Number((500 + exactBonus - rawBm25).toFixed(6)),
          matchMode: 'literal-symbol',
          createdAtMs: rowNumber(row, 'created_at_ms'),
          hlcTs: rowString(row, 'hlc_ts'),
        });
      }
    } else if (sanitized.hasNonAscii) {
      if (!sanitized.hasCodePunctuation && sanitized.ftsAndQuery.length > 0) {
        runFts(sanitized.ftsAndQuery, 'fts5-tokens', 200);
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
      if (byId.size < limit && sanitized.literalTerms.length > 0) {
        runLiteralScan(500);
      }
      if (
        byId.size === 0 &&
        sanitized.ftsQuery.length > 0 &&
        sanitized.ftsQuery !== sanitized.ftsAndQuery
      ) {
        runFts(sanitized.ftsQuery, 'fts5-tokens', 100);
      }
    } else if (!sanitized.hasCodePunctuation) {
      if (sanitized.ftsAndQuery.length > 0) {
        runFts(sanitized.ftsAndQuery, 'fts5-tokens', 200);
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
      if (
        byId.size === 0 &&
        sanitized.ftsQuery.length > 0 &&
        sanitized.ftsQuery !== sanitized.ftsAndQuery
      ) {
        runFts(sanitized.ftsQuery, 'fts5-tokens', 100);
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
    status?: 'active' | 'done' | 'archived';
    branch?: string;
  }): ActiveStateRecord[] {
    const status = opts?.status ?? 'active';
    const branchFilter: SqlParam = opts?.branch ?? null;
    const rows = this.database
      .prepare(
        `
        SELECT
          a.state_key,
          a.kind,
          a.content,
          a.priority,
          a.status,
          a.node_id,
          a.hlc_ts,
          a.updated_at_ms,
          COALESCE(d.branch, 'main') AS node_branch
        FROM active_state a
        LEFT JOIN dag_nodes d ON d.id = a.node_id
        WHERE a.status = ?
          AND (? IS NULL OR d.branch = ? OR a.kind != 'goal')
        ORDER BY a.priority DESC, a.updated_at_ms DESC, a.hlc_ts DESC
      `
      )
      .all(status, branchFilter, branchFilter) as Array<Record<string, unknown>>;

    return rows.map((row) => ({
      stateKey: rowString(row, 'state_key'),
      kind: rowString(row, 'kind') as NodeKind,
      content: rowString(row, 'content'),
      priority: rowNumber(row, 'priority', 50),
      status: rowString(row, 'status', 'active') as 'active' | 'done' | 'archived',
      nodeId: rowString(row, 'node_id'),
      hlcTs: rowString(row, 'hlc_ts'),
      updatedAtMs: rowNumber(row, 'updated_at_ms'),
      branch: rowString(row, 'node_branch', 'main'),
    }));
  }

  public archiveState(stateKey: string): boolean {
    const res = this.withWriteTx(() =>
      this.database
        .prepare("UPDATE active_state SET status = 'archived', updated_at_ms = ? WHERE state_key = ?")
        .run(Date.now(), stateKey)
    );
    return Number(res.changes) > 0;
  }

  public listNodes(opts?: {
    branch?: string;
    kind?: NodeKind;
    sinceSeq?: number;
    limit?: number;
  }): DagNode[] {
    const branchFilter: SqlParam = opts?.branch ?? null;
    const kindFilter: SqlParam = opts?.kind ?? null;
    const sinceSeq = opts?.sinceSeq ?? 0;
    const limit = Math.max(1, Math.min(100_000, opts?.limit ?? 10_000));

    const rows = this.database
      .prepare(
        `
        SELECT seq, id, kind, branch, tool, key, content, metadata_json, parents_json, hlc_ts, created_at_ms
        FROM dag_nodes
        WHERE seq > ?
          AND (? IS NULL OR branch = ?)
          AND (? IS NULL OR kind = ?)
        ORDER BY seq ASC
        LIMIT ?
      `
      )
      .all(sinceSeq, branchFilter, branchFilter, kindFilter, kindFilter, limit) as Array<Record<string, unknown>>;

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
      syncCursor: this.getSyncCursor(),
    };
  }
}
