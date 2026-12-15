import * as fs from 'node:fs';
import * as path from 'node:path';

export const SUPPORTED_ADAPTER_TOOLS = [
  'claude-code',
  'codex-cli',
  'cursor',
  'opencode',
  'gemini-cli',
] as const;

export type AdapterTool = (typeof SUPPORTED_ADAPTER_TOOLS)[number];

export interface PlannedFileChange {
  path: string;
  relativePath: string;
  tool: AdapterTool;
  action: 'create' | 'update' | 'unchanged';
  changed: boolean;
  before: string | null;
  after: string;
}

export interface InitAdapterOptions {
  dir: string;
  tools?: AdapterTool[];
  dryRun?: boolean;
  force?: boolean;
  bin?: string;
}

export interface InitPlanResult {
  dir: string;
  tools: AdapterTool[];
  dryRun: boolean;
  changed: boolean;
  commandMode: 'binary' | 'npx';
  files: PlannedFileChange[];
}

export class MemlockConfigParseError extends Error {
  readonly code = 'MEMLOCK_CONFIG_PARSE_ERROR' as const;

  constructor(message: string) {
    super(
      message.startsWith('MEMLOCK_CONFIG_PARSE_ERROR')
        ? message
        : `MEMLOCK_CONFIG_PARSE_ERROR: ${message}`,
    );
    this.name = 'MemlockConfigParseError';
  }
}

interface CommandResolution {
  mode: 'binary' | 'npx';
  command: string;
  baseArgs: string[];
  cliPrefix: string;
}

const UNSAFE_BIN_RE = /[;&|`$<>\r\n'"]/;
const NPX_CACHE_RE = /[\\/]_npx[\\/]/i;

function quoteShellExecutable(exe: string): string {
  if (/\s/.test(exe)) {
    return `"${exe}"`;
  }
  return exe;
}

function hasInstalledBinaryOnPath(dir: string): boolean {
  // Never persist an ephemeral npm _npx binary path into permanent project hooks
  const invokedScript = process.argv[1] ?? '';
  if (NPX_CACHE_RE.test(invokedScript)) {
    return false;
  }

  const isWin = process.platform === 'win32';
  const localCandidates = isWin
    ? [path.join(dir, 'node_modules', '.bin', 'memlock.cmd'), path.join(dir, 'node_modules', '.bin', 'memlock.exe')]
    : [path.join(dir, 'node_modules', '.bin', 'memlock')];
  for (const c of localCandidates) {
    if (fs.existsSync(c)) return true;
  }

  const rawPath = process.env.PATH ?? '';
  const sep = path.delimiter;
  const exts = isWin ? ['.cmd', '.exe', '.bat'] : [''];
  for (const entry of rawPath.split(sep)) {
    const trimmed = entry.trim();
    if (!trimmed || NPX_CACHE_RE.test(trimmed)) continue;
    for (const ext of exts) {
      try {
        if (fs.existsSync(path.join(trimmed, `memlock${ext}`))) {
          return true;
        }
      } catch {
        // ignore unreadable PATH segment
      }
    }
  }
  return false;
}

export function resolveMemlockCommand(dir: string, binOverride?: string): CommandResolution {
  if (binOverride !== undefined && binOverride.trim().length > 0) {
    const bin = binOverride.trim();
    if (UNSAFE_BIN_RE.test(bin)) {
      throw new Error(
        `MEMLOCK_INVALID_BIN: Unsafe shell metacharacters are not allowed in --bin ("${bin}")`,
      );
    }
    if (bin === 'npx') {
      return {
        mode: 'npx',
        command: 'npx',
        baseArgs: ['-y', 'memlock'],
        cliPrefix: 'npx -y memlock',
      };
    }
    return {
      mode: 'binary',
      command: bin,
      baseArgs: [],
      cliPrefix: quoteShellExecutable(bin),
    };
  }

  if (hasInstalledBinaryOnPath(dir)) {
    return {
      mode: 'binary',
      command: 'memlock',
      baseArgs: [],
      cliPrefix: 'memlock',
    };
  }

  return {
    mode: 'npx',
    command: 'npx',
    baseArgs: ['-y', 'memlock'],
    cliPrefix: 'npx -y memlock',
  };
}

const MD_BEGIN = '<!-- memlock:begin -->';
const MD_END = '<!-- memlock:end -->';
const TOML_BEGIN = '# memlock:begin';
const TOML_END = '# memlock:end';

function buildMdProtocolLines(cliPrefix: string): string {
  return [
    MD_BEGIN,
    '## Memlock Lossless Memory Protocol',
    '',
    'Before starting substantive work or immediately after context compaction:',
    `1. Load the <=280-token active tail ledger via \`memlock_anchor\` (MCP), \`.memlock/ANCHOR.md\`, or \`${cliPrefix} anchor\`.`,
    `2. Use \`memlock_recall\` (MCP) or \`${cliPrefix} recall "<query>"\` for sub-ms verbatim recall of past rules, CJK compounds, and code symbols.`,
    '3. Persist new goals, negative guardrails (`rule`), dead-ends (`deadend`), decisions, and completed tasks (`done`) via `memlock_pin` (scrubbed by default).',
    '4. Create checkpoints before risky refactors or compaction via `memlock_dag` (`action: "checkpoint"`).',
    MD_END,
  ].join('\n');
}

