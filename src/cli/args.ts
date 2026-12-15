export interface ParsedCliArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const BOOLEAN_FLAGS = new Set([
  'dry-run',
  'force',
  'quiet',
  'json',
  'markdown',
  'scrub',
  'no-scrub',
  'help',
  'h',
  'version',
  'v',
  'include-archived',
  'include-superseded',
  'include-assistant',
  'no-checksum',
  'import',
  'no-git',
  'no-docs',
  'skip-scale',
]);

const VALUE_FLAGS = new Set([
  'dir',
  'tools',
  'kind',
  'content',
  'query',
  'key',
  'branch',
  'tool',
  'limit',
  'max-tokens',
  'label',
  'from',
  'to',
  'file',
  'since',
  'seed',
  'tokens',
  'interval',
  'supersedes',
  'transcript',
  'format',
  'status',
  'input',
  'bin',
]);

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      for (let j = i + 1; j < argv.length; j++) {
        positionals.push(argv[j]!);
      }
      break;
    }

    if (arg.startsWith('--')) {
      const raw = arg.slice(2);
      const eqIdx = raw.indexOf('=');
      if (eqIdx !== -1) {
        const key = raw.slice(0, eqIdx);
        const val = raw.slice(eqIdx + 1);
        flags[key] = val;
        continue;
      }

      if (BOOLEAN_FLAGS.has(raw)) {
        flags[raw] = true;
        continue;
      }

      const next = argv[i + 1];
      if (VALUE_FLAGS.has(raw)) {
        if (next !== undefined) {
          flags[raw] = next;
          i++;
        } else {
          flags[raw] = true;
        }
      } else if (next !== undefined && !next.startsWith('-')) {
        flags[raw] = next;
        i++;
      } else {
        flags[raw] = true;
      }
      continue;
    }

    if (arg.startsWith('-') && arg.length > 1) {
      const short = arg.slice(1);
      if (short === 'h') {
        flags.help = true;
      } else if (short === 'v') {
        flags.version = true;
      } else {
        for (const ch of short) {
          if (ch === 'h') flags.help = true;
          else if (ch === 'v') flags.version = true;
          else flags[ch] = true;
        }
      }
      continue;
    }

    positionals.push(arg);
  }

  return { positionals, flags };
}

export function getStringFlag(
  parsed: ParsedCliArgs,
  name: string,
): string | undefined {
  const val = parsed.flags[name];
  if (typeof val === 'string') return val;
  return undefined;
}

export function getBooleanFlag(
  parsed: ParsedCliArgs,
  name: string,
): boolean {
  const val = parsed.flags[name];
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const norm = val.trim().toLowerCase();
    return norm === 'true' || norm === '1' || norm === 'yes';
  }
  return false;
}

export function getNumberFlag(
  parsed: ParsedCliArgs,
  name: string,
): number | undefined {
  const raw = getStringFlag(parsed, name);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric value for --${name}: "${raw}"`);
  }
  return num;
}
