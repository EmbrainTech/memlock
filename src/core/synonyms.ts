/**
 * Compact, deterministic, zero-dependency engineering synonym groups
 * used strictly as a lower-weighted fallback tier in recall() when
 * exact FTS5/trigram matches are insufficient.
 */

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'for', 'on', 'with', 'and', 'or', 'is', 'are',
  'be', 'by', 'at', 'from', 'as', 'it', 'that', 'this', 'into', 'via', 'per', 'all',
  'any', 'only', 'not', 'no', 'do', 'does', 'did', 'can', 'will', 'should', 'must',
  'party', 'third', 'mode', 'policy', 'flag', 'option', 'setting', 'check',
]);

export const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['never', 'forbid', 'forbidden', 'prohibit', 'prohibited', 'disallow', 'disallowed', 'ban', 'banned', 'prevent', 'avoid'],
  ['bypass', 'skip', 'ignore', 'disable', 'disabled', 'weaken', 'omit', 'circumvent', 'suppress'],
  ['auth', 'authentication', 'authorization', 'login', 'session', 'token', 'signature', 'hmac', 'jwt', 'nonce', 'credential', 'credentials'],
  ['validate', 'validation', 'validator', 'verify', 'verification', 'verified', 'check', 'checking', 'assert', 'audit', 'guard', 'guardrail', 'middleware'],
  ['deps', 'dep', 'dependency', 'dependencies', 'package', 'packages', 'pkg', 'library', 'libraries', 'lib', 'npm', 'runtime', 'external', 'vendor'],
  ['lock', 'locked', 'locks', 'busy', 'deadlock', 'contention', 'timeout', 'concurrency', 'concurrent', 'mutex', 'wal', 'sqlite_busy'],
  ['retry', 'retries', 'backoff', 'jitter', 'reconnect', 'recover', 'recovery', 'fallback'],
  ['secret', 'secrets', 'apikey', 'key', 'keys', 'password', 'pii', 'redact', 'redacted', 'scrub', 'sanitize', 'leak', 'privacy'],
  ['http', 'https', 'port', 'ports', 'tcp', 'socket', 'websocket', 'daemon', 'server', 'listener', 'localhost', 'network', 'bind'],
  ['transaction', 'transactions', 'tx', 'atomic', 'rollback', 'revert', 'commit', 'fsync', 'sync', 'synchronous', 'durable', 'durability', 'crash', 'checkpoint'],
  ['cursor', 'paging', 'pagination', 'offset', 'limit', 'unbounded', 'cap', 'page'],
  ['deprecate', 'deprecation', 'deprecated', 'legacy', 'compat', 'compatibility', 'sunset', 'breaking', 'contract', 'schema', 'version'],
  ['compact', 'compaction', 'summarize', 'summary', 'amnesia', 'drift', 'anchor', 'budget', 'tokens', 'context', 'retention'],
  ['database', 'db', 'sqlite', 'sql', 'store', 'storage', 'index', 'fts', 'fts5', 'table', 'migration'],
  ['error', 'errors', 'fail', 'failure', 'failed', 'crash', 'exception', 'throw', 'panic', 'stall', 'stalls', 'hang', 'bug', 'deadend'],
  ['always', 'enforce', 'enforced', 'require', 'required', 'mandatory', 'strict', 'pin', 'pinned'],
  ['override', 'overridden', 'supersede', 'superseded', 'replace', 'replaced', 'obsolete', 'stale', 'outdated'],
  ['branch', 'fork', 'merge', 'diff', 'dag', 'graph', 'ancestor', 'parent', 'timeline', 'history', 'head'],
  ['strict', 'narrow', 'typescript', 'tsconfig', 'esm', 'nodenext', 'cjs', 'require', 'import', 'barrel', 'singleton', 'circular'],
  ['ttl', 'expiry', 'expiration', 'expire', 'window', 'rotation', 'replay', 'rate', 'throttle'],
  ['encoding', 'framing', 'stdio', 'ndjson', 'jsonrpc', 'rpc', 'mcp', 'header'],
  // Bilingual CJK <-> EN engineering anchors
  ['鉴权', '认证', '校验', 'auth', 'verify', 'validation', 'middleware'],
  ['锁死', '死锁', '繁忙', '锁定', 'deadlock', 'lock', 'busy', 'timeout'],
  ['数据库', 'database', 'sqlite', 'db'],
  ['事务', '回退', '回滚', 'transaction', 'rollback', 'atomic'],
  ['依赖', '第三方', 'dependencies', 'deps', 'packages'],
  ['禁止', '严禁', '不得', '绝不', 'never', 'forbidden', 'prohibit'],
  ['端口', '监听', 'port', 'http', 'bind'],
  ['密钥', '脱敏', '隐私', 'secret', 'scrub', 'redact', 'privacy'],
];