const CURSOR_RULE_HEADER = [
  '---',
  'description: Memlock lossless anti-amnesia exoskeleton memory protocol',
  'alwaysApply: true',
  '---',
  '',
].join('\n');

function buildCodexTomlBlock(cmd: CommandResolution): string {
  const args = [...cmd.baseArgs, 'mcp', '--dir', '.'];
  return [
    TOML_BEGIN,
    '[mcp_servers.memlock]',
    `command = ${JSON.stringify(cmd.command)}`,
    `args = [${args.map((a) => JSON.stringify(a)).join(', ')}]`,
    'enabled = true',
    TOML_END,
  ].join('\n');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function parseJsonObject(raw: string, relPath: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new MemlockConfigParseError(`Invalid JSON in ${relPath}: ${reason}`);
  }
  if (!isPlainObject(parsed)) {
    throw new MemlockConfigParseError(
      `Expected top-level JSON object in ${relPath}`,
    );
  }
  return parsed;
}

function upsertMarkerBlock(
  existing: string | null,
  beginMarker: string,
  endMarker: string,
  block: string,
  relPath: string,
): string {
  if (existing === null || existing.length === 0) {
    return `${block}\n`;
  }

  const beginIdx = existing.indexOf(beginMarker);
  const endIdx = existing.indexOf(endMarker);

  if (beginIdx !== -1 || endIdx !== -1) {
    if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
      throw new MemlockConfigParseError(
        `Malformed memlock markers in ${relPath}`,
      );
    }
    const before = existing.slice(0, beginIdx);
    const after = existing.slice(endIdx + endMarker.length);
    return `${before}${block}${after}`;
  }

  const prefix = existing.endsWith('\n') ? existing : `${existing}\n`;
  return `${prefix}${block}\n`;
}

function upsertCodexToml(
  existing: string | null,
  relPath: string,
  tomlBlock: string,
  force: boolean,
): string {
  if (existing === null || existing.length === 0) {
    return `${tomlBlock}\n`;
  }

  const beginIdx = existing.indexOf(TOML_BEGIN);
  const endIdx = existing.indexOf(TOML_END);
  if (beginIdx !== -1 || endIdx !== -1) {
    if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
      throw new MemlockConfigParseError(
        `Malformed memlock markers in ${relPath}`,
      );
    }
    const before = existing.slice(0, beginIdx);
    const after = existing.slice(endIdx + TOML_END.length);
    return `${before}${tomlBlock}${after}`;
  }

  const sectionRegex = /^[ \t]*\[mcp_servers\.memlock\][ \t]*$/m;
  const match = sectionRegex.exec(existing);
  if (match) {
    if (!force) {
      throw new MemlockConfigParseError(
        `[mcp_servers.memlock] already exists in ${relPath} outside memlock markers; pass --force to replace`,
      );
    }
    const start = match.index;
    const rest = existing.slice(start + match[0].length);
    const nextTableMatch = /\r?\n[ \t]*\[/.exec(rest);
    const end = nextTableMatch
      ? start + match[0].length + nextTableMatch.index + 1
      : existing.length;
    const before = existing.slice(0, start).replace(/\s+$/, '');
    const after = existing.slice(end).replace(/^\s+/, '');
    const parts: string[] = [];
    if (before.length > 0) parts.push(before);
    parts.push(tomlBlock);
    if (after.length > 0) parts.push(after);
    return `${parts.join('\n\n')}\n`;
  }

  const prefix = existing.endsWith('\n') ? existing : `${existing}\n`;
  return `${prefix}${tomlBlock}\n`;
}

