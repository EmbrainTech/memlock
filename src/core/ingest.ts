import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MemlockDag } from './dag.js';
import { scrubText } from './scrub.js';
import { MemlockStore } from './store.js';
import type { DagNode, NodeKind, SupportedTool } from './types.js';

export interface IngestCandidate {
  kind: Extract<NodeKind, 'rule' | 'deadend' | 'anchor' | 'goal'>;
  key: string;
  content: string;
  source: string;
}

export interface IngestOptions {
  dir: string;
  branch?: string;
  tool?: SupportedTool;
  transcriptPath?: string;
  includeDocs?: boolean;
  includeGit?: boolean;
  includeAssistant?: boolean;
  scrub?: boolean;
  maxItems?: number;
}

export interface IngestResult {
  branch: string;
  scannedSources: string[];
  extractedCount: number;
  importedCount: number;
  skippedDuplicates: number;
  importedNodes: DagNode[];
}

const HARD_RULE_RE =
  /\b(NEVER|FORBIDDEN|MUST\s+NOT|DO\s+NOT|DON'T|PROHIBITED|BREAKING(?:\s+CHANGE)?|ALWAYS|MUST)\b|严禁|禁止|绝不|不得|必须/i;
const STRONG_NEG_RULE_RE =
  /\b(NEVER|FORBIDDEN|MUST\s+NOT|DO\s+NOT|PROHIBITED|BREAKING(?:\s+CHANGE)?)\b|严禁|禁止|绝不|不得/i;
const DEADEND_RE = /\b(dead-?end|pitfall|gotcha|revert:|reverted|failed\s+under|do\s+not\s+use)\b|已踩坑|死胡同/i;
const SYMBOL_ANCHOR_RE = /\b(?:[A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|cjs|py|rs|go|java|cpp|hpp|c|h|cs|sql|json|toml))::([A-Za-z0-9_$()]+)\b/g;

const MARKDOWN_FILES = [
  'CLAUDE.md',
  'AGENTS.md',
  'GEMINI.md',
  '.cursorrules',
  'CONTRIBUTING.md',
];

const UNTRUSTED_ROLES = new Set([
  'tool',
  'tool_result',
  'tool_use',
  'function',
  'function_call',
  'system',
  'developer',
]);

function stripMemlockBlocks(text: string): string {
  return text.replace(/<!--\s*memlock:begin\s*-->[\s\S]*?<!--\s*memlock:end\s*-->/g, '');
}

function cleanLine(raw: string): string {
  return raw
    .replace(/^\s*(?:[-*+•]|\d+[.)])\s+/, '')
    .replace(/^\s*#+\s*/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeAutoKey(kind: string, content: string): string {
  const norm = content.toLowerCase().replace(/\s+/g, ' ').trim();
  const hash = createHash('sha256').update(`${kind}:${norm}`, 'utf8').digest('hex').slice(0, 10);
  return `auto-${kind}-${hash}`;
}

export function extractCandidatesFromText(
  rawText: string,
  source: string,
  strictMode = false
): IngestCandidate[] {
  const cleanedDoc = stripMemlockBlocks(rawText);
  const candidates: IngestCandidate[] = [];
  const seen = new Set<string>();

  const pushCandidate = (
    kind: IngestCandidate['kind'],
    content: string
  ): void => {
    const trimmed = content.trim();
    if (trimmed.length < 12 || trimmed.length > 360) return;
    const norm = `${kind}:${trimmed.toLowerCase()}`;
    if (seen.has(norm)) return;
    seen.add(norm);
    candidates.push({
      kind,
      key: makeAutoKey(kind, trimmed),
      content: trimmed,
      source,
    });
  };

  let inCodeFence = false;
  const lines = cleanedDoc.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (trimmedLine.startsWith('```')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || trimmedLine.length === 0) continue;

    const symRe = new RegExp(SYMBOL_ANCHOR_RE.source, 'g');
    let symMatch: RegExpExecArray | null;
    while ((symMatch = symRe.exec(trimmedLine)) !== null) {
      pushCandidate('anchor', symMatch[0]);
    }

    const line = cleanLine(trimmedLine);
    if (line.length < 14 || line.length > 320) continue;
    if (/^\|?[-:\s|]+\|?$/.test(line)) continue;

    if (DEADEND_RE.test(line)) {
      pushCandidate('deadend', line);
    } else if (strictMode ? STRONG_NEG_RULE_RE.test(line) : HARD_RULE_RE.test(line)) {
      pushCandidate('rule', line);
    }
  }

  return candidates;
}

