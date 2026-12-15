import * as fs from 'node:fs';
import * as path from 'node:path';
import { compileTailAnchor } from '../core/anchor.js';
import { MemlockDag } from '../core/dag.js';
import { scrubText } from '../core/scrub.js';
import { MemlockStore } from '../core/store.js';
import {
  applySyncManifest,
  exportSyncManifest,
  readSyncManifest,
  writeManifestAtomic,
} from '../core/sync.js';
import type {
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

export const CLI_VERSION = '1.0.0';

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
}

function getDbPath(dir: string): string {
  const memlockDir = path.join(path.resolve(dir), '.memlock');
  fs.mkdirSync(memlockDir, { recursive: true });
  return path.join(memlockDir, 'brain.db');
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

export function formatHelpText(): string {
  return [
    `memlock v${CLI_VERSION} — Cross-agent lossless anti-amnesia exoskeleton`,
    '',
    'Usage:',
    '  memlock <command> [options]',
    '',
    'Commands:',
    '  init         [--dir <path>] [--tools <csv|all>] [--dry-run] [--force] [--json]',
    '  pin          --kind <kind> --content <text> [--key <k>] [--branch <b>] [--tool <t>] [--scrub] [--dir <path>] [--json]',
    '  recall       <query> [--limit <n>] [--branch <b>] [--kind <k>] [--include-archived] [--dir <path>] [--json]',
    '  anchor       [--max-tokens <n>] [--branch <b>] [--quiet] [--dir <path>] [--json]',
    '  checkpoint   [--label <text>] [--branch <b>] [--tool <t>] [--quiet] [--dir <path>] [--json]',
    '  dag          <timeline|diff|fork|merge|verify> [--branch <b>] [--from <ref>] [--to <ref>] [--limit <n>] [--dir <path>] [--json]',
    '  sync         <export|import|roundtrip> [--file <path>] [--tool <t>] [--since <seq>] [--dir <path>] [--json]',
    '  doctor       [--dir <path>] [--json]',
    '  mcp          [--dir <path>]',
    '  bench        [--seed <n>] [--tokens <n>] [--interval <n>] [--json] [--markdown]',
    '',
    'Options:',
    '  -h, --help     Show help',
    '  -v, --version  Show version',
  ].join('\n');
}

function withStore<T>(dir: string, fn: (store: MemlockStore) => T): T {
  const dbPath = getDbPath(dir);
  const store = new MemlockStore(dbPath);
  try {
    return fn(store);
  } finally {
    store.close();
  }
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
  const json = getBooleanFlag(parsed, 'json');

  const result = initAdapters({ dir, tools, dryRun, force });
  if (json) {
    out(JSON.stringify(result, null, 2));
  } else {
    const modeLabel = dryRun ? ' (dry-run)' : '';
    out(`memlock init${modeLabel}: ${result.dir}`);
    for (const f of result.files) {
      out(`  [${f.action}] ${f.relativePath} (${f.tool})`);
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
  const key = getStringFlag(parsed, 'key');
  const branch = getStringFlag(parsed, 'branch');
  const tool = parseTool(getStringFlag(parsed, 'tool'), 'cli');
  const scrub = getBooleanFlag(parsed, 'scrub');
  const json = getBooleanFlag(parsed, 'json');

  const content = scrub ? scrubText(rawContent, dir).sanitized : rawContent;

  const node = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    return dag.append({
      kind,
      content,
      key,
      branch,
      tool,
    });
  });

  if (json) {
    out(JSON.stringify(node, null, 2));
  } else {
    out(
      `[${node.seq}] ${node.id.slice(0, 8)} ${node.kind} (${node.branch}) ${node.content}`,
    );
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
  const json = getBooleanFlag(parsed, 'json');

  const result = withStore(dir, (store) =>
    store.recall({
      query,
      limit,
      branch,
      kind,
      includeArchived,
    }),
  );

  if (json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(
      `Recall "${result.query}": ${result.totalHits} hits in ${result.elapsedMs.toFixed(3)}ms`,
    );
    for (const m of result.matches) {
      out(
        `  [${m.seq}] ${m.id.slice(0, 8)} ${m.kind} (${m.matchMode}) ${m.content}`,
      );
    }
  }
  return 0;
}

function handleAnchor(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const maxTokens = getNumberFlag(parsed, 'max-tokens');
  const branch = getStringFlag(parsed, 'branch');
  const quiet = getBooleanFlag(parsed, 'quiet');
  const json = getBooleanFlag(parsed, 'json');
  const includeChecksum = !getBooleanFlag(parsed, 'no-checksum');

  const ledger = withStore(dir, (store) =>
    compileTailAnchor(store, { maxTokens, branch, includeChecksum }),
  );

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

function handleCheckpoint(
  parsed: ParsedCliArgs,
  out: (s: string) => void,
): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const label =
    getStringFlag(parsed, 'label') ??
    (parsed.positionals.slice(1).join(' ').trim() || 'checkpoint');
  const branch = getStringFlag(parsed, 'branch');
  const tool = parseTool(getStringFlag(parsed, 'tool'), 'cli');
  const quiet = getBooleanFlag(parsed, 'quiet');
  const json = getBooleanFlag(parsed, 'json');

  const node = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    return dag.createCheckpoint(label, branch, tool);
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

  const payload = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    switch (sub) {
      case 'timeline': {
        const nodes = dag.timeline(branch, limit);
        return { action: 'timeline', branch: branch ?? 'main', nodes };
      }
      case 'diff': {
        const fromRef = getStringFlag(parsed, 'from') ?? parsed.positionals[2];
        const toRef = getStringFlag(parsed, 'to') ?? parsed.positionals[3];
        if (!fromRef || !toRef) {
          throw new Error('dag diff requires --from <ref> and --to <ref>');
        }
        return dag.diff(fromRef, toRef);
      }
      case 'fork': {
        const newBranch = branch ?? parsed.positionals[2];
        if (!newBranch) {
          throw new Error('dag fork requires --branch <name> or <name>');
        }
        const fromRef = getStringFlag(parsed, 'from') ?? parsed.positionals[3];
        return dag.forkBranch(newBranch, fromRef);
      }
      case 'merge': {
        const sourceBranch =
          getStringFlag(parsed, 'from') ?? parsed.positionals[2];
        const targetBranch =
          getStringFlag(parsed, 'to') ?? branch ?? parsed.positionals[3];
        if (!sourceBranch) {
          throw new Error('dag merge requires --from <sourceBranch>');
        }
        return dag.mergeBranch(sourceBranch, targetBranch, tool);
      }
      case 'verify': {
        return dag.verifyIntegrity();
      }
      default:
        throw new Error(
          `Unknown dag subcommand "${sub}". Expected: timeline | diff | fork | merge | verify`,
        );
    }
  });

  if (json) {
    out(JSON.stringify(payload, null, 2));
  } else {
    out(JSON.stringify(payload, null, 2));
  }
  return 0;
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

  const result = withStore(dir, (store) => {
    switch (sub) {
      case 'export': {
        const manifest = exportSyncManifest(store, tool, sinceSeq);
        writeManifestAtomic(filePath, manifest);
        return {
          action: 'export',
          file: filePath,
          cursorSeq: manifest.cursorSeq,
          nodeCount: manifest.nodes.length,
        };
      }
      case 'import': {
        const manifest = readSyncManifest(filePath);
        const applied = applySyncManifest(store, manifest);
        return { action: 'import', file: filePath, ...applied };
      }
      case 'roundtrip': {
        const manifest = exportSyncManifest(store, tool, sinceSeq);
        writeManifestAtomic(filePath, manifest);
        const reloaded = readSyncManifest(filePath);
        const applied = applySyncManifest(store, reloaded);
        return {
          action: 'roundtrip',
          file: filePath,
          exportedNodes: manifest.nodes.length,
          ...applied,
        };
      }
      default:
        throw new Error(
          `Unknown sync subcommand "${sub}". Expected: export | import | roundtrip`,
        );
    }
  });

  if (json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(JSON.stringify(result, null, 2));
  }
  return 0;
}