function upsertCursorRule(existing: string | null, mdProtocolLines: string, force: boolean): string {
  if (existing === null || existing.length === 0) {
    return `${CURSOR_RULE_HEADER}${mdProtocolLines}\n`;
  }
  const beginIdx = existing.indexOf(MD_BEGIN);
  const endIdx = existing.indexOf(MD_END);
  if (beginIdx !== -1 || endIdx !== -1) {
    return upsertMarkerBlock(
      existing,
      MD_BEGIN,
      MD_END,
      mdProtocolLines,
      '.cursor/rules/memlock.mdc',
    );
  }
  if (force) {
    return `${CURSOR_RULE_HEADER}${mdProtocolLines}\n`;
  }
  const prefix = existing.endsWith('\n') ? existing : `${existing}\n`;
  return `${prefix}${mdProtocolLines}\n`;
}

function mergeJsonKey(
  existing: string | null,
  relPath: string,
  containerKey: string,
  entryKey: string,
  entryValue: Record<string, unknown>,
  force: boolean,
): string {
  const root: Record<string, unknown> =
    existing === null ? {} : parseJsonObject(existing, relPath);

  const existingContainer = root[containerKey];
  if (existingContainer !== undefined && !isPlainObject(existingContainer)) {
    throw new MemlockConfigParseError(
      `Expected "${containerKey}" to be a JSON object in ${relPath}`,
    );
  }

  const container: Record<string, unknown> = existingContainer
    ? cloneJson(existingContainer)
    : {};

  const currentEntry = container[entryKey];
  if (currentEntry !== undefined && !force && deepEqual(currentEntry, entryValue)) {
    return existing ?? `${JSON.stringify(root, null, 2)}\n`;
  }

  if (currentEntry !== undefined && deepEqual(currentEntry, entryValue)) {
    return existing ?? `${JSON.stringify(root, null, 2)}\n`;
  }

  container[entryKey] = cloneJson(entryValue);
  const nextRoot: Record<string, unknown> = {
    ...root,
    [containerKey]: container,
  };
  return `${JSON.stringify(nextRoot, null, 2)}\n`;
}

interface ClaudeHookCommand {
  type: 'command';
  command: string;
}

interface ClaudeHookBucketEntry {
  matcher?: string;
  hooks: ClaudeHookCommand[];
}

