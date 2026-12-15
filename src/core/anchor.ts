import { createHash } from 'node:crypto';
import { MemlockStore, rowNullableString, rowNumber, rowString } from './store.js';
import { HARD_ANCHOR_TOKEN_CAP, countTokens, truncateToTokenBudget } from './tokenizer.js';
import type {
  ActiveStateRecord,
  AnchorBudgetConfig,
  AnchorSectionCounts,
  TailAnchorLedger,
} from './types.js';

const NEGATION_RE = /\b(NEVER|FORBIDDEN|MUST\s+NOT|DO\s+NOT|PROHIBITED)\b|禁止|严禁|绝不|不得/i;

function formatBranch24(branch: string): string {
  if (branch.length <= 24) return branch;
  return branch.slice(0, 21) + '...';
}

function normalizeInline(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function computeStateChecksum(
  branch: string,
  headId: string | null,
  chkId: string | null,
  items: ActiveStateRecord[]
): string {
  const payload = JSON.stringify({
    branch,
    headId,
    chkId,
    items: items.map((i) => [i.stateKey, i.nodeId, i.hlcTs]),
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 8);
}

interface TierSpec {
  prefix: 'G' | 'R' | 'X' | 'T' | 'A';
  countKey: 'goals' | 'rules' | 'deadends' | 'todos' | 'anchors';
  items: ActiveStateRecord[];
  packed: string[];
  nextIdx: number;
  truncated: boolean;
}

function renderLedgerLines(
  header: string,
  tiers: readonly TierSpec[],
  overflowTrailer: string | null,
  chkLine: string | null
): string {
  const lines: string[] = [header];
  for (const tier of tiers) {
    if (tier.packed.length > 0) {
      lines.push(`${tier.prefix}: ${tier.packed.join('; ')}`);
    }
  }
  if (overflowTrailer) {
    lines.push(overflowTrailer);
  }
  if (chkLine) {
    lines.push(chkLine);
  }
  return lines.join('\n');
}

function formatOverflowTrailer(tiers: readonly TierSpec[]): string | null {
  const parts: string[] = [];
  for (const tier of tiers) {
    const remaining = tier.items.length - tier.nextIdx;
    if (remaining > 0) {
      parts.push(`+${remaining}${tier.prefix}`);
    }
  }
  if (parts.length === 0) return null;
  return `[${parts.join(' ')} omitted -> memlock_recall]`;
}

function tryTruncateForTier(
  header: string,
  tiers: readonly TierSpec[],
  tier: TierSpec,
  rawItemText: string,
  nodeId: string,
  budgetLimit: number,
  overflowReserveLine: string | null,
  chkLine: string | null
): string | null {
  const shortId = nodeId.slice(0, 8);
  const suffixes = [`... [+${shortId}]`, '...'];

  for (const suffix of suffixes) {
    let lo = 1;
    let hi = rawItemText.length;
    let bestLen = 0;

    while (lo <= hi) {
      let mid = (lo + hi) >>> 1;
      if (mid > 0 && mid < rawItemText.length) {
        const code = rawItemText.charCodeAt(mid - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
          mid -= 1;
        }
      }
      if (mid < 1) {
        lo = 1;
        break;
      }
      const piece = rawItemText.slice(0, mid).trimEnd() + suffix;
      tier.packed.push(piece);
      const doc = renderLedgerLines(header, tiers, overflowReserveLine, chkLine);
      tier.packed.pop();

      if (countTokens(doc).tokens <= budgetLimit) {
        bestLen = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (bestLen >= 1) {
      const result = rawItemText.slice(0, bestLen).trimEnd() + suffix;
      tier.packed.push(result);
      const verifyDoc = renderLedgerLines(header, tiers, overflowReserveLine, chkLine);
      tier.packed.pop();
      if (countTokens(verifyDoc).tokens <= budgetLimit) {
        return result;
      }
    }
  }

  return null;
}

export function compileTailAnchor(
  store: MemlockStore,
  config?: AnchorBudgetConfig
): TailAnchorLedger {
  const requested = config?.maxTokens ?? HARD_ANCHOR_TOKEN_CAP;
  const maxTokens = Math.min(HARD_ANCHOR_TOKEN_CAP, Math.max(0, Math.floor(requested)));
  const branch = config?.branch ?? 'main';

  const headRow = store.db
    .prepare('SELECT head_id FROM branch_heads WHERE branch = ?')
    .get(branch) as Record<string, unknown> | undefined;
  const headId = headRow ? rowNullableString(headRow, 'head_id') : null;

  const chkRow = store.db
    .prepare("SELECT id FROM dag_nodes WHERE kind = 'checkpoint' AND branch = ? ORDER BY seq DESC LIMIT 1")
    .get(branch) as Record<string, unknown> | undefined;
  const chkId = chkRow ? rowNullableString(chkRow, 'id') : null;

  const counts: AnchorSectionCounts = {
    goals: 0,
    rules: 0,
    deadends: 0,
    todos: 0,
    anchors: 0,
    truncatedItems: 0,
    omittedItems: 0,
  };

  if (maxTokens <= 0) {
    return {
      text: '',
      tokens: 0,
      maxTokens: 0,
      bpeApproxTokens: 0,
      conservativeTokens: 0,
      branch,
      headId,
      checksum: '00000000',
      counts,
    };
  }

  // Strictly scoped by branch — never leaks active state across branches
  const rows = store.db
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
      WHERE status = 'active'
        AND branch = ?
      ORDER BY priority DESC, updated_at_ms DESC, hlc_ts DESC
    `
    )
    .all(branch) as Array<Record<string, unknown>>;

  const allActive: ActiveStateRecord[] = rows.map((row) => ({
    stateKey: rowString(row, 'state_key'),
    kind: rowString(row, 'kind') as ActiveStateRecord['kind'],
    content: rowString(row, 'content'),
    priority: rowNumber(row, 'priority', 50),
    status: 'active',
    nodeId: rowString(row, 'node_id'),
    hlcTs: rowString(row, 'hlc_ts'),
    updatedAtMs: rowNumber(row, 'updated_at_ms'),
    branch: rowString(row, 'branch', branch),
  }));

  const goals = allActive.filter((i) => i.kind === 'goal');
  const rules = allActive
    .filter((i) => i.kind === 'rule')
    .sort((a, b) => {
      const aNeg = NEGATION_RE.test(a.content) ? 1 : 0;
      const bNeg = NEGATION_RE.test(b.content) ? 1 : 0;
      if (bNeg !== aNeg) return bNeg - aNeg;
      if (b.priority !== a.priority) return b.priority - a.priority;
      return b.updatedAtMs - a.updatedAtMs;
    });
  const deadends = allActive.filter((i) => i.kind === 'deadend');
  const todos = allActive.filter((i) => i.kind === 'todo');
  const anchors = allActive.filter((i) => i.kind === 'anchor');

  const checksum = computeStateChecksum(branch, headId, chkId, allActive);
  const displayBranch = formatBranch24(branch);
  const head8 = headId ? headId.slice(0, 8) : 'none';
  const chk8 = chkId ? chkId.slice(0, 8) : 'none';
  const header = `[MEMLOCK ANCHOR | b:${displayBranch} | h:${head8} | c:${chk8}]`;
  const chkLine = config?.includeChecksum ? `CHK: ${checksum}` : null;

  if (countTokens(header).tokens > maxTokens) {
    const truncatedHeader = truncateToTokenBudget(header, maxTokens, '');
    const tok = countTokens(truncatedHeader);
    counts.omittedItems = goals.length + rules.length + deadends.length + todos.length + anchors.length;
    return {
      text: truncatedHeader,
      tokens: tok.tokens,
      maxTokens,
      bpeApproxTokens: tok.bpeApprox,
      conservativeTokens: tok.conservative,
      branch,
      headId,
      checksum,
      counts,
    };
  }

  const tiers: TierSpec[] = [
    { prefix: 'G', countKey: 'goals', items: goals, packed: [], nextIdx: 0, truncated: false },
    { prefix: 'R', countKey: 'rules', items: rules, packed: [], nextIdx: 0, truncated: false },
    { prefix: 'X', countKey: 'deadends', items: deadends, packed: [], nextIdx: 0, truncated: false },
    { prefix: 'T', countKey: 'todos', items: todos, packed: [], nextIdx: 0, truncated: false },
    { prefix: 'A', countKey: 'anchors', items: anchors, packed: [], nextIdx: 0, truncated: false },
  ];

  // Fast path: check if EVERYTHING fits cleanly with zero omission or truncation
  const fullDocLines: string[] = [header];
  for (const tier of tiers) {
    const cleanItems = tier.items.map((i) => normalizeInline(i.content)).filter((s) => s.length > 0);
    if (cleanItems.length > 0) {
      fullDocLines.push(`${tier.prefix}: ${cleanItems.join('; ')}`);
    }
  }
  if (chkLine) fullDocLines.push(chkLine);
  const fullDocText = fullDocLines.join('\n');
  const fullDocTok = countTokens(fullDocText);

  if (fullDocTok.tokens <= maxTokens) {
    for (const tier of tiers) {
      const cleanItems = tier.items.map((i) => normalizeInline(i.content)).filter((s) => s.length > 0);
      counts[tier.countKey] = cleanItems.length;
    }
    return {
      text: fullDocText,
      tokens: fullDocTok.tokens,
      maxTokens,
      bpeApproxTokens: fullDocTok.bpeApprox,
      conservativeTokens: fullDocTok.conservative,
      branch,
      headId,
      checksum,
      counts,
    };
  }

  // Overflow path: reserve room for trailer + optional checksum, then do 2-pass fair packing
  const reserveTrailer = '[+99R +99X +99T +99A omitted -> memlock_recall]';
  const effectiveChk =
    chkLine && countTokens(`${header}\n${chkLine}`).tokens <= maxTokens ? chkLine : null;
  const trailerFits =
    countTokens(`${header}\n${reserveTrailer}${effectiveChk ? `\n${effectiveChk}` : ''}`).tokens <=
    maxTokens;

  const tryPackNextItem = (
    tier: TierSpec,
    budgetCap: number,
    allowTruncate: boolean,
    reserveForTrailer: boolean
  ): boolean => {
    while (tier.nextIdx < tier.items.length) {
      const item = tier.items[tier.nextIdx]!;
      const itemText = normalizeInline(item.content);
      if (itemText.length === 0) {
        tier.nextIdx += 1;
        continue;
      }

      const willHaveRemainingAfter =
        tiers.some((t) => (t === tier ? t.items.length - (t.nextIdx + 1) > 0 : t.items.length - t.nextIdx > 0));
      const activeTrailer =
        reserveForTrailer && trailerFits && willHaveRemainingAfter ? reserveTrailer : null;

      tier.packed.push(itemText);
      const docTokens = countTokens(
        renderLedgerLines(header, tiers, activeTrailer, effectiveChk)
      ).tokens;
      if (docTokens <= budgetCap) {
        tier.nextIdx += 1;
        counts[tier.countKey] += 1;
        return true;
      }
      tier.packed.pop();

      if (allowTruncate) {
        const truncated = tryTruncateForTier(
          header,
          tiers,
          tier,
          itemText,
          item.nodeId,
          budgetCap,
          reserveForTrailer && trailerFits ? reserveTrailer : null,
          effectiveChk
        );
        if (truncated !== null) {
          tier.packed.push(truncated);
          tier.nextIdx += 1;
          tier.truncated = true;
          counts[tier.countKey] += 1;
          counts.truncatedItems += 1;
          return true;
        }
      }
      return false;
    }
    return false;
  };

  if (maxTokens >= 110) {
    // Pass 1: Minimum Tier Reservation so 50 rules or a 50KB rule cannot starve Deadends & Todos
    const currentTokens = () =>
      countTokens(
        renderLedgerLines(header, tiers, trailerFits ? reserveTrailer : null, effectiveChk)
      ).tokens;

    const remainingTotal = () => Math.max(0, maxTokens - currentTokens());

    const goalTier = tiers[0]!;
    const ruleTier = tiers[1]!;
    const deadendTier = tiers[2]!;
    const todoTier = tiers[3]!;
    const anchorTier = tiers[4]!;

    const hasDeadends = deadendTier.items.length > 0;
    const hasTodos = todoTier.items.length > 0;
    const lowerReserve = (hasDeadends ? 30 : 0) + (hasTodos ? 30 : 0);

    // 1a. Guarantee Goal (capped so it leaves space for R + X + T when present)
    if (goalTier.items.length > 0) {
      const goalMax = Math.min(maxTokens, currentTokens() + Math.max(24, remainingTotal() - lowerReserve - (ruleTier.items.length > 0 ? 50 : 0)));
      tryPackNextItem(goalTier, goalMax, true, true);
    }

    // 1b. Guarantee top critical Rules (leaving room for at least 1 deadend & 1 todo)
    if (ruleTier.items.length > 0) {
      const ruleFloorCap = Math.max(currentTokens() + 24, maxTokens - lowerReserve);
      // Pack up to 2 top rules (or truncate the 1st huge rule within floor cap)
      const firstPacked = tryPackNextItem(ruleTier, ruleFloorCap, true, true);
      if (firstPacked && !ruleTier.truncated && ruleTier.nextIdx < ruleTier.items.length) {
        tryPackNextItem(ruleTier, ruleFloorCap, false, true);
      }
    }

    // 1c. Guarantee at least 1 Deadend when present
    if (hasDeadends) {
      const deadendCap = Math.max(currentTokens() + 18, maxTokens - (hasTodos ? 30 : 0));
      tryPackNextItem(deadendTier, deadendCap, true, true);
    }

    // 1d. Guarantee at least 1 Todo when present
    if (hasTodos) {
      tryPackNextItem(todoTier, maxTokens, true, true);
    }

    // 1e. Guarantee at least 1 Anchor if room remains cleanly
    if (anchorTier.items.length > 0) {
      tryPackNextItem(anchorTier, maxTokens, false, true);
    }

    // Pass 2: Greedily pack remaining budget in strict priority order (G -> R -> X -> T -> A)
    for (const tier of tiers) {
      if (tier.truncated) continue;
      while (tier.nextIdx < tier.items.length) {
        const packed = tryPackNextItem(tier, maxTokens, true, true);
        if (!packed || tier.truncated) break;
      }
    }
  } else {
    // Tight budget (<110 tokens): straight priority order
    for (const tier of tiers) {
      while (tier.nextIdx < tier.items.length) {
        const packed = tryPackNextItem(tier, maxTokens, true, false);
        if (!packed || tier.truncated) break;
      }
    }
  }

  for (const tier of tiers) {
    counts.omittedItems += Math.max(0, tier.items.length - tier.nextIdx);
  }

  // Emit exact compact overflow trailer if any items were omitted and it fits inside maxTokens
  let finalTrailer = formatOverflowTrailer(tiers);
  if (finalTrailer) {
    const withTrailer = renderLedgerLines(header, tiers, finalTrailer, effectiveChk);
    if (countTokens(withTrailer).tokens > maxTokens) {
      const withTrailerNoChk = renderLedgerLines(header, tiers, finalTrailer, null);
      if (countTokens(withTrailerNoChk).tokens <= maxTokens) {
        const text = withTrailerNoChk;
        const finalTokens = countTokens(text);
        return {
          text,
          tokens: finalTokens.tokens,
          maxTokens,
          bpeApproxTokens: finalTokens.bpeApprox,
          conservativeTokens: finalTokens.conservative,
          branch,
          headId,
          checksum,
          counts,
        };
      }
      finalTrailer = null;
    }
  }

  let text = renderLedgerLines(header, tiers, finalTrailer, effectiveChk);
  if (countTokens(text).tokens > maxTokens) {
    text = renderLedgerLines(header, tiers, finalTrailer, null);
  }
  if (countTokens(text).tokens > maxTokens) {
    text = truncateToTokenBudget(text, maxTokens, '');
  }

  const finalTokens = countTokens(text);
  return {
    text,
    tokens: finalTokens.tokens,
    maxTokens,
    bpeApproxTokens: finalTokens.bpeApprox,
    conservativeTokens: finalTokens.conservative,
    branch,
    headId,
    checksum,
    counts,
  };
}
