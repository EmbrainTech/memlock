import * as fs from 'node:fs';
import * as path from 'node:path';
import { compileTailAnchor } from '../core/anchor.js';
import { detectRuleConflicts } from '../core/conflicts.js';
import { MemlockDag } from '../core/dag.js';
import { ingestWorkspace } from '../core/ingest.js';
import { scrubMetadata, scrubText } from '../core/scrub.js';
import { MemlockStore } from '../core/store.js';
import {
  applySyncManifest,
  exportSyncManifest,
  readSyncManifest,
  writeManifestAtomic,
} from '../core/sync.js';
import type {
  ConflictWarning,
  NodeKind,
  SupportedTool,
} from '../core/types.js';
import { initAdapters, type AdapterTool } from '../init/adapters.js';
import { runMcpServer } from '../mcp/server.js';
import {
  getBooleanFlag,
  getNumberFlag,
  getStringFlag,
  parseCliArgs,
  type ParsedCliArgs,
} from './args.js';

export const CLI_VERSION = '1.0.1';

const VALID_KINDS = new Set<NodeKind>([
  'goal',
  'rule',
  'todo',
  'done',
  'deadend',
  'decision',
  'anchor',
  'checkpoint',
  'event',
]);

const VALID_TOOLS = new Set<SupportedTool>([
  'claude-code',
  'codex-cli',
  'cursor',
  'opencode',
  'gemini-cli',
  'cli',
  'mcp',
]);

export interface CliIo {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  stdinText?: string;
}

function getMemlockDir(dir: string): string {
  return path.join(path.resolve(dir), '.memlock');
}

function getDbPath(dir: string, ensureDir = true): string {
  const memlockDir = getMemlockDir(dir);
  if (ensureDir) {
    fs.mkdirSync(memlockDir, { recursive: true });
  }
  return path.join(memlockDir, 'brain.db');
}

