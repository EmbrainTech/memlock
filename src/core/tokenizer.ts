import type { TokenCountBreakdown } from './types.js';

export const HARD_ANCHOR_TOKEN_CAP = 280;

const CJK_CHAR_RE = /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;
const TOKEN_SEGMENT_RE =
  /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]+|[A-Za-z0-9_]+|\r?\n|[ \t]+|[^\sA-Za-z0-9_\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]+/g;

function splitIdentifierParts(word: string): string[] {
  const parts: string[] = [];
  for (const seg of word.split('_')) {
    if (seg.length === 0) continue;
    const camelSplit = seg.replace(/([a-z0-9])([A-Z])/g, '$1\0$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1\0$2');
    for (const sub of camelSplit.split('\0')) {
      if (sub.length > 0) parts.push(sub);
    }
  }
  return parts.length > 0 ? parts : [word];
}

function countPunctuationCluster(cluster: string, conservative: boolean): number {
  if (cluster.length === 0) return 0;
  let count = 0;
  let i = 0;
  while (i < cluster.length) {
    const ch = cluster[i]!;
    let j = i + 1;
    while (j < cluster.length && cluster[j] === ch) {
      j++;
    }
    const runLen = j - i;
    if (conservative) {
      count += Math.ceil(runLen / 2);
    } else {
      count += Math.ceil(runLen / 3);
    }
    i = j;
  }
  return count;
}

export function countBpeApproxTokens(text: string): number {
  if (text.length === 0) return 0;
  let tokens = 0;
  const matches = text.match(TOKEN_SEGMENT_RE);
  if (!matches) return 0;

  for (const seg of matches) {
    const first = seg[0]!;
    if (seg === '\n' || seg === '\r\n') {
      tokens += 1;
    } else if (first === ' ' || first === '\t') {
      if (seg.length > 4) {
        tokens += Math.floor(seg.length / 4);
      }
    } else if (CJK_CHAR_RE.test(first)) {
      tokens += Math.ceil(seg.length * 1.5);
    } else if (/^[A-Za-z0-9_]+$/.test(seg)) {
      const parts = splitIdentifierParts(seg);
      for (const part of parts) {
        tokens += Math.max(1, Math.ceil(part.length / 4));
      }
    } else {
      tokens += countPunctuationCluster(seg, false);
    }
  }
  return tokens;
}

export function countConservativeTokens(text: string): number {
  if (text.length === 0) return 0;
  let tokens = 0;
  const matches = text.match(TOKEN_SEGMENT_RE);
  if (!matches) return 0;

  for (const seg of matches) {
    const first = seg[0]!;
    if (seg === '\n' || seg === '\r\n') {
      tokens += 1;
    } else if (first === ' ' || first === '\t') {
      if (seg.length > 3) {
        tokens += Math.floor(seg.length / 3);
      }
    } else if (CJK_CHAR_RE.test(first)) {
      tokens += seg.length * 2;
    } else if (/^[A-Za-z0-9_]+$/.test(seg)) {
      const subParts = seg.split(/(_)/);
      for (const part of subParts) {
        if (part.length === 0) continue;
        if (part === '_') {
          tokens += 1;
        } else {
          const camelParts = splitIdentifierParts(part);
          for (const cp of camelParts) {
            tokens += Math.max(1, Math.ceil(cp.length / 3));
          }
        }
      }
    } else {
      tokens += countPunctuationCluster(seg, true);
    }
  }
  return tokens;
}

export function countTokens(text: string): TokenCountBreakdown {
  const bpeApprox = countBpeApproxTokens(text);
  const conservative = countConservativeTokens(text);
  return {
    tokens: Math.max(bpeApprox, conservative),
    bpeApprox,
    conservative,
  };
}

function adjustSurrogateBoundary(text: string, idx: number): number {
  if (idx <= 0 || idx >= text.length) return idx;
  const prevCode = text.charCodeAt(idx - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    return idx - 1;
  }
  return idx;
}

function findMaxPrefixLength(text: string, maxTokens: number, suffix: string): number {
  let lo = 0;
  let hi = text.length;
  let best = 0;
  while (lo <= hi) {
    const midRaw = (lo + hi) >>> 1;
    const mid = adjustSurrogateBoundary(text, midRaw);
    const candidate = text.slice(0, mid) + suffix;
    if (countTokens(candidate).tokens <= maxTokens) {
      best = mid;
      lo = midRaw + 1;
    } else {
      hi = midRaw - 1;
    }
  }
  return best;
}

export function truncateToTokenBudget(text: string, maxTokens: number, suffix = '...'): string {
  if (maxTokens <= 0 || text.length === 0) return '';
  if (countTokens(text).tokens <= maxTokens) return text;

  let effectiveSuffix = '';
  if (suffix.length > 0 && countTokens(suffix).tokens <= maxTokens) {
    effectiveSuffix = suffix;
  } else if (countTokens('...').tokens <= maxTokens) {
    effectiveSuffix = '...';
  }

  let best = findMaxPrefixLength(text, maxTokens, effectiveSuffix);
  if (best === 0 && effectiveSuffix.length > 0) {
    effectiveSuffix = '';
    best = findMaxPrefixLength(text, maxTokens, '');
  }
  if (best === 0) return '';

  let result = text.slice(0, best).trimEnd() + effectiveSuffix;
  while (result.length > 0 && countTokens(result).tokens > maxTokens) {
    best = adjustSurrogateBoundary(text, Math.max(0, best - 1));
    if (best === 0) {
      result = '';
      break;
    }
    result = text.slice(0, best).trimEnd() + effectiveSuffix;
  }
  return result;
}