/**
 * Trust-boundary-enforcing JSONL extractor:
 * - Strictly ignores tool outputs (`tool`, `tool_result`, `tool_use`, `function`, `system`)
 *   to prevent prompt-injection promotion from untrusted external files or command outputs.
 * - By default only extracts text from explicit `role === 'user'` messages (or `{ prompt }`).
 * - Set `includeAssistant: true` to opt into plain-text assistant turns (still excluding tool_result/tool_use blocks).
 */
function extractTrustedTextFromJsonlLine(rawLine: string, includeAssistant: boolean): string[] {
  const trimmed = rawLine.trim();
  if (!trimmed) return [];

  let obj: unknown;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    return [];
  }

  const rec = obj as Record<string, unknown>;
  const msgObj =
    rec.message && typeof rec.message === 'object' && !Array.isArray(rec.message)
      ? (rec.message as Record<string, unknown>)
      : null;

  const rawRole =
    (typeof rec.role === 'string' ? rec.role : undefined) ??
    (msgObj && typeof msgObj.role === 'string' ? msgObj.role : undefined) ??
    (typeof rec.type === 'string' ? rec.type : undefined);

  const role = rawRole ? rawRole.trim().toLowerCase() : '';
  if (UNTRUSTED_ROLES.has(role)) {
    return [];
  }

  // Explicitly allow only user messages (or opt-in assistant messages, or explicit `{ prompt }` objects without untrusted role)
  const isUser = role === 'user' || (role === '' && typeof rec.prompt === 'string');
  const isAssistant = role === 'assistant';
  if (!isUser && !(includeAssistant && isAssistant)) {
    return [];
  }

  const texts: string[] = [];
  const collectSafeContent = (val: unknown): void => {
    if (typeof val === 'string') {
      texts.push(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string') {
          texts.push(item);
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const part = item as Record<string, unknown>;
          const partType = typeof part.type === 'string' ? part.type.toLowerCase() : '';
          // NEVER promote tool_result / tool_use / function payloads (even inside a user message envelope!)
          if (
            partType === 'tool_result' ||
            partType === 'tool_use' ||
            partType === 'tool' ||
            partType === 'function_call' ||
            partType === 'function_response'
          ) {
            continue;
          }
          if (typeof part.text === 'string' && (partType === '' || partType === 'text' || partType === 'input_text')) {
            texts.push(part.text);
          }
        }
      }
    }
  };

  if (typeof rec.prompt === 'string' && isUser) {
    texts.push(rec.prompt);
  }
  collectSafeContent(rec.content);
  if (typeof rec.text === 'string') {
    texts.push(rec.text);
  }
  if (msgObj) {
    collectSafeContent(msgObj.content);
    if (typeof msgObj.text === 'string') {
      texts.push(msgObj.text);
    }
  }

  return texts;
}

