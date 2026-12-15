import { MemlockStore } from './store.js';
import type { ConflictWarning, NodeKind } from './types.js';

const NEGATIVE_POLARITY_RE =
  /\b(NEVER|FORBIDDEN|MUST\s+NOT|DO\s+NOT|DON'T|PROHIBITED|DISALLOW|BAN|DISABLE|AVOID)\b|禁止|严禁|绝不|不得|不要/i;
const POSITIVE_POLARITY_RE =
  /\b(ALWAYS|MUST(?!\s+NOT)|ENABLE|ENFORCE|ALLOW|USE|REQUIRE|PERMIT)\b|必须|始终|允许|启用|使用/i;

const IGNORE_TOKENS = new Set([
  'never', 'forbidden', 'must', 'not', 'do', 'dont', 'prohibited', 'disallow', 'ban', 'disable', 'avoid',
  'always', 'enable', 'enforce', 'allow', 'use', 'require', 'permit',
  'the', 'a', 'an', 'to', 'of', 'in', 'for', 'on', 'with', 'and', 'or', 'is', 'are', 'be', 'by', 'at', 'from',
  'as', 'it', 'that', 'this', 'into', 'via', 'all', 'any', 'only', 'when', 'during', 'before', 'after', 'without',
]);

const CODE_SYMBOL_RE = /(?:[A-Za-z0-9_./-]+::[A-Za-z0-9_$()]+|[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\(\)|--[a-z][a-z0-9-]+|[A-Za-z0-9_./-]+\.(?:ts|js|json|toml|sql|db|md)|C\+\+|C#)/g;

const NUMERIC_THRESHOLD_RE =
  /\b(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds|m|min|mins|minutes|h|hr|hours|tokens?|tok|frames?|retries?|attempts?|bytes?|kb|mb|gb|%)\b|(?:cap\s+at|limit\s*(?:to|at)?|max(?:imum)?|<=|>=|<|>)\s*(\d+(?:\.\d+)?)/gi;

interface ExtractedThreshold {
  value: number;
  unit: string;
}

function extractDomainTokens(text: string): Set<string> {
  const out = new Set<string>();
  const matches = text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
  for (const m of matches) {
    if (!IGNORE_TOKENS.has(m) && !/^\d+$/.test(m)) {
      out.add(m);
    }
  }
  return out;
}

function extractCodeSymbols(text: string): Set<string> {
  const out = new Set<string>();
  const matches = text.match(CODE_SYMBOL_RE) ?? [];
  for (const m of matches) {
    out.add(m.toLowerCase());
  }
  return out;
}

function normalizeUnit(raw: string | undefined): string {
  if (!raw) return 'count';
  const u = raw.toLowerCase();
  if (u === 's' || u === 'sec' || u === 'secs' || u === 'second' || u === 'seconds') return 'seconds';
  if (u === 'm' || u === 'min' || u === 'mins' || u === 'minute' || u === 'minutes') return 'minutes';
  if (u === 'h' || u === 'hr' || u === 'hour' || u === 'hours') return 'hours';
  if (u === 'tok' || u === 'token' || u === 'tokens') return 'tokens';
  if (u === 'frame' || u === 'frames') return 'frames';
  if (u === 'retry' || u === 'retries' || u === 'attempt' || u === 'attempts') return 'attempts';
  return u;
}

function extractThresholds(text: string): ExtractedThreshold[] {
  const out: ExtractedThreshold[] = [];
  const re = new RegExp(NUMERIC_THRESHOLD_RE.source, NUMERIC_THRESHOLD_RE.flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[1] !== undefined) {
      const val = Number(match[1]);
      if (Number.isFinite(val)) {
        out.push({ value: val, unit: normalizeUnit(match[2]) });
      }
    } else if (match[3] !== undefined) {
      const val = Number(match[3]);
      if (Number.isFinite(val)) {
        out.push({ value: val, unit: 'count' });
      }
    }
  }
  return out;
}

function getPolarity(text: string): 'negative' | 'positive' | 'neutral' {
  const isNeg = NEGATIVE_POLARITY_RE.test(text);
  const isPos = POSITIVE_POLARITY_RE.test(text);
  if (isNeg && !isPos) return 'negative';
  if (isPos && !isNeg) return 'positive';
  if (isNeg) return 'negative';
  return 'neutral';
}

export function detectRuleConflicts(
  store: MemlockStore,
  candidate: {
    branch: string;
    kind: NodeKind;
    content: string;
    key?: string | null;
    excludeNodeId?: string;
    supersedes?: string;
  }
): ConflictWarning[] {
  if (candidate.kind !== 'rule' && candidate.kind !== 'decision') {
    return [];
  }

  const candStateKey = candidate.key ? `${candidate.kind}:${candidate.key}` : null;
  const candTokens = extractDomainTokens(candidate.content);
  const candSymbols = extractCodeSymbols(candidate.content);
  const candPolarity = getPolarity(candidate.content);
  const candThresholds = extractThresholds(candidate.content);

  if (candTokens.size === 0 && candSymbols.size === 0) {
    return [];
  }

  const activeRules = store.listActiveState({ status: 'active', branch: candidate.branch, kind: 'rule' });
  const recentDecisions = store
    .listNodes({ branch: candidate.branch, kind: 'decision', limit: 200 })
    .filter((d) => !d.supersededBy);

  interface ExistingItem {
    nodeId: string;
    key: string;
    stateKey: string;
    content: string;
  }

  const pool: ExistingItem[] = [];
  const seenIds = new Set<string>();

  for (const r of activeRules) {
    seenIds.add(r.nodeId);
    pool.push({
      nodeId: r.nodeId,
      key: r.stateKey.replace(/^rule:/, ''),
      stateKey: r.stateKey,
      content: r.content,
    });
  }
  for (const d of recentDecisions) {
    if (seenIds.has(d.id)) continue;
    pool.push({
      nodeId: d.id,
      key: d.key ?? d.id.slice(0, 8),
      stateKey: d.key ? `decision:${d.key}` : `decision:${d.id}`,
      content: d.content,
    });
  }

  const warnings: ConflictWarning[] = [];
  const supersedesRef = candidate.supersedes?.trim();

  for (const ex of pool) {
    if (candidate.excludeNodeId && ex.nodeId === candidate.excludeNodeId) continue;
    if (candStateKey && ex.stateKey === candStateKey) continue;
    if (
      supersedesRef &&
      (ex.nodeId === supersedesRef ||
        ex.nodeId.startsWith(supersedesRef) ||
        ex.key === supersedesRef ||
        ex.stateKey === supersedesRef)
    ) {
      continue;
    }

    const exTokens = extractDomainTokens(ex.content);
    const exSymbols = extractCodeSymbols(ex.content);

    const sharedTokens: string[] = [];
    for (const t of candTokens) {
      if (exTokens.has(t)) sharedTokens.push(t);
    }
    const sharedSymbols: string[] = [];
    for (const s of candSymbols) {
      if (exSymbols.has(s)) sharedSymbols.push(s);
    }

    const minSize = Math.max(1, Math.min(candTokens.size, exTokens.size));
    const overlapRatio = sharedTokens.length / minSize;
    const hasStrongOverlap =
      (sharedTokens.length >= 2 && overlapRatio >= 0.3) ||
      (sharedSymbols.length >= 1 && sharedTokens.length >= 1);

    if (!hasStrongOverlap) continue;

    const exPolarity = getPolarity(ex.content);
    if (
      (candPolarity === 'negative' && exPolarity === 'positive') ||
      (candPolarity === 'positive' && exPolarity === 'negative')
    ) {
      warnings.push({
        existingNodeId: ex.nodeId,
        existingKey: ex.key,
        existingContent: ex.content,
        reason: 'opposite-polarity',
        overlapTerms: Array.from(new Set([...sharedSymbols, ...sharedTokens])).slice(0, 8),
      });
      continue;
    }

    // Check conflicting numeric thresholds on same unit
    if (candThresholds.length > 0 && sharedTokens.length >= 2) {
      const exThresholds = extractThresholds(ex.content);
      let thresholdConflict = false;
      for (const ct of candThresholds) {
        for (const et of exThresholds) {
          if (ct.unit === et.unit && ct.value !== et.value) {
            thresholdConflict = true;
            break;
          }
        }
        if (thresholdConflict) break;
      }
      if (thresholdConflict) {
        warnings.push({
          existingNodeId: ex.nodeId,
          existingKey: ex.key,
          existingContent: ex.content,
          reason: 'conflicting-threshold',
          overlapTerms: Array.from(new Set([...sharedSymbols, ...sharedTokens])).slice(0, 8),
        });
      }
    }
  }

  return warnings;
}