const TOKEN_TO_SYNONYMS = new Map<string, Set<string>>();

for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    const key = term.toLowerCase();
    let bucket = TOKEN_TO_SYNONYMS.get(key);
    if (!bucket) {
      bucket = new Set<string>();
      TOKEN_TO_SYNONYMS.set(key, bucket);
    }
    for (const peer of group) {
      bucket.add(peer.toLowerCase());
    }
  }
}

export function isStopWord(token: string): boolean {
  return STOP_WORDS.has(token.toLowerCase());
}

export function expandTokenSynonyms(token: string): string[] {
  const lower = token.toLowerCase();
  const bucket = TOKEN_TO_SYNONYMS.get(lower);
  if (!bucket) return [lower];
  return Array.from(bucket);
}

export function hasSynonyms(token: string): boolean {
  return TOKEN_TO_SYNONYMS.has(token.toLowerCase());
}

/**
 * Build deterministic synonym-expanded FTS5 queries for a list of query tokens.
 * Returns up to two queries:
 *  - strictAndQuery: AND across all meaningful (non-stopword) expanded groups
 *  - conceptAndQuery: AND across synonym-mapped concept groups when >= 2 exist
 *  - broadOrQuery: OR across all expanded synonyms as final net
 */
export function buildSynonymFtsQueries(tokens: readonly string[]): {
  strictAndQuery: string;
  conceptAndQuery: string;
  broadOrQuery: string;
  conceptGroups: string[][];
} {
  const seenGroupSigs = new Set<string>();
  const allGroups: string[][] = [];
  const mappedGroups: string[][] = [];

  for (const raw of tokens) {
    const lower = raw.toLowerCase();
    if (lower.length < 2) continue;
    const mapped = hasSynonyms(lower);
    if (!mapped && isStopWord(lower)) continue;

    const expanded = mapped ? expandTokenSynonyms(lower) : [lower];
    // Keep ASCII/word tokens safe for FTS5 quoting
    const safeExpanded = expanded.filter((t) => /^[\p{L}\p{N}_]+$/u.test(t));
    if (safeExpanded.length === 0) continue;

    const sig = [...safeExpanded].sort().join('|');
    if (seenGroupSigs.has(sig)) continue;
    seenGroupSigs.add(sig);

    allGroups.push(safeExpanded);
    if (mapped) {
      mappedGroups.push(safeExpanded);
    }
  }

  const formatGroup = (g: readonly string[]): string =>
    g.length === 1 ? `"${g[0]!}"` : `(${g.map((t) => `"${t}"`).join(' OR ')})`;

  const strictAndQuery =
    allGroups.length >= 2 && allGroups.length <= 6
      ? allGroups.map(formatGroup).join(' ')
      : '';

  const conceptAndQuery =
    mappedGroups.length >= 2 && mappedGroups.length <= 6
      ? mappedGroups.map(formatGroup).join(' ')
      : mappedGroups.length === 1 && allGroups.length === 1
        ? formatGroup(mappedGroups[0]!)
        : '';

  const allUnique = Array.from(new Set(allGroups.flat()));
  const broadOrQuery =
    allUnique.length > 0 && mappedGroups.length > 0
      ? allUnique.slice(0, 32).map((t) => `"${t}"`).join(' OR ')
      : '';

  return {
    strictAndQuery,
    conceptAndQuery,
    broadOrQuery,
    conceptGroups: mappedGroups.length > 0 ? mappedGroups : allGroups,
  };
}