export function extractCandidatesFromTranscript(
  transcriptPath: string,
  opts?: { includeAssistant?: boolean }
): IngestCandidate[] {
  if (!fs.existsSync(transcriptPath)) return [];
  const includeAssistant = Boolean(opts?.includeAssistant);
  const raw = fs.readFileSync(transcriptPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const extractedTexts: string[] = [];
  for (const line of lines) {
    const pieces = extractTrustedTextFromJsonlLine(line, includeAssistant);
    for (const p of pieces) {
      extractedTexts.push(p);
    }
  }
  // Prefer newest/tail transcript candidates first so long transcripts never starve fresh rules
  const ordered = extractCandidatesFromText(
    extractedTexts.join('\n'),
    `transcript:${path.basename(transcriptPath)}`,
    true
  );
  return ordered.reverse();
}

export function extractCandidatesFromGitLog(dir: string, limit = 50): IngestCandidate[] {
  try {
    const out = execFileSync(
      'git',
      ['log', '-n', String(limit), '--pretty=format:%H%x1f%s%x1f%b%x1e'],
      {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      }
    );
    const records = out.split('\x1e');
    const candidates: IngestCandidate[] = [];
    const seen = new Set<string>();

    for (const rec of records) {
      const trimmed = rec.trim();
      if (!trimmed) continue;
      const parts = trimmed.split('\x1f');
      const sha = (parts[0] ?? '').slice(0, 8);
      const subject = (parts[1] ?? '').trim();
      const body = (parts[2] ?? '').trim();

      if (/^revert\b/i.test(subject)) {
        const content = `Git ${sha}: ${subject}`;
        const key = makeAutoKey('deadend', content);
        if (!seen.has(key)) {
          seen.add(key);
          candidates.push({ kind: 'deadend', key, content, source: `git:${sha}` });
        }
      }

      const combined = `${subject}\n${body}`;
      const fromCommit = extractCandidatesFromText(combined, `git:${sha}`, true);
      for (const c of fromCommit) {
        if (!seen.has(c.key)) {
          seen.add(c.key);
          candidates.push(c);
        }
      }
    }
    return candidates;
  } catch {
    return [];
  }
}

export function ingestWorkspace(
  store: MemlockStore,
  dag: MemlockDag,
  options: IngestOptions
): IngestResult {
  const dir = path.resolve(options.dir);
  const branch = options.branch ?? 'main';
  const tool = options.tool ?? 'cli';
  const scrub = options.scrub !== false;
  const includeDocs = options.includeDocs !== false;
  const includeGit = options.includeGit !== false;
  const includeAssistant = Boolean(options.includeAssistant);
  const maxItems = Math.max(1, Math.min(200, options.maxItems ?? 60));

  const scannedSources: string[] = [];
  const allCandidates: IngestCandidate[] = [];

  if (options.transcriptPath) {
    const absTranscript = path.resolve(options.transcriptPath);
    if (fs.existsSync(absTranscript)) {
      scannedSources.push(`transcript:${path.basename(absTranscript)}`);
      allCandidates.push(...extractCandidatesFromTranscript(absTranscript, { includeAssistant }));
    }
  }

  if (includeDocs) {
    for (const rel of MARKDOWN_FILES) {
      const abs = path.join(dir, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        scannedSources.push(rel);
        const content = fs.readFileSync(abs, 'utf8');
        allCandidates.push(...extractCandidatesFromText(content, rel, false));
      }
    }

    const cursorRulesDir = path.join(dir, '.cursor', 'rules');
    if (fs.existsSync(cursorRulesDir) && fs.statSync(cursorRulesDir).isDirectory()) {
      const entries = fs.readdirSync(cursorRulesDir).sort();
      for (const entry of entries) {
        if (!entry.endsWith('.mdc') || entry === 'memlock.mdc') continue;
        const abs = path.join(cursorRulesDir, entry);
        if (fs.statSync(abs).isFile()) {
          const rel = path.join('.cursor', 'rules', entry);
          scannedSources.push(rel);
          const content = fs.readFileSync(abs, 'utf8');
          allCandidates.push(...extractCandidatesFromText(content, rel, false));
        }
      }
    }
  }

  if (includeGit) {
    const gitCandidates = extractCandidatesFromGitLog(dir, 50);
    if (gitCandidates.length > 0) {
      scannedSources.push('git:log-50');
      allCandidates.push(...gitCandidates);
    }
  }

  // Deduplicate against existing active/archived state BEFORE applying maxItems so growing transcripts never starve fresh rules!
  const existingStates = store.listActiveState({ status: 'all', branch });
  const existingKeys = new Set(existingStates.map((a) => a.stateKey));
  const existingNormalized = new Set(
    existingStates.map((a) => `${a.kind}:${a.content.toLowerCase().replace(/\s+/g, ' ').trim()}`)
  );

  const importedNodes: DagNode[] = [];
  let skippedDuplicates = 0;

  const novelCandidates: IngestCandidate[] = [];
  const batchKeys = new Set<string>();
  let totalUniqueExtracted = 0;

  for (const cand of allCandidates) {
    const sanitizedContent = scrub ? scrubText(cand.content, dir).sanitized : cand.content;
    const key = makeAutoKey(cand.kind, sanitizedContent);
    if (batchKeys.has(key)) continue;
    batchKeys.add(key);
    totalUniqueExtracted += 1;

    const stateKey = `${cand.kind}:${key}`;
    const normContent = `${cand.kind}:${sanitizedContent.toLowerCase().replace(/\s+/g, ' ').trim()}`;
    if (existingKeys.has(stateKey) || existingNormalized.has(normContent)) {
      skippedDuplicates += 1;
      continue;
    }

    novelCandidates.push({
      ...cand,
      key,
      content: sanitizedContent,
    });
  }

  const toImport = novelCandidates.slice(0, maxItems);

  store.withWriteTx(() => {
    for (const cand of toImport) {
      const stateKey = `${cand.kind}:${cand.key}`;
      const normContent = `${cand.kind}:${cand.content.toLowerCase().replace(/\s+/g, ' ').trim()}`;
      const node = dag.append({
        kind: cand.kind,
        key: cand.key,
        content: cand.content,
        branch,
        tool,
        metadata: { autoCaptured: true, source: cand.source },
      });
      importedNodes.push(node);
      existingKeys.add(stateKey);
      existingNormalized.add(normContent);
    }
  });

  return {
    branch,
    scannedSources,
    extractedCount: totalUniqueExtracted,
    importedCount: importedNodes.length,
    skippedDuplicates,
    importedNodes,
  };
}