function writeAnchorMarkdownAtomic(dir: string, store: MemlockStore, branch = 'main'): string | null {
  const ledger = compileTailAnchor(store, { branch, includeChecksum: true });
  if (
    ledger.counts.goals +
      ledger.counts.rules +
      ledger.counts.deadends +
      ledger.counts.todos +
      ledger.counts.anchors ===
    0
  ) {
    return null;
  }
  const anchorPath = path.join(getMemlockDir(dir), 'ANCHOR.md');
  const content = `# Memlock Active Tail Anchor (${ledger.branch})\n\n\`\`\`text\n${ledger.text}\n\`\`\`\n`;
  try {
    fs.mkdirSync(path.dirname(anchorPath), { recursive: true });
    if (fs.existsSync(anchorPath) && fs.readFileSync(anchorPath, 'utf8') === content) {
      return anchorPath;
    }
    const tmpPath = `${anchorPath}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    try {
      fs.renameSync(tmpPath, anchorPath);
    } catch {
      try {
        fs.writeFileSync(anchorPath, content, 'utf8');
      } finally {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      }
    }
    return anchorPath;
  } catch {
    return null;
  }
}

function parseTool(raw: string | undefined, fallback: SupportedTool = 'cli'): SupportedTool {
  if (!raw) return fallback;
  if (!VALID_TOOLS.has(raw as SupportedTool)) {
    throw new Error(
      `Invalid --tool "${raw}". Expected one of: ${[...VALID_TOOLS].join(', ')}`,
    );
  }
  return raw as SupportedTool;
}

function parseKind(raw: string | undefined): NodeKind {
  if (!raw || !VALID_KINDS.has(raw as NodeKind)) {
    throw new Error(
      `Invalid or missing --kind "${raw ?? ''}". Expected one of: ${[...VALID_KINDS].join(', ')}`,
    );
  }
  return raw as NodeKind;
}

function renderTokenMeter(tokens: number, maxTokens: number): string {
  const width = 20;
  const ratio = maxTokens > 0 ? Math.min(1, tokens / maxTokens) : 0;
  const filled = Math.round(ratio * width);
  const bar = '#'.repeat(filled) + '-'.repeat(width - filled);
  const pct = maxTokens > 0 ? ((tokens / maxTokens) * 100).toFixed(1) : '0.0';
  return `[${bar}] ${tokens}/${maxTokens} (${pct}%)`;
}

export function formatHelpText(): string {
  return [
    `memlock v${CLI_VERSION} — Cross-agent lossless anti-amnesia exoskeleton`,
    '',
    'Usage:',
    '  memlock <command> [options]',
    '',
    'Commands:',
    '  init         [--dir <path>] [--tools <csv|all>] [--import] [--dry-run] [--force] [--json]',
    '  pin          --kind <kind> --content <text> [--key <k>] [--branch <b>] [--supersedes <id|key>] [--no-scrub] [--tool <t>] [--dir <path>] [--json]',
    '  recall       <query> [--limit <n>] [--branch <b>] [--kind <k>] [--include-archived] [--include-superseded] [--dir <path>] [--json]',
    '  anchor       [--max-tokens <n>] [--branch <b>] [--quiet] [--dir <path>] [--json]',
    '  status       [--branch <b>] [--dir <path>] [--json]',
    '  ls           [--branch <b>] [--kind <k>] [--status <active|done|archived>] [--dir <path>] [--json]',
    '  archive      <key|id> [--branch <b>] [--dir <path>] [--json]',
    '  import       [--dir <path>] [--branch <b>] [--transcript <path>] [--no-git] [--no-docs] [--no-scrub] [--json]',
    '  ingest       (alias of import)',
    '  hook         <session-start|pre-compact> [--dir <path>] [--branch <b>] [--format <plain|claude-hook-json>] [--tool <t>] [--transcript <path>]',
    '  checkpoint   [--label <text>] [--branch <b>] [--tool <t>] [--quiet] [--dir <path>] [--json]',
    '  dag          <timeline|diff|fork|merge|verify> [--branch <b>] [--from <ref>] [--to <ref>] [--limit <n>] [--dir <path>] [--json]',
    '  sync         <export|import|roundtrip> [--file <path>] [--tool <t>] [--since <seq>] [--dir <path>] [--json]',
    '  doctor       [--dir <path>] [--json]',
    '  mcp          [--dir <path>]',
    '  bench        [--seed <n>] [--tokens <n>] [--interval <n>] [--skip-scale] [--json] [--markdown]',
    '',
    'Options:',
    '  -h, --help     Show help',
    '  -v, --version  Show version',
  ].join('\n');
}

function withStore<T>(dir: string, fn: (store: MemlockStore) => T): T {
  const dbPath = getDbPath(dir, true);
  const store = new MemlockStore(dbPath);
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

function countAddedLines(before: string | null, after: string): number {
  const afterLines = after.length === 0 ? 0 : after.split(/\r?\n/).length;
  if (before === null) return afterLines;
  const beforeLines = before.length === 0 ? 0 : before.split(/\r?\n/).length;
  return Math.max(0, afterLines - beforeLines);
}

function handleInit(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const toolsFlag = getStringFlag(parsed, 'tools');
  const tools = toolsFlag
    ? (toolsFlag
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0) as AdapterTool[])
    : undefined;
  const dryRun = getBooleanFlag(parsed, 'dry-run');
  const force = getBooleanFlag(parsed, 'force');
  const shouldImport = getBooleanFlag(parsed, 'import');
  const binOverride = getStringFlag(parsed, 'bin');
  const json = getBooleanFlag(parsed, 'json');

  const result = initAdapters({ dir, tools, dryRun, force, bin: binOverride });

  let importSummary: ReturnType<typeof ingestWorkspace> | undefined;
  if (shouldImport && !dryRun) {
    importSummary = withStore(dir, (store) => {
      const dag = new MemlockDag(store);
      const res = ingestWorkspace(store, dag, { dir, branch: 'main', tool: 'cli', scrub: true });
      writeAnchorMarkdownAtomic(dir, store, 'main');
      return res;
    });
  }

  if (json) {
    // Never dump raw before/after user config contents to stdout (prevents leaking unrelated secrets!)
    const safeSummary = {
      dir: result.dir,
      tools: result.tools,
      dryRun: result.dryRun,
      changed: result.changed,
      commandMode: result.commandMode,
      files: result.files.map((f) => ({
        tool: f.tool,
        path: f.relativePath,
        status: f.action,
        changed: f.changed,
        addedLines: countAddedLines(f.before, f.after),
      })),
      ...(importSummary ? { imported: importSummary } : {}),
    };
    out(JSON.stringify(safeSummary, null, 2));
  } else {
    const modeLabel = dryRun ? ' (dry-run)' : '';
    out(`memlock init${modeLabel}: ${result.dir}`);
    for (const f of result.files) {
      out(`  [${f.action}] ${f.relativePath} (${f.tool})`);
    }
    if (importSummary) {
      out(
        `  [import] captured ${importSummary.importedCount} items (${importSummary.skippedDuplicates} duplicates skipped) from ${importSummary.scannedSources.join(', ') || 'workspace'}`,
      );
    }
  }
  return 0;
}

function handlePin(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const kind = parseKind(getStringFlag(parsed, 'kind'));
  const rawContent =
    getStringFlag(parsed, 'content') ??
    parsed.positionals.slice(1).join(' ').trim();
  if (!rawContent) {
    throw new Error('Missing --content <text> for pin');
  }
  const rawKey = getStringFlag(parsed, 'key');
  const branch = getStringFlag(parsed, 'branch') ?? 'main';
  const tool = parseTool(getStringFlag(parsed, 'tool'), 'cli');
  const supersedes = getStringFlag(parsed, 'supersedes');
  // Scrubbing is ON by default for content, key, and metadata; pass --no-scrub to opt out
  const shouldScrub = !getBooleanFlag(parsed, 'no-scrub');
  const json = getBooleanFlag(parsed, 'json');

  const contentScrub = shouldScrub ? scrubText(rawContent, dir) : null;
  const keyScrub = shouldScrub && rawKey !== undefined ? scrubText(rawKey, dir) : null;
  const content = contentScrub ? contentScrub.sanitized : rawContent;
  const key = keyScrub ? keyScrub.sanitized : rawKey;
  const rawMeta: Record<string, unknown> = {};
  const metaScrub = shouldScrub ? scrubMetadata(rawMeta, dir) : null;
  const scrubFindings = [
    ...(contentScrub ? contentScrub.findings : []),
    ...(keyScrub ? keyScrub.findings : []),
    ...(metaScrub ? metaScrub.findings : []),
  ];

  const { node, conflicts } = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    const detected: ConflictWarning[] = detectRuleConflicts(store, {
      branch,
      kind,
      content,
      key,
      supersedes,
    });
    const appended = dag.append({
      kind,
      content,
      key,
      branch,
      tool,
      metadata: metaScrub ? metaScrub.sanitized : rawMeta,
      supersedes,
    });
    writeAnchorMarkdownAtomic(dir, store, branch);
    return { node: appended, conflicts: detected };
  });

  if (json) {
    const payload = {
      ...node,
      scrubbed: scrubFindings.length > 0,
      conflicts,
    };
    out(JSON.stringify(payload, null, 2));
  } else {
    out(
      `[${node.seq}] ${node.id.slice(0, 8)} ${node.kind} (${node.branch}) ${node.content}`,
    );
    if (scrubFindings.length > 0) {
      out(
        `  [scrub] redacted ${scrubFindings.length} sensitive match(es): ${scrubFindings.map((f) => f.rule).join(', ')}`,
      );
    }
    if (conflicts.length > 0) {
      for (const c of conflicts) {
        out(
          `  [conflict:${c.reason}] overlaps with ${c.existingNodeId.slice(0, 8)} (${c.existingKey}): "${c.existingContent}" -> pass --supersedes ${c.existingNodeId.slice(0, 8)} to replace`,
        );
      }
    }
  }
  return 0;
}

function handleRecall(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const query =
    getStringFlag(parsed, 'query') ??
    parsed.positionals.slice(1).join(' ').trim();
  if (!query) {
    throw new Error('Missing <query> for recall');
  }
  const limit = getNumberFlag(parsed, 'limit');
  const branch = getStringFlag(parsed, 'branch');
  const kindRaw = getStringFlag(parsed, 'kind');
  const kind = kindRaw ? parseKind(kindRaw) : undefined;
  const includeArchived = getBooleanFlag(parsed, 'include-archived');
  const includeSuperseded = getBooleanFlag(parsed, 'include-superseded');
  const json = getBooleanFlag(parsed, 'json');

  const result = withStore(dir, (store) =>
    store.recall({
      query,
      limit,
      branch,
      kind,
      includeArchived,
      includeSuperseded,
    }),
  );

  if (json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(
      `Recall "${result.query}": ${result.totalHits} hits in ${result.elapsedMs.toFixed(3)}ms`,
    );
    for (const m of result.matches) {
      const supTag = m.superseded ? ' [SUPERSEDED]' : '';
      out(
        `  [${m.seq}] ${m.id.slice(0, 8)} ${m.kind} (${m.matchMode})${supTag} ${m.content}`,
      );
    }
  }
  return 0;
}

function handleAnchor(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const maxTokens = getNumberFlag(parsed, 'max-tokens');
  const branch = getStringFlag(parsed, 'branch') ?? 'main';
  const quiet = getBooleanFlag(parsed, 'quiet');
  const json = getBooleanFlag(parsed, 'json');
  const includeChecksum = !getBooleanFlag(parsed, 'no-checksum');

  const ledger = withStore(dir, (store) => {
    const compiled = compileTailAnchor(store, { maxTokens, branch, includeChecksum });
    writeAnchorMarkdownAtomic(dir, store, branch);
    return compiled;
  });

  if (json) {
    out(JSON.stringify(ledger, null, 2));
  } else if (quiet) {
    if (ledger.text.length > 0) {
      out(ledger.text);
    }
  } else {
    if (ledger.text.length > 0) {
      out(ledger.text);
    }
    out(
      `-- tokens: ${ledger.tokens}/${ledger.maxTokens} (bpe=${ledger.bpeApproxTokens}, conservative=${ledger.conservativeTokens})`,
    );
  }
  return 0;
}

function handleStatus(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const branch = getStringFlag(parsed, 'branch') ?? 'main';
  const json = getBooleanFlag(parsed, 'json');

  const summary = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    const stats = store.getStats();
    const integrity = dag.verifyIntegrity();
    const branches = dag.listBranches();
    const active = store.listActiveState({ status: 'active', branch });
    const ledger = compileTailAnchor(store, { branch, includeChecksum: true });

    // Count active same-branch rule conflicts
    let conflictCount = 0;
    const activeRules = active.filter((a) => a.kind === 'rule');
    const seenPairs = new Set<string>();
    for (const rule of activeRules) {
      const warnings = detectRuleConflicts(store, {
        branch,
        kind: 'rule',
        content: rule.content,
        key: rule.stateKey.replace(/^rule:/, ''),
        excludeNodeId: rule.nodeId,
      });
      for (const w of warnings) {
        const pair = [rule.nodeId, w.existingNodeId].sort().join(':');
        if (!seenPairs.has(pair)) {
          seenPairs.add(pair);
          conflictCount += 1;
        }
      }
    }

    return {
      dir,
      dbPath: store.dbPath,
      branch,
      healthy: integrity.ok && stats.fts5Available && ledger.tokens <= 280,
      stats,
      integrity,
      branches,
      activeCountOnBranch: active.length,
      conflictCount,
      anchor: ledger,
    };
  });

  if (json) {
    out(JSON.stringify(summary, null, 2));
  } else {
    out(`memlock status (${summary.healthy ? 'HEALTHY' : 'ATTENTION'})`);
    out(`  db:       ${summary.dbPath} (${summary.stats.journalMode}, fts5=${summary.stats.fts5Available}, trigram=${summary.stats.trigramAvailable})`);
    out(`  branch:   ${summary.branch} (${summary.branches.length} total: ${summary.branches.map((b) => b.branch).join(', ') || 'none'})`);
    out(`  dag:      ${summary.stats.nodeCount} nodes | integrity=${summary.integrity.ok ? 'OK' : 'FAIL'} | active(${summary.branch})=${summary.activeCountOnBranch} | conflicts=${summary.conflictCount}`);
    out(`  budget:   ${renderTokenMeter(summary.anchor.tokens, summary.anchor.maxTokens)}`);
    out(`  sections: G:${summary.anchor.counts.goals} R:${summary.anchor.counts.rules} X:${summary.anchor.counts.deadends} T:${summary.anchor.counts.todos} A:${summary.anchor.counts.anchors} (omitted:${summary.anchor.counts.omittedItems})`);
  }
  return 0;
}

function handleLs(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const branch = getStringFlag(parsed, 'branch');
  const kindRaw = getStringFlag(parsed, 'kind');
  const kind = kindRaw ? parseKind(kindRaw) : undefined;
  const statusRaw = getStringFlag(parsed, 'status') ?? 'active';
  if (statusRaw !== 'active' && statusRaw !== 'done' && statusRaw !== 'archived') {
    throw new Error(`Invalid --status "${statusRaw}". Expected: active | done | archived`);
  }
  const json = getBooleanFlag(parsed, 'json');

  const items = withStore(dir, (store) =>
    store.listActiveState({ status: statusRaw, branch, kind }),
  );

  if (json) {
    out(JSON.stringify({ branch: branch ?? '*', status: statusRaw, count: items.length, items }, null, 2));
  } else {
    out(`Active state (${statusRaw}, branch=${branch ?? '*'}): ${items.length} item(s)`);
    for (const item of items) {
      out(
        `  ${item.nodeId.slice(0, 8)} [${item.kind}] (${item.branch}) ${item.stateKey} :: ${item.content}`,
      );
    }
  }
  return 0;
}

function handleArchive(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const target = getStringFlag(parsed, 'key') ?? parsed.positionals[1];
  if (!target) {
    throw new Error('Missing <key|id> for archive');
  }
  const branch = getStringFlag(parsed, 'branch');
  const json = getBooleanFlag(parsed, 'json');

  const archived = withStore(dir, (store) => {
    const ok = store.archiveState(target, branch);
    if (ok) {
      writeAnchorMarkdownAtomic(dir, store, branch ?? 'main');
    }
    return ok;
  });

  if (json) {
    out(JSON.stringify({ archived, target, branch: branch ?? '*' }, null, 2));
  } else if (archived) {
    out(`Archived "${target}"${branch ? ` on branch ${branch}` : ''}.`);
  } else {
    out(`No active entry matched "${target}"${branch ? ` on branch ${branch}` : ''}.`);
  }
  return archived ? 0 : 1;
}

function handleImport(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const branch = getStringFlag(parsed, 'branch') ?? 'main';
  const tool = parseTool(getStringFlag(parsed, 'tool'), 'cli');
  const transcriptPath = getStringFlag(parsed, 'transcript');
  const includeGit = !getBooleanFlag(parsed, 'no-git');
  const includeDocs = !getBooleanFlag(parsed, 'no-docs');
  const includeAssistant = getBooleanFlag(parsed, 'include-assistant');
  const scrub = !getBooleanFlag(parsed, 'no-scrub');
  const limit = getNumberFlag(parsed, 'limit');
  const json = getBooleanFlag(parsed, 'json');

  const result = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    const res = ingestWorkspace(store, dag, {
      dir,
      branch,
      tool,
      transcriptPath,
      includeDocs,
      includeGit,
      includeAssistant,
      scrub,
      maxItems: limit,
    });
    writeAnchorMarkdownAtomic(dir, store, branch);
    return res;
  });

  if (json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(
      `memlock import (${result.branch}): imported ${result.importedCount} item(s), skipped ${result.skippedDuplicates} duplicate(s)`,
    );
    out(`  sources: ${result.scannedSources.join(', ') || 'none'}`);
    for (const n of result.importedNodes.slice(0, 12)) {
      out(`  + [${n.kind}] ${n.id.slice(0, 8)} ${n.content}`);
    }
    if (result.importedNodes.length > 12) {
      out(`  ... and ${result.importedNodes.length - 12} more`);
    }
  }
  return 0;
}

function readHookStdinIfAvailable(io: CliIo, inputFlag?: string): string {
  if (inputFlag !== undefined) return inputFlag;
  if (io.stdinText !== undefined) return io.stdinText;
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function handleHook(parsed: ParsedCliArgs, out: (s: string) => void, io: CliIo): number {
  const sub = parsed.positionals[1];
  if (sub !== 'session-start' && sub !== 'pre-compact') {
    throw new Error('Missing or invalid hook event. Expected: session-start | pre-compact');
  }

  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const branch = getStringFlag(parsed, 'branch') ?? 'main';
  const format = getStringFlag(parsed, 'format') ?? 'plain';
  const maxTokens = getNumberFlag(parsed, 'max-tokens');
  const tool = parseTool(getStringFlag(parsed, 'tool'), 'claude-code');
  const dbPath = getDbPath(dir, false);

  if (sub === 'session-start') {
    // Stay completely quiet on an uninitialized project or empty DB
    if (!fs.existsSync(dbPath)) {
      return 0;
    }
    const store = new MemlockStore(dbPath);
    try {
      const active = store.listActiveState({ status: 'active', branch });
      if (active.length === 0) {
        return 0;
      }
      const ledger = compileTailAnchor(store, { maxTokens, branch, includeChecksum: true });
      writeAnchorMarkdownAtomic(dir, store, branch);
      if (format === 'claude-hook-json') {
        out(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'SessionStart',
              additionalContext: ledger.text,
            },
          }),
        );
      } else if (ledger.text.length > 0) {
        out(ledger.text);
      }
      return 0;
    } finally {
      store.close();
    }
  }

  // pre-compact hook
  const rawInput = readHookStdinIfAvailable(io, getStringFlag(parsed, 'input')).trim();
  let transcriptPath = getStringFlag(parsed, 'transcript');
  if (!transcriptPath && rawInput.length > 0) {
    try {
      const payload = JSON.parse(rawInput) as Record<string, unknown>;
      if (typeof payload.transcript_path === 'string' && payload.transcript_path.trim().length > 0) {
        transcriptPath = payload.transcript_path.trim();
      }
    } catch {
      // ignore non-JSON stdin gracefully
    }
  }

  const dbExists = fs.existsSync(dbPath);
  const hasTranscript = Boolean(transcriptPath && fs.existsSync(path.resolve(transcriptPath)));
  if (!dbExists && !hasTranscript) {
    // Quiet on empty project with no transcript
    return 0;
  }

  const captured = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    let importedCount = 0;
    if (hasTranscript && transcriptPath) {
      const ing = ingestWorkspace(store, dag, {
        dir,
        branch,
        tool,
        transcriptPath,
        includeDocs: false,
        includeGit: false,
        scrub: true,
      });
      importedCount = ing.importedCount;
    }
    const stats = store.getStats();
    if (stats.nodeCount === 0 && importedCount === 0) {
      return { checkpointId: null as string | null, importedCount: 0 };
    }
    const cp = dag.createCheckpoint('pre-compact', branch, tool);
    writeAnchorMarkdownAtomic(dir, store, branch);
    return { checkpointId: cp.id, importedCount };
  });

  if (getBooleanFlag(parsed, 'json')) {
    out(JSON.stringify({ event: 'pre-compact', branch, ...captured }, null, 2));
  }
  return 0;
}

function handleCheckpoint(
  parsed: ParsedCliArgs,
  out: (s: string) => void,
): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const label =
    getStringFlag(parsed, 'label') ??
    (parsed.positionals.slice(1).join(' ').trim() || 'checkpoint');
  const branch = getStringFlag(parsed, 'branch') ?? 'main';
  const tool = parseTool(getStringFlag(parsed, 'tool'), 'cli');
  const quiet = getBooleanFlag(parsed, 'quiet');
  const json = getBooleanFlag(parsed, 'json');

  const node = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    const cp = dag.createCheckpoint(label, branch, tool);
    writeAnchorMarkdownAtomic(dir, store, branch);
    return cp;
  });

  if (json) {
    out(JSON.stringify(node, null, 2));
  } else if (!quiet) {
    out(
      `Checkpoint [${node.seq}] ${node.id.slice(0, 8)} (${node.branch}): ${node.content}`,
    );
  }
  return 0;
}

function handleDag(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const sub = parsed.positionals[1];
  if (!sub) {
    throw new Error(
      'Missing dag subcommand. Expected: timeline | diff | fork | merge | verify',
    );
  }
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const branch = getStringFlag(parsed, 'branch');
  const limit = getNumberFlag(parsed, 'limit');
  const tool = parseTool(getStringFlag(parsed, 'tool'), 'cli');
  const json = getBooleanFlag(parsed, 'json');

  return withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    switch (sub) {
      case 'timeline': {
        const nodes = dag.timeline(branch, limit);
        const payload = { action: 'timeline', branch: branch ?? 'main', nodes };
        if (json) {
          out(JSON.stringify(payload, null, 2));
        } else {
          out(`DAG timeline (${branch ?? 'all'}): ${nodes.length} node(s)`);
          for (const n of nodes) {
            const sup = n.supersededBy ? ` [superseded->${n.supersededBy.slice(0, 8)}]` : '';
            out(`  [${n.seq}] ${n.id.slice(0, 8)} ${n.kind.padEnd(10)} (${n.branch}) ${n.content}${sup}`);
          }
        }
        return 0;
      }
      case 'diff': {
        const fromRef = getStringFlag(parsed, 'from') ?? parsed.positionals[2];
        const toRef = getStringFlag(parsed, 'to') ?? parsed.positionals[3];
        if (!fromRef || !toRef) {
          throw new Error('dag diff requires --from <ref> and --to <ref>');
        }
        const d = dag.diff(fromRef, toRef);
        if (json) {
          out(JSON.stringify(d, null, 2));
        } else {
          out(`DAG diff ${d.fromBranchOrId} .. ${d.toBranchOrId} (common ancestors: ${d.commonAncestors.length})`);
          for (const n of d.onlyInFrom) {
            out(`  - [${n.seq}] ${n.id.slice(0, 8)} ${n.kind} (${n.branch}) ${n.content}`);
          }
          for (const n of d.onlyInTo) {
            out(`  + [${n.seq}] ${n.id.slice(0, 8)} ${n.kind} (${n.branch}) ${n.content}`);
          }
        }
        return 0;
      }
      case 'fork': {
        const newBranch = branch ?? parsed.positionals[2];
        if (!newBranch) {
          throw new Error('dag fork requires --branch <name> or <name>');
        }
        const fromRef = getStringFlag(parsed, 'from') ?? parsed.positionals[3];
        const node = dag.forkBranch(newBranch, fromRef, tool);
        if (json) {
          out(JSON.stringify(node, null, 2));
        } else {
          out(`Forked branch "${node.branch}" at [${node.seq}] ${node.id.slice(0, 8)} (${node.content})`);
        }
        return 0;
      }
      case 'merge': {
        const sourceBranch =
          getStringFlag(parsed, 'from') ?? parsed.positionals[2];
        const targetBranch =
          getStringFlag(parsed, 'to') ?? branch ?? parsed.positionals[3] ?? 'main';
        if (!sourceBranch) {
          throw new Error('dag merge requires --from <sourceBranch>');
        }
        const node = dag.mergeBranch(sourceBranch, targetBranch, tool);
        writeAnchorMarkdownAtomic(dir, store, targetBranch);
        if (json) {
          out(JSON.stringify(node, null, 2));
        } else {
          out(
            `Merged "${sourceBranch}" -> "${targetBranch}" at [${node.seq}] ${node.id.slice(0, 8)} (${node.parents.length} parents)`,
          );
        }
        return 0;
      }
      case 'verify': {
        const integrity = dag.verifyIntegrity();
        if (json) {
          out(JSON.stringify(integrity, null, 2));
        } else {
          out(
            `DAG verify: ${integrity.ok ? 'OK' : 'FAILED'} (nodes=${integrity.nodeCount}, cycles=${integrity.cycleDetected}, missingEdges=${integrity.missingEdges}, brokenHeads=${integrity.brokenBranchHeads}, ftsDrift=${integrity.ftsDriftCount})`,
          );
        }
        return integrity.ok ? 0 : 1;
      }
      default:
        throw new Error(
          `Unknown dag subcommand "${sub}". Expected: timeline | diff | fork | merge | verify`,
        );
    }
  });
}

function handleSync(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const sub = parsed.positionals[1];
  if (!sub) {
    throw new Error('Missing sync subcommand. Expected: export | import | roundtrip');
  }
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const filePath = path.resolve(
    getStringFlag(parsed, 'file') ??
      path.join(dir, '.memlock', 'sync.manifest.json'),
  );
  const tool = parseTool(getStringFlag(parsed, 'tool'), 'cli');
  const sinceSeq = getNumberFlag(parsed, 'since');
  const json = getBooleanFlag(parsed, 'json');

  return withStore(dir, (store) => {
    switch (sub) {
      case 'export': {
        const manifest = exportSyncManifest(store, tool, sinceSeq);
        writeManifestAtomic(filePath, manifest);
        const res = {
          action: 'export',
          file: filePath,
          cursorSeq: manifest.cursorSeq,
          nodeCount: manifest.nodes.length,
        };
        if (json) {
          out(JSON.stringify(res, null, 2));
        } else {
          out(`Sync export: wrote ${res.nodeCount} node(s) (cursor=${res.cursorSeq}) -> ${res.file}`);
        }
        return 0;
      }
      case 'import': {
        const manifest = readSyncManifest(filePath);
        const applied = applySyncManifest(store, manifest);
        writeAnchorMarkdownAtomic(dir, store, 'main');
        const res = { action: 'import', file: filePath, ...applied };
        if (json) {
          out(JSON.stringify(res, null, 2));
        } else {
          out(
            `Sync import: +${applied.insertedNodes} inserted, ${applied.skippedDuplicates} duplicates skipped, ${applied.updatedBranches} branch(es) updated, ${applied.updatedActiveStates} active state(s) updated`,
          );
        }
        return 0;
      }
      case 'roundtrip': {
        const manifest = exportSyncManifest(store, tool, sinceSeq);
        writeManifestAtomic(filePath, manifest);
        const reloaded = readSyncManifest(filePath);
        const applied = applySyncManifest(store, reloaded);
        const res = {
          action: 'roundtrip',
          file: filePath,
          exportedNodes: manifest.nodes.length,
          ...applied,
        };
        if (json) {
          out(JSON.stringify(res, null, 2));
        } else {
          out(
            `Sync roundtrip: exported ${res.exportedNodes} node(s), verified idempotent replay (+${applied.insertedNodes} inserted, ${applied.skippedDuplicates} duplicates)`,
          );
        }
        return 0;
      }
      default:
        throw new Error(
          `Unknown sync subcommand "${sub}". Expected: export | import | roundtrip`,
        );
    }
  });
}

function handleDoctor(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const json = getBooleanFlag(parsed, 'json');
  const dbPath = getDbPath(dir, true);

  const report = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    const stats = store.getStats();
    const integrity = dag.verifyIntegrity();
    const anchor = compileTailAnchor(store);

    const nodes = store.listNodes({ limit: 100_000 });
    const privacyFindings: Array<{ nodeId: string; field: string; rules: string[] }> = [];
    for (const node of nodes) {
      const contentRes = scrubText(node.content);
      if (!contentRes.clean) {
        privacyFindings.push({
          nodeId: node.id,
          field: 'content',
          rules: contentRes.findings.map((f) => f.rule),
        });
      }
      if (node.key) {
        const keyRes = scrubText(node.key);
        if (!keyRes.clean) {
          privacyFindings.push({
            nodeId: node.id,
            field: 'key',
            rules: keyRes.findings.map((f) => f.rule),
          });
        }
      }
      const metaRaw = JSON.stringify(node.metadata ?? {});
      if (metaRaw.length > 2) {
        const metaRes = scrubText(metaRaw);
        if (!metaRes.clean) {
          privacyFindings.push({
            nodeId: node.id,
            field: 'metadata',
            rules: metaRes.findings.map((f) => f.rule),
          });
        }
      }
    }

    const ok =
      stats.journalMode.toLowerCase() === 'wal' &&
      stats.fts5Available &&
      integrity.ok &&
      anchor.tokens <= 280 &&
      privacyFindings.length === 0;

    return {
      ok,
      dir,
      dbPath,
      journalMode: stats.journalMode,
      walActive: stats.journalMode.toLowerCase() === 'wal',
      fts5Available: stats.fts5Available,
      trigramAvailable: stats.trigramAvailable,
      stats,
      integrity,
      anchorTokens: anchor.tokens,
      anchorMaxTokens: anchor.maxTokens,
      scannedNodes: nodes.length,
      privacyFindingsCount: privacyFindings.length,
      privacyFindings,
    };
  });

  if (json) {
    out(JSON.stringify(report, null, 2));
  } else {
    out(`memlock doctor: ${report.ok ? 'OK' : 'ISSUES FOUND'}`);
    out(`  db: ${report.dbPath}`);
    out(`  journal_mode: ${report.journalMode}`);
    out(`  fts5: ${report.fts5Available ? 'ok' : 'unavailable'} (trigram: ${report.trigramAvailable ? 'ok' : 'unavailable'})`);
    out(
      `  dag: ok=${report.integrity.ok} nodes=${report.integrity.nodeCount} cycles=${report.integrity.cycleDetected} ftsDrift=${report.integrity.ftsDriftCount}`,
    );
    out(`  anchor: ${report.anchorTokens}/${report.anchorMaxTokens} tokens`);
    out(
      `  privacy: scanned=${report.scannedNodes} findings=${report.privacyFindingsCount}`,
    );
  }
  return report.ok ? 0 : 1;
}

async function handleBench(
  parsed: ParsedCliArgs,
  out: (s: string) => void,
): Promise<number> {
  const seed = getNumberFlag(parsed, 'seed');
  const targetTokens = getNumberFlag(parsed, 'tokens');
  const compactionIntervalTokens = getNumberFlag(parsed, 'interval');
  const skipScaleCheck = getBooleanFlag(parsed, 'skip-scale');
  const json = getBooleanFlag(parsed, 'json');
  const markdown = getBooleanFlag(parsed, 'markdown');

  const runnerMod = await import('../../bench/runner.js');

  const report = await runnerMod.runBenchmarkSuite({
    seed,
    targetTokens,
    compactionIntervalTokens,
    skipScaleCheck,
  });

  if (json && !markdown) {
    out(JSON.stringify(report, null, 2));
  } else if (markdown) {
    out(runnerMod.formatBenchmarkMarkdown(report));
  } else {
    out(JSON.stringify(report, null, 2));
  }
  return 0;
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {},
): Promise<number> {
  const out = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const errOut =
    io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

  const parsed = parseCliArgs(argv);

  if (getBooleanFlag(parsed, 'version')) {
    out(CLI_VERSION);
    return 0;
  }

  const command = parsed.positionals[0];
  if (!command || getBooleanFlag(parsed, 'help')) {
    out(formatHelpText());
    return 0;
  }

  try {
    switch (command) {
      case 'init':
        return handleInit(parsed, out);
      case 'pin':
        return handlePin(parsed, out);
      case 'recall':
        return handleRecall(parsed, out);
      case 'anchor':
        return handleAnchor(parsed, out);
      case 'status':
        return handleStatus(parsed, out);
      case 'ls':
        return handleLs(parsed, out);
      case 'archive':
        return handleArchive(parsed, out);
      case 'import':
      case 'ingest':
        return handleImport(parsed, out);
      case 'hook':
        return handleHook(parsed, out, io);
      case 'checkpoint':
        return handleCheckpoint(parsed, out);
      case 'dag':
        return handleDag(parsed, out);
      case 'sync':
        return handleSync(parsed, out);
      case 'doctor':
        return handleDoctor(parsed, out);
      case 'mcp': {
        const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
        await runMcpServer({ dir });
        return 0;
      }
      case 'bench':
        return await handleBench(parsed, out);
      default:
        errOut(`Unknown command "${command}". Run "memlock --help" for usage.`);
        return 1;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errOut(`Error: ${message}`);
    return 1;
  }
}
