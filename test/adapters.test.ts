import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initAdapters, SUPPORTED_ADAPTER_TOOLS } from '../src/init/adapters.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

describe('Cross-Tool Init Adapters (Zero-Clobber, Idempotent, Dry-Run, Parse Safety)', () => {
  it('supports all 5 target tools inside isolated temp dirs and is idempotent on second run', () => {
    const dir = makeTempDir('memlock-adapters-all-');
    try {
      assert.deepEqual([...SUPPORTED_ADAPTER_TOOLS], [
        'claude-code',
        'codex-cli',
        'cursor',
        'opencode',
        'gemini-cli',
      ]);

      const first = initAdapters({
        dir,
        tools: [...SUPPORTED_ADAPTER_TOOLS],
        bin: 'npx',
      });
      assert.ok(first);
      assert.equal(first.commandMode, 'npx');

      // Verify claude-code artifacts
      const mcpJson = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')) as {
        mcpServers?: Record<string, unknown>;
      };
      assert.deepEqual(mcpJson.mcpServers?.['memlock'], {
        type: 'stdio',
        command: 'npx',
        args: ['-y', 'memlock', 'mcp', '--dir', '.'],
      });

      const claudeSettings = JSON.parse(
        fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'),
      ) as {
        hooks?: {
          SessionStart?: Array<{ matcher?: string; hooks?: Array<{ type: string; command: string }> }>;
          PreCompact?: Array<{ hooks?: Array<{ type: string; command: string }> }>;
        };
      };
      assert.ok(
        claudeSettings.hooks?.SessionStart?.some(
          (entry) =>
            entry.matcher === 'compact|startup|resume' &&
            entry.hooks?.some((h) => h.command === 'npx -y memlock hook session-start --dir .'),
        ),
      );
      assert.ok(
        claudeSettings.hooks?.PreCompact?.some((entry) =>
          entry.hooks?.some(
            (h) => h.command === 'npx -y memlock hook pre-compact --tool claude-code --dir .',
          ),
        ),
      );

      const claudeMd = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8');
      assert.ok(claudeMd.includes('<!-- memlock:begin -->'));
      assert.ok(claudeMd.includes('.memlock/ANCHOR.md'));
      assert.ok(claudeMd.includes('<!-- memlock:end -->'));

      // Verify codex-cli artifacts
      const codexToml = fs.readFileSync(path.join(dir, '.codex', 'config.toml'), 'utf8');
      assert.ok(codexToml.includes('# memlock:begin'));
      assert.ok(codexToml.includes('[mcp_servers.memlock]'));
      assert.ok(codexToml.includes('"--dir", "."'));
      assert.ok(codexToml.includes('enabled = true'));
      assert.ok(codexToml.includes('# memlock:end'));

      // Verify shared AGENTS.md has only one memlock marker block even when codex-cli + opencode both run
      const agentsMd = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
      assert.equal(agentsMd.split('<!-- memlock:begin -->').length - 1, 1);
      assert.equal(agentsMd.split('<!-- memlock:end -->').length - 1, 1);

      // Verify cursor artifacts
      const cursorMcp = JSON.parse(
        fs.readFileSync(path.join(dir, '.cursor', 'mcp.json'), 'utf8'),
      ) as { mcpServers?: Record<string, unknown> };
      assert.deepEqual(cursorMcp.mcpServers?.['memlock'], {
        command: 'npx',
        args: ['-y', 'memlock', 'mcp', '--dir', '.'],
      });
      const cursorRule = fs.readFileSync(path.join(dir, '.cursor', 'rules', 'memlock.mdc'), 'utf8');
      assert.ok(cursorRule.includes('alwaysApply: true'));

      // Verify opencode artifacts
      const opencodeJson = JSON.parse(fs.readFileSync(path.join(dir, 'opencode.json'), 'utf8')) as {
        mcp?: Record<string, unknown>;
      };
      assert.deepEqual(opencodeJson.mcp?.['memlock'], {
        type: 'local',
        command: ['npx', '-y', 'memlock', 'mcp', '--dir', '.'],
        enabled: true,
      });

      // Verify gemini-cli artifacts
      const geminiSettings = JSON.parse(
        fs.readFileSync(path.join(dir, '.gemini', 'settings.json'), 'utf8'),
      ) as { mcpServers?: Record<string, unknown> };
      assert.deepEqual(geminiSettings.mcpServers?.['memlock'], {
        command: 'npx',
        args: ['-y', 'memlock', 'mcp', '--dir', '.'],
      });
      const geminiMd = fs.readFileSync(path.join(dir, 'GEMINI.md'), 'utf8');
      assert.ok(geminiMd.includes('<!-- memlock:begin -->'));

      // Snapshot all file contents and verify second run is byte-for-byte idempotent
      const targetRelPaths = [
        '.mcp.json',
        path.join('.claude', 'settings.json'),
        'CLAUDE.md',
        path.join('.codex', 'config.toml'),
        'AGENTS.md',
        path.join('.cursor', 'mcp.json'),
        path.join('.cursor', 'rules', 'memlock.mdc'),
        'opencode.json',
        path.join('.gemini', 'settings.json'),
        'GEMINI.md',
      ];
      const beforeSecond = new Map(
        targetRelPaths.map((rel) => [rel, fs.readFileSync(path.join(dir, rel), 'utf8')]),
      );

      const second = initAdapters({
        dir,
        tools: [...SUPPORTED_ADAPTER_TOOLS],
        bin: 'npx',
      });
      assert.equal(second.changed, false);
      for (const f of second.files) {
        assert.equal(f.changed, false);
      }
      for (const rel of targetRelPaths) {
        const after = fs.readFileSync(path.join(dir, rel), 'utf8');
        assert.equal(after, beforeSecond.get(rel), `${rel} must not change on second init`);
      }

      // Verify direct installed binary mode when bin='memlock'
      const binDir = makeTempDir('memlock-adapters-bin-');
      try {
        const binRes = initAdapters({ dir: binDir, tools: ['claude-code'], bin: 'memlock' });
        assert.equal(binRes.commandMode, 'binary');
        const binMcp = JSON.parse(fs.readFileSync(path.join(binDir, '.mcp.json'), 'utf8')) as {
          mcpServers?: Record<string, unknown>;
        };
        assert.deepEqual(binMcp.mcpServers?.['memlock'], {
          type: 'stdio',
          command: 'memlock',
          args: ['mcp', '--dir', '.'],
        });
      } finally {
        cleanupDir(binDir);
      }
    } finally {
      cleanupDir(dir);
    }
  });

  it('preserves existing user keys and inserts leading newline when Markdown/TOML lacks trailing newline', () => {
    const dir = makeTempDir('memlock-adapters-preserve-');
    try {
      fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
      fs.mkdirSync(path.join(dir, '.gemini'), { recursive: true });

      fs.writeFileSync(
        path.join(dir, '.mcp.json'),
        JSON.stringify({ mcpServers: { custom: { command: 'echo', args: ['hi'] } } }, null, 2),
      );
      fs.writeFileSync(
        path.join(dir, '.claude', 'settings.json'),
        JSON.stringify(
          {
            theme: 'dark',
            hooks: {
              SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'echo custom' }] }],
            },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(dir, 'opencode.json'),
        JSON.stringify({ model: 'gpt-custom', mcp: { existing: { type: 'local', command: ['echo'] } } }),
      );
      fs.writeFileSync(
        path.join(dir, '.gemini', 'settings.json'),
        JSON.stringify({ customFlag: true, mcpServers: { other: { command: 'node' } } }),
      );

      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# User Claude Instructions\nKeep me intact');
      fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# User Agents\nNo trailing newline');
      fs.writeFileSync(path.join(dir, 'GEMINI.md'), '# User Gemini\nNo trailing newline');
      fs.writeFileSync(
        path.join(dir, '.codex', 'config.toml'),
        'model = "custom"\n[mcp_servers.other]\ncommand = "echo"',
      );

      initAdapters({ dir, tools: [...SUPPORTED_ADAPTER_TOOLS], bin: 'npx' });

      const mcpJson = JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')) as {
        mcpServers: Record<string, unknown>;
      };
      assert.deepEqual(mcpJson.mcpServers['custom'], { command: 'echo', args: ['hi'] });
      assert.ok(mcpJson.mcpServers['memlock']);

      const claudeSettings = JSON.parse(
        fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'),
      ) as {
        theme: string;
        hooks: { SessionStart: Array<{ hooks: Array<{ command: string }> }> };
      };
      assert.equal(claudeSettings.theme, 'dark');
      assert.ok(
        claudeSettings.hooks.SessionStart.some((e) =>
          e.hooks.some((h) => h.command === 'echo custom'),
        ),
      );
      assert.ok(
        claudeSettings.hooks.SessionStart.some((e) =>
          e.hooks.some((h) => h.command === 'npx -y memlock hook session-start --dir .'),
        ),
      );

      const opencode = JSON.parse(fs.readFileSync(path.join(dir, 'opencode.json'), 'utf8')) as {
        model: string;
        mcp: Record<string, unknown>;
      };
      assert.equal(opencode.model, 'gpt-custom');
      assert.ok(opencode.mcp['existing']);
      assert.ok(opencode.mcp['memlock']);

      const geminiSettings = JSON.parse(
        fs.readFileSync(path.join(dir, '.gemini', 'settings.json'), 'utf8'),
      ) as { customFlag: boolean; mcpServers: Record<string, unknown> };
      assert.equal(geminiSettings.customFlag, true);
      assert.ok(geminiSettings.mcpServers['other']);
      assert.ok(geminiSettings.mcpServers['memlock']);

      const claudeMd = fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8');
      assert.ok(claudeMd.includes('Keep me intact\n'));
      assert.equal(claudeMd.includes('Keep me intact<!-- memlock:begin -->'), false);

      const agentsMd = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
      assert.ok(agentsMd.includes('No trailing newline\n'));
      assert.equal(agentsMd.includes('No trailing newline<!-- memlock:begin -->'), false);

      const geminiMd = fs.readFileSync(path.join(dir, 'GEMINI.md'), 'utf8');
      assert.ok(geminiMd.includes('No trailing newline\n'));
      assert.equal(geminiMd.includes('No trailing newline<!-- memlock:begin -->'), false);

      const codexToml = fs.readFileSync(path.join(dir, '.codex', 'config.toml'), 'utf8');
      assert.ok(codexToml.includes('command = "echo"\n'));
      assert.equal(codexToml.includes('command = "echo"# memlock:begin'), false);
    } finally {
      cleanupDir(dir);
    }
  });

  it('performs zero filesystem mutations on --dry-run and throws MEMLOCK_CONFIG_PARSE_ERROR on malformed configs', () => {
    const dryDir = makeTempDir('memlock-adapters-dry-');
    try {
      initAdapters({
        dir: dryDir,
        tools: [...SUPPORTED_ADAPTER_TOOLS],
        dryRun: true,
      });
      assert.deepEqual(fs.readdirSync(dryDir), [], 'dryRun must create zero files on disk');
    } finally {
      cleanupDir(dryDir);
    }

    const badJsonDir = makeTempDir('memlock-adapters-badjson-');
    try {
      const broken = '{ invalid json !!!';
      fs.writeFileSync(path.join(badJsonDir, '.mcp.json'), broken);
      assert.throws(
        () => initAdapters({ dir: badJsonDir, tools: ['claude-code'] }),
        (err: unknown) =>
          err instanceof Error && err.message.includes('MEMLOCK_CONFIG_PARSE_ERROR'),
      );
      assert.equal(fs.readFileSync(path.join(badJsonDir, '.mcp.json'), 'utf8'), broken);
    } finally {
      cleanupDir(badJsonDir);
    }

    const badHooksDir = makeTempDir('memlock-adapters-badhooks-');
    try {
      fs.mkdirSync(path.join(badHooksDir, '.claude'), { recursive: true });
      const malformedHooks = JSON.stringify({ hooks: { SessionStart: 'not-an-array' } });
      fs.writeFileSync(path.join(badHooksDir, '.claude', 'settings.json'), malformedHooks);
      assert.throws(
        () => initAdapters({ dir: badHooksDir, tools: ['claude-code'] }),
        (err: unknown) =>
          err instanceof Error && err.message.includes('MEMLOCK_CONFIG_PARSE_ERROR'),
      );
      assert.equal(
        fs.readFileSync(path.join(badHooksDir, '.claude', 'settings.json'), 'utf8'),
        malformedHooks,
      );
    } finally {
      cleanupDir(badHooksDir);
    }
  });
});
