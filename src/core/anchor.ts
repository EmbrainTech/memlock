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
}

function tryTruncateCandidate(
  committedLines: string[],
  prefix: string,
  committedItems: string[],
  rawItemText: string,
  nodeId: string,
  maxTokens: number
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
      const candidateLine = `${prefix}: ${[...committedItems, piece].join('; ')}`;
      const candidateDoc = [...committedLines, candidateLine].join('\n');
      if (countTokens(candidateDoc).tokens <= maxTokens) {
        bestLen = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    if (bestLen >= 1) {
      const result = rawItemText.slice(0, bestLen).trimEnd() + suffix;
      const verifyDoc = [...committedLines, `${prefix}: ${[...committedItems, result].join('; ')}`].join('\n');
      if (countTokens(verifyDoc).tokens <= maxTokens) {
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

  let chkRow = store.db
    .prepare("SELECT id FROM dag_nodes WHERE kind = 'checkpoint' AND branch = ? ORDER BY seq DESC LIMIT 1")
    .get(branch) as Record<string, unknown> | undefined;
  if (!chkRow) {
    chkRow = store.db
      .prepare("SELECT id FROM dag_nodes WHERE kind = 'checkpoint' ORDER BY seq DESC LIMIT 1")
      .get() as Record<string, unknown> | undefined;
  }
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

  const rows = store.db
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
      WHERE a.status = 'active'
      ORDER BY a.priority DESC, a.updated_at_ms DESC, a.hlc_ts DESC
    `
    )
    .all() as Array<Record<string, unknown>>;

  const allActive: ActiveStateRecord[] = rows.map((row) => ({
    stateKey: rowString(row, 'state_key'),
    kind: rowString(row, 'kind') as ActiveStateRecord['kind'],
    content: rowString(row, 'content'),
    priority: rowNumber(row, 'priority', 50),
    status: 'active',
    nodeId: rowString(row, 'node_id'),
    hlcTs: rowString(row, 'hlc_ts'),
    updatedAtMs: rowNumber(row, 'updated_at_ms'),
    branch: rowString(row, 'node_branch', 'main'),
  }));

  const branchGoals = allActive.filter(
    (i) => i.kind === 'goal' && (i.branch === branch || i.stateKey === `goal:${branch}`)
  );
  const fallbackGoals = branchGoals.length > 0 ? branchGoals : allActive.filter((i) => i.kind === 'goal');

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

  const lines: string[] = [];
  if (countTokens(header).tokens <= maxTokens) {
    lines.push(header);
  } else {
    const truncatedHeader = truncateToTokenBudget(header, maxTokens, '');
    const tok = countTokens(truncatedHeader);
    const totalActive =
      fallbackGoals.length + rules.length + deadends.length + todos.length + anchors.length;
    counts.omittedItems = totalActive;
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
    { prefix: 'G', countKey: 'goals', items: fallbackGoals },
    { prefix: 'R', countKey: 'rules', items: rules },
    { prefix: 'X', countKey: 'deadends', items: deadends },
    { prefix: 'T', countKey: 'todos', items: todos },
    { prefix: 'A', countKey: 'anchors', items: anchors },
  ];

  let budgetExhausted = false;
  for (const tier of tiers) {
    if (tier.items.length === 0) continue;
    if (budgetExhausted) {
      counts.omittedItems += tier.items.length;
      continue;
    }

    const packedItems: string[] = [];
    for (let idx = 0; idx < tier.items.length; idx++) {
      const item = tier.items[idx]!;
      const itemText = normalizeInline(item.content);
      if (itemText.length === 0) continue;

      const candidateLine = `${tier.prefix}: ${[...packedItems, itemText].join('; ')}`;
      const candidateDoc = [...lines, candidateLine].join('\n');

      if (countTokens(candidateDoc).tokens <= maxTokens) {
        packedItems.push(itemText);
        counts[tier.countKey] += 1;
      } else {
        const truncated = tryTruncateCandidate(
          lines,
          tier.prefix,
          packedItems,
          itemText,
          item.nodeId,
          maxTokens
        );
        if (truncated !== null) {
          packedItems.push(truncated);
          counts[tier.countKey] += 1;
          counts.truncatedItems += 1;
          counts.omittedItems += tier.items.length - idx - 1;
          budgetExhausted = true;
          break;
        } else {
          counts.omittedItems += tier.items.length - idx;
          budgetExhausted = true;
          break;
        }
      }
    }

    if (packedItems.length > 0) {
      lines.push(`${tier.prefix}: ${packedItems.join('; ')}`);
    }
  }

  if (config?.includeChecksum) {
    const chkLine = `CHK: ${checksum}`;
    const candidateDoc = [...lines, chkLine].join('\n');
    if (countTokens(candidateDoc).tokens <= maxTokens) {
      lines.push(chkLine);
    }
  }

  let text = lines.join('\n');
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