function mergeClaudeSettings(
  existing: string | null,
  relPath: string,
  cliPrefix: string,
  force: boolean,
): string {
  const root: Record<string, unknown> =
    existing === null ? {} : parseJsonObject(existing, relPath);

  const rawHooks = root.hooks;
  if (rawHooks !== undefined && !isPlainObject(rawHooks)) {
    throw new MemlockConfigParseError(
      `Expected "hooks" to be an object in ${relPath}`,
    );
  }

  const hooksObj: Record<string, unknown> = rawHooks ? cloneJson(rawHooks) : {};

  const desiredBuckets: Record<'SessionStart' | 'PreCompact', ClaudeHookBucketEntry> = {
    SessionStart: {
      matcher: 'compact|startup|resume',
      hooks: [{ type: 'command', command: `${cliPrefix} hook session-start --dir .` }],
    },
    PreCompact: {
      hooks: [
        {
          type: 'command',
          command: `${cliPrefix} hook pre-compact --tool claude-code --dir .`,
        },
      ],
    },
  };

  let mutated = existing === null;

  for (const eventName of ['SessionStart', 'PreCompact'] as const) {
    const rawBucket = hooksObj[eventName];
    if (rawBucket !== undefined && !Array.isArray(rawBucket)) {
      throw new MemlockConfigParseError(
        `Expected "hooks.${eventName}" to be an array in ${relPath}`,
      );
    }

    const bucket: unknown[] = rawBucket ? [...rawBucket] : [];
    for (let i = 0; i < bucket.length; i++) {
      const entry = bucket[i];
      if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) {
        throw new MemlockConfigParseError(
          `Malformed hook entry at hooks.${eventName}[${i}] in ${relPath}; expected { matcher?, hooks: [...] }`,
        );
      }
      for (let j = 0; j < entry.hooks.length; j++) {
        if (!isPlainObject(entry.hooks[j])) {
          throw new MemlockConfigParseError(
            `Malformed inner hook at hooks.${eventName}[${i}].hooks[${j}] in ${relPath}`,
          );
        }
      }
    }

    const desired = desiredBuckets[eventName];
    const desiredCommand = desired.hooks[0]!.command;

    const existingIdx = bucket.findIndex((entry) => {
      if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) return false;
      return entry.hooks.some(
        (h) => isPlainObject(h) && h.command === desiredCommand,
      );
    });

    if (existingIdx === -1) {
      bucket.push(cloneJson(desired));
      hooksObj[eventName] = bucket;
      mutated = true;
    } else if (force && !deepEqual(bucket[existingIdx], desired)) {
      bucket[existingIdx] = cloneJson(desired);
      hooksObj[eventName] = bucket;
      mutated = true;
    } else if (!Object.prototype.hasOwnProperty.call(hooksObj, eventName)) {
      hooksObj[eventName] = bucket;
      mutated = true;
    }
  }

  if (!mutated && existing !== null) {
    return existing;
  }

  const nextRoot: Record<string, unknown> = {
    ...root,
    hooks: hooksObj,
  };
  return `${JSON.stringify(nextRoot, null, 2)}\n`;
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = Math.random().toString(16).slice(2, 10);
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? String((err as { code?: unknown }).code)
            : '';
        const retryable =
          code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!retryable || attempt === maxAttempts - 1) {
          throw err;
        }
        const delayMs = 15 * (attempt + 1);
        const waitBuf = new Int32Array(new SharedArrayBuffer(4));
        Atomics.wait(waitBuf, 0, 0, delayMs);
      }
    }
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export function normalizeAdapterTools(tools?: readonly string[]): AdapterTool[] {
  if (!tools || tools.length === 0) {
    return [...SUPPORTED_ADAPTER_TOOLS];
  }
  const seen = new Set<AdapterTool>();
  const validSet = new Set<string>(SUPPORTED_ADAPTER_TOOLS);
  for (const raw of tools) {
    const t = raw.trim();
    if (!t) continue;
    if (t === 'all') {
      for (const s of SUPPORTED_ADAPTER_TOOLS) seen.add(s);
      continue;
    }
    if (!validSet.has(t)) {
      throw new Error(
        `Unsupported adapter tool "${t}". Supported: ${SUPPORTED_ADAPTER_TOOLS.join(', ')}`,
      );
    }
    seen.add(t as AdapterTool);
  }
  return seen.size > 0 ? [...seen] : [...SUPPORTED_ADAPTER_TOOLS];
}

