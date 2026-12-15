import type { ScrubFinding, ScrubResult } from './types.js';

interface SecretRule {
  name: string;
  regex: RegExp;
  replacement: string;
}

const SECRET_RULES: readonly SecretRule[] = [
  {
    name: 'private-key-block',
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    replacement: '[REDACTED:PRIVATE_KEY]',
  },
  {
    name: 'openai-style-key',
    regex: /\bsk-[A-Za-z0-9_-]{12,}\b/g,
    replacement: '[REDACTED:API_KEY]',
  },
  {
    name: 'github-token',
    regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    name: 'aws-access-key',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:AWS_KEY]',
  },
  {
    name: 'bearer-token',
    regex: /\bBearer\s+[A-Za-z0-9._-]{16,}/g,
    replacement: 'Bearer [REDACTED:TOKEN]',
  },
];

const LOCAL_HOME_RULES: readonly SecretRule[] = [
  {
    name: 'windows-home-path',
    regex: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\|\/)?/g,
    replacement: '<LOCAL_HOME>/',
  },
  {
    name: 'posix-home-path',
    regex: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//g,
    replacement: '<LOCAL_HOME>/',
  },
];

function previewMatch(raw: string): string {
  if (raw.length <= 10) return '[REDACTED]';
  return `${raw.slice(0, 4)}...${raw.slice(-2)}(len:${raw.length})`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripWorkspaceRoot(input: string, workspaceRoot?: string): string {
  if (!workspaceRoot || workspaceRoot.trim().length === 0) {
    return input;
  }
  const normalizedSlash = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedBack = workspaceRoot.replace(/\//g, '\\').replace(/\\+$/, '');
  let output = input;

  for (const variant of new Set([normalizedSlash, normalizedBack])) {
    if (variant.length === 0) continue;
    const withSepRe = new RegExp(`${escapeRegex(variant)}[\\\\/]`, 'g');
    output = output.replace(withSepRe, '');
    const exactRe = new RegExp(escapeRegex(variant), 'g');
    output = output.replace(exactRe, '.');
  }
  return output;
}

export function scrubText(input: string, workspaceRoot?: string): ScrubResult {
  const findings: ScrubFinding[] = [];
  let sanitized = stripWorkspaceRoot(input, workspaceRoot);

  for (const rule of [...SECRET_RULES, ...LOCAL_HOME_RULES]) {
    const re = new RegExp(rule.regex.source, rule.regex.flags);
    sanitized = sanitized.replace(re, (match, ...args: unknown[]) => {
      const offset = typeof args[args.length - 2] === 'number' ? (args[args.length - 2] as number) : 0;
      findings.push({
        rule: rule.name,
        matchPreview: previewMatch(match),
        index: offset,
      });
      return rule.replacement;
    });
  }

  return {
    clean: findings.length === 0,
    sanitized,
    findings,
  };
}
