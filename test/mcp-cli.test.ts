import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const CLI_ENTRY = path.join(REPO_ROOT, 'dist', 'src', 'cli', 'index.js');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function runCli(args: string[]): string {
  return execFileSync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

class McpTestClient {
  private readonly proc;
  private buffer = Buffer.alloc(0);
  private readonly queue: JsonRpcResponse[] = [];
  private readonly waiters: Array<(msg: JsonRpcResponse) => void> = [];
  private stderrChunks: string[] = [];

  constructor(dir: string) {
    this.proc = spawn(process.execPath, [CLI_ENTRY, 'mcp', '--dir', dir], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drainBuffer();
    });
    this.proc.stderr.on('data', (chunk: Buffer) => {
      this.stderrChunks.push(chunk.toString('utf8'));
    });
  }

  private pushMessage(msg: JsonRpcResponse): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(msg);
    } else {
      this.queue.push(msg);
    }
  }

  private drainBuffer(): void {
    while (this.buffer.length > 0) {
      const asAsciiStart = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString('ascii');
      if (/^Content-Length:/i.test(asAsciiStart)) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerStr = this.buffer.subarray(0, headerEnd).toString('ascii');
        const match = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!match?.[1]) {
          throw new Error(`Malformed Content-Length header: ${headerStr}`);
        }
        const bodyLen = Number.parseInt(match[1], 10);
        const totalLen = headerEnd + 4 + bodyLen;
        if (this.buffer.length < totalLen) return;
        const body = this.buffer.subarray(headerEnd + 4, totalLen).toString('utf8');
        this.buffer = this.buffer.subarray(totalLen);
        this.pushMessage(JSON.parse(body) as JsonRpcResponse);
      } else {
        const nlIdx = this.buffer.indexOf(0x0a); // '\n'
        if (nlIdx === -1) return;
        const line = this.buffer.subarray(0, nlIdx).toString('utf8').trim();
        this.buffer = this.buffer.subarray(nlIdx + 1);
        if (line.length > 0) {
          this.pushMessage(JSON.parse(line) as JsonRpcResponse);
        }
      }
    }
  }

  sendLine(payload: Record<string, unknown>): void {
    this.proc.stdin.write(JSON.stringify(payload) + '\n');
  }

  sendFramed(payload: Record<string, unknown>): void {
    const json = JSON.stringify(payload);
    const len = Buffer.byteLength(json, 'utf8');
    this.proc.stdin.write(`Content-Length: ${len}\r\n\r\n${json}`);
  }

  nextMessage(timeoutMs = 5000): Promise<JsonRpcResponse> {
    const queued = this.queue.shift();
    if (queued) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for MCP response. stderr=${this.stderrChunks.join('')}`));
      }, timeoutMs);
      this.waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  async close(): Promise<number | null> {
    this.proc.stdin.end();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.proc.kill();
        reject(new Error('MCP server did not exit cleanly after stdin EOF'));
      }, 5000);
      this.proc.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }
}

describe('CLI & Stdio JSON-RPC 2.0 MCP Server', () => {
  it('executes CLI pin, recall, anchor, checkpoint, dag, sync, and doctor end-to-end', () => {
    const dirA = makeTempDir('memlock-cli-a-');
    const dirB = makeTempDir('memlock-cli-b-');
    try {
      const pinGoal = JSON.parse(
        runCli(['pin', '--kind', 'goal', '--content', 'Ship deterministic CLI', '--dir', dirA, '--json']),
      ) as { id: string };
      assert.match(pinGoal.id, /^[0-9a-f]{64}$/);

      runCli([
        'pin',
        '--kind',
        'rule',
        '--key',
        'zero-deps',
        '--content',
        'Zero third-party runtime dependencies allowed',
        '--dir',
        dirA,
        '--json',
      ]);

      const recallOut = JSON.parse(
        runCli(['recall', 'runtime dependencies', '--dir', dirA, '--json']),
      ) as { matches: Array<{ key: string | null }> };
      assert.ok(recallOut.matches.some((m) => m.key === 'zero-deps'));

      const anchorOut = JSON.parse(
        runCli(['anchor', '--max-tokens', '280', '--dir', dirA, '--json']),
      ) as { tokens: number; text: string };
      assert.ok(anchorOut.tokens <= 280);
      assert.ok(anchorOut.text.includes('Ship deterministic CLI'));

      runCli(['checkpoint', '--label', 'cli-cp1', '--dir', dirA, '--json']);
      const dagVerify = JSON.parse(
        runCli(['dag', 'verify', '--dir', dirA, '--json']),
      ) as { ok: boolean; nodeCount: number };
      assert.equal(dagVerify.ok, true);
      assert.ok(dagVerify.nodeCount >= 3);

      const timeline = JSON.parse(
        runCli(['dag', 'timeline', '--dir', dirA, '--json']),
      ) as Array<{ id: string }> | { nodes?: Array<{ id: string }> };
      const nodes = Array.isArray(timeline) ? timeline : timeline.nodes;
      assert.ok(Array.isArray(nodes) && nodes.length >= 3);

      // Sync export from dirA -> import into dirB
      const manifestPath = path.join(dirA, 'cli-sync.json');
      runCli(['sync', 'export', '--file', manifestPath, '--dir', dirA, '--json']);
      const syncImport = JSON.parse(
        runCli(['sync', 'import', '--file', manifestPath, '--dir', dirB, '--json']),
      ) as { insertedNodes: number };
      assert.ok(syncImport.insertedNodes >= 3);

      const doctorOut = JSON.parse(
        runCli(['doctor', '--dir', dirA, '--json']),
      ) as Record<string, unknown>;
      assert.ok(doctorOut);
    } finally {
      cleanupDir(dirA);
      cleanupDir(dirB);
    }
  });

  it('serves newline-delimited JSON-RPC 2.0 over stdio and suppresses responses for notifications', async () => {
    const dir = makeTempDir('memlock-mcp-line-');
    const client = new McpTestClient(dir);
    try {
      client.sendLine({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'test-runner', version: '1.0.0' },
        },
      });
      const initResp = await client.nextMessage();
      assert.equal(initResp.id, 1);
      assert.equal(initResp.result?.['protocolVersion'], '2024-11-05');

      // Notification MUST emit zero response; next message MUST be ping id=2
      client.sendLine({ jsonrpc: '2.0', method: 'notifications/initialized' });
      client.sendLine({ jsonrpc: '2.0', id: 2, method: 'ping' });
      const pingResp = await client.nextMessage();
      assert.equal(pingResp.id, 2, 'notifications/initialized must NOT emit a response');

      client.sendLine({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
      const listResp = await client.nextMessage();
      const tools = listResp.result?.['tools'] as Array<{ name: string }> | undefined;
      assert.ok(tools);
      const toolNames = tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        'memlock_anchor',
        'memlock_dag',
        'memlock_pin',
        'memlock_recall',
      ]);

      // Call all 4 tools
      client.sendLine({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'memlock_pin',
          arguments: { kind: 'rule', key: 'mcp-r1', content: 'MCP newline rule phoenix88' },
        },
      });
      const pinResp = await client.nextMessage();
      assert.equal(pinResp.id, 4);
      assert.equal(pinResp.error, undefined);

      client.sendLine({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'memlock_recall',
          arguments: { query: 'phoenix88', limit: 5 },
        },
      });
      const recallResp = await client.nextMessage();
      assert.equal(recallResp.id, 5);
      assert.ok(JSON.stringify(recallResp.result).includes('phoenix88'));

      client.sendLine({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'memlock_anchor',
          arguments: { maxTokens: 280 },
        },
      });
      const anchorResp = await client.nextMessage();
      assert.equal(anchorResp.id, 6);
      assert.ok(JSON.stringify(anchorResp.result).includes('phoenix88'));

      client.sendLine({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'memlock_dag',
          arguments: { action: 'verify' },
        },
      });
      const dagResp = await client.nextMessage();
      assert.equal(dagResp.id, 7);
      assert.equal(dagResp.error, undefined);

      const exitCode = await client.close();
      assert.equal(exitCode, 0);
    } finally {
      cleanupDir(dir);
    }
  });

  it('serves Content-Length framed JSON-RPC 2.0 with multi-byte UTF-8 payloads over stdio', async () => {
    const dir = makeTempDir('memlock-mcp-framed-');
    const client = new McpTestClient(dir);
    try {
      client.sendFramed({
        jsonrpc: '2.0',
        id: 10,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'framed-client', version: '1.0.0' },
        },
      });
      const initResp = await client.nextMessage();
      assert.equal(initResp.id, 10);

      client.sendFramed({ jsonrpc: '2.0', method: 'notifications/initialized' });
      client.sendFramed({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'memlock_pin',
          arguments: {
            kind: 'rule',
            key: 'cjk-framed',
            content: '必须保留鉴权校验约束 C++ foo.bar()',
          },
        },
      });
      const pinResp = await client.nextMessage();
      assert.equal(pinResp.id, 11, 'notifications/initialized must produce zero response in framed mode');
      assert.equal(pinResp.error, undefined);

      client.sendFramed({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'memlock_recall', arguments: { query: '鉴权', limit: 5 } },
      });
      const recallResp = await client.nextMessage();
      assert.equal(recallResp.id, 12);
      assert.ok(JSON.stringify(recallResp.result).includes('cjk-framed'));

      client.sendFramed({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'memlock_anchor', arguments: { maxTokens: 280 } },
      });
      const anchorResp = await client.nextMessage();
      assert.equal(anchorResp.id, 13);
      assert.equal(anchorResp.error, undefined);

      client.sendFramed({
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'memlock_dag', arguments: { action: 'timeline', limit: 10 } },
      });
      const dagResp = await client.nextMessage();
      assert.equal(dagResp.id, 14);
      assert.equal(dagResp.error, undefined);

      const exitCode = await client.close();
      assert.equal(exitCode, 0);
    } finally {
      cleanupDir(dir);
    }
  });
});
