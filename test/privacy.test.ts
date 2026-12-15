import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-test', '.memlock']);
const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.svg',
  '.html',
  '.css',
  '.yml',
  '.yaml',
  '.toml',
  '.txt',
]);

function collectWorkspaceFiles(dir: string, out: string[] = []): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectWorkspaceFiles(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (TEXT_EXTENSIONS.has(ext) || entry.name === 'LICENSE' || entry.name === '.gitignore') {
        out.push(full);
      }
    }
  }
  return out;
}

describe('Clean-Room Privacy, Secret Scan & Zero Runtime Dependencies', () => {
  it('enforces empty runtime dependencies in package.json', () => {
    const pkgPath = path.join(REPO_ROOT, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    assert.deepEqual(pkg.dependencies ?? {}, {}, 'package.json dependencies MUST be strictly {}');
    const devKeys = Object.keys(pkg.devDependencies ?? {}).sort();
    assert.deepEqual(devKeys, ['@types/node', 'typescript']);
  });

  it('contains zero machine-local paths, secrets, or private keys across all workspace files', () => {
    // Construct patterns dynamically so this file never self-matches
    const winUsersPrefix = ['[A-Za-z]:', 'Users', '[A-Za-z0-9._-]+'].join('\\\\');
    const unixHomePrefix = '\\/' + '(?:Users|home)' + '\\/' + '[A-Za-z0-9._-]+' + '\\/';
    const skPattern = '\\b' + 'sk' + '-[A-Za-z0-9_-]{12,}\\b';
    const ghPattern = '\\b' + 'gh' + '[pousr]_[A-Za-z0-9]{20,}\\b';
    const awsPattern = '\\b' + 'AK' + 'IA[0-9A-Z]{16}\\b';
    const pemPattern = ['-----BEGIN', '[A-Z ]*PRIVATE', 'KEY-----'].join(' ');

    const checks: Array<{ name: string; regex: RegExp }> = [
      { name: 'Windows user home path', regex: new RegExp(winUsersPrefix) },
      { name: 'POSIX user home path', regex: new RegExp(unixHomePrefix) },
      { name: 'sk- API key', regex: new RegExp(skPattern) },
      { name: 'GitHub token', regex: new RegExp(ghPattern) },
      { name: 'AWS access key', regex: new RegExp(awsPattern) },
      { name: 'PEM private key header', regex: new RegExp(pemPattern) },
    ];

    const files = collectWorkspaceFiles(REPO_ROOT);
    assert.ok(files.length > 0, 'Expected workspace files to scan');

    const violations: string[] = [];
    for (const filePath of files) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(REPO_ROOT, filePath);
      for (const { name, regex } of checks) {
        const match = content.match(regex);
        if (match) {
          violations.push(`${rel}: matched ${name} (${match[0].slice(0, 24)}...)`);
        }
      }
    }

    assert.deepEqual(violations, [], `Privacy/secret scan violations:\n${violations.join('\n')}`);
  });
});