function handleDoctor(parsed: ParsedCliArgs, out: (s: string) => void): number {
  const dir = path.resolve(getStringFlag(parsed, 'dir') ?? process.cwd());
  const json = getBooleanFlag(parsed, 'json');
  const dbPath = getDbPath(dir);

  const report = withStore(dir, (store) => {
    const dag = new MemlockDag(store);
    const stats = store.getStats();
    const integrity = dag.verifyIntegrity();
    const anchor = compileTailAnchor(store);

    const nodes = store.listNodes({ limit: 100_000 });
    const privacyFindings: Array<{ nodeId: string; rules: string[] }> = [];
    for (const node of nodes) {
      const res = scrubText(node.content);
      if (!res.clean) {
        privacyFindings.push({
          nodeId: node.id,
          rules: res.findings.map((f) => f.rule),
        });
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
    out(`  fts5: ${report.fts5Available ? 'ok' : 'unavailable'}`);
    out(
      `  dag: ok=${report.integrity.ok} nodes=${report.integrity.nodeCount} cycles=${report.integrity.cycleDetected}`,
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
  const json = getBooleanFlag(parsed, 'json');
  const markdown = getBooleanFlag(parsed, 'markdown');

  const runnerMod = await import('../../bench/runner.js');

  const report = await runnerMod.runBenchmarkSuite({
    seed,
    targetTokens,
    compactionIntervalTokens,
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