export function initAdapters(opts: InitAdapterOptions): InitPlanResult {
  const dir = path.resolve(opts.dir);
  const tools = normalizeAdapterTools(opts.tools);
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const cmd = resolveMemlockCommand(dir, opts.bin);
  const mcpArgs = [...cmd.baseArgs, 'mcp', '--dir', '.'];
  const mdProtocolLines = buildMdProtocolLines(cmd.cliPrefix);
  const codexTomlBlock = buildCodexTomlBlock(cmd);

  const diskBefore = new Map<string, string | null>();
  const virtualContent = new Map<string, string>();
  const primaryTool = new Map<string, AdapterTool>();
  const orderedRelPaths: string[] = [];

  const readCurrent = (relPath: string): string | null => {
    if (virtualContent.has(relPath)) {
      return virtualContent.get(relPath)!;
    }
    const absPath = path.join(dir, relPath);
    if (!fs.existsSync(absPath)) {
      if (!diskBefore.has(relPath)) diskBefore.set(relPath, null);
      return null;
    }
    const raw = fs.readFileSync(absPath, 'utf8');
    if (!diskBefore.has(relPath)) diskBefore.set(relPath, raw);
    return raw;
  };

  const stageUpdate = (
    relPath: string,
    tool: AdapterTool,
    computeNext: (current: string | null) => string,
  ): void => {
    const current = readCurrent(relPath);
    const next = computeNext(current);
    virtualContent.set(relPath, next);
    if (!primaryTool.has(relPath)) {
      primaryTool.set(relPath, tool);
      orderedRelPaths.push(relPath);
    }
  };

  for (const tool of tools) {
    switch (tool) {
      case 'claude-code':
        stageUpdate('.mcp.json', tool, (cur) =>
          mergeJsonKey(
            cur,
            '.mcp.json',
            'mcpServers',
            'memlock',
            {
              type: 'stdio',
              command: cmd.command,
              args: mcpArgs,
            },
            force,
          ),
        );
        stageUpdate('.claude/settings.json', tool, (cur) =>
          mergeClaudeSettings(cur, '.claude/settings.json', cmd.cliPrefix, force),
        );
        stageUpdate('CLAUDE.md', tool, (cur) =>
          upsertMarkerBlock(cur, MD_BEGIN, MD_END, mdProtocolLines, 'CLAUDE.md'),
        );
        break;

      case 'codex-cli':
        stageUpdate('.codex/config.toml', tool, (cur) =>
          upsertCodexToml(cur, '.codex/config.toml', codexTomlBlock, force),
        );
        stageUpdate('AGENTS.md', tool, (cur) =>
          upsertMarkerBlock(cur, MD_BEGIN, MD_END, mdProtocolLines, 'AGENTS.md'),
        );
        break;

      case 'cursor':
        stageUpdate('.cursor/mcp.json', tool, (cur) =>
          mergeJsonKey(
            cur,
            '.cursor/mcp.json',
            'mcpServers',
            'memlock',
            {
              command: cmd.command,
              args: mcpArgs,
            },
            force,
          ),
        );
        stageUpdate('.cursor/rules/memlock.mdc', tool, (cur) =>
          upsertCursorRule(cur, mdProtocolLines, force),
        );
        break;

      case 'opencode':
        stageUpdate('opencode.json', tool, (cur) =>
          mergeJsonKey(
            cur,
            'opencode.json',
            'mcp',
            'memlock',
            {
              type: 'local',
              command: [cmd.command, ...mcpArgs],
              enabled: true,
            },
            force,
          ),
        );
        stageUpdate('AGENTS.md', tool, (cur) =>
          upsertMarkerBlock(cur, MD_BEGIN, MD_END, mdProtocolLines, 'AGENTS.md'),
        );
        break;

      case 'gemini-cli':
        stageUpdate('.gemini/settings.json', tool, (cur) =>
          mergeJsonKey(
            cur,
            '.gemini/settings.json',
            'mcpServers',
            'memlock',
            {
              command: cmd.command,
              args: mcpArgs,
            },
            force,
          ),
        );
        stageUpdate('GEMINI.md', tool, (cur) =>
          upsertMarkerBlock(cur, MD_BEGIN, MD_END, mdProtocolLines, 'GEMINI.md'),
        );
        break;
    }
  }

  const files: PlannedFileChange[] = [];
  let anyChanged = false;

  for (const relPath of orderedRelPaths) {
    const absPath = path.join(dir, relPath);
    const before = diskBefore.get(relPath) ?? null;
    const after = virtualContent.get(relPath)!;
    const changed = before !== after;
    const action: PlannedFileChange['action'] =
      before === null ? 'create' : changed ? 'update' : 'unchanged';

    if (changed) {
      anyChanged = true;
      if (!dryRun) {
        writeFileAtomicSync(absPath, after);
      }
    }

    files.push({
      path: absPath,
      relativePath: relPath,
      tool: primaryTool.get(relPath)!,
      action,
      changed,
      before,
      after,
    });
  }

  return {
    dir,
    tools,
    dryRun,
    changed: anyChanged,
    commandMode: cmd.mode,
    files,
  };
}
