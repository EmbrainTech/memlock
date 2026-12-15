import * as fs from 'node:fs';
import * as path from 'node:path';
import { compileTailAnchor } from '../core/anchor.js';
import { MemlockDag } from '../core/dag.js';
import { MemlockStore } from '../core/store.js';
import type { NodeKind, SupportedTool } from '../core/types.js';

export interface McpServerOptions {
  dir?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
}

type FramingMode = 'ndjson' | 'content-length';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

const VALID_NODE_KINDS: readonly NodeKind[] = [
  'goal',
  'rule',
  'todo',
  'done',
  'deadend',
  'decision',
  'anchor',
  'checkpoint',
  'event',
];

const VALID_TOOLS: readonly SupportedTool[] = [
  'claude-code',
  'codex-cli',
  'cursor',
  'opencode',
  'gemini-cli',
  'cli',
  'mcp',
];

const MCP_TOOLS = [
  {
    name: 'memlock_recall',
    description:
      'Sub-millisecond verbatim recall from local SQLite FTS5 memory and literal symbol/CJK fallback.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query string' },
        limit: {
          type: 'number',
          description: 'Maximum number of matches to return',
        },
        branch: { type: 'string', description: 'Filter by DAG branch' },
        kind: {
          type: 'string',
          enum: [...VALID_NODE_KINDS],
          description: 'Filter by node kind',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memlock_pin',
    description:
      'Append a typed node (goal, rule, todo, done, deadend, decision, anchor, checkpoint, event) to the lossless SHA-256 DAG.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: [...VALID_NODE_KINDS],
          description: 'Node kind',
        },
        content: { type: 'string', description: 'Node content text' },
        key: {
          type: 'string',
          description: 'Optional canonical state key for LWW convergence',
        },
        branch: {
          type: 'string',
          description: 'Target branch (default: main)',
        },
        tool: {
          type: 'string',
          enum: [...VALID_TOOLS],
          description: 'Originating tool tag (default: mcp)',
        },
      },
      required: ['kind', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'memlock_anchor',
    description:
      'Compile a deterministic compact tail-anchor ledger (strictly <= 280 tokens) surviving /compact cycles.',
    inputSchema: {
      type: 'object',
      properties: {
        maxTokens: {
          type: 'number',
          description: 'Token ceiling (clamped to <= 280)',
        },
        branch: {
          type: 'string',
          description: 'Branch name (default: main)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memlock_dag',
    description:
      'Inspect or manipulate the lossless causal DAG: timeline, checkpoint, diff, or verify.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['timeline', 'checkpoint', 'diff', 'verify'],
          description: 'DAG operation',
        },
        branch: { type: 'string', description: 'Branch name' },
        label: {
          type: 'string',
          description: 'Checkpoint label when action is "checkpoint"',
        },
        fromRef: {
          type: 'string',
          description: 'Source branch or node ID when action is "diff"',
        },
        toRef: {
          type: 'string',
          description: 'Target branch or node ID when action is "diff"',
        },
        limit: {
          type: 'number',
          description: 'Max entries when action is "timeline"',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function writeFramed(
  stdout: NodeJS.WritableStream,
  response: JsonRpcResponse,
  framing: FramingMode,
): void {
  const payload = JSON.stringify(response);
  if (framing === 'content-length') {
    const byteLength = Buffer.byteLength(payload, 'utf8');
    stdout.write(`Content-Length: ${byteLength}\r\n\r\n${payload}`);
  } else {
    stdout.write(`${payload}\n`);
  }
}

function isNotification(req: JsonRpcRequest): boolean {
  return (
    !Object.prototype.hasOwnProperty.call(req, 'id') || req.id === undefined
  );
}

function createToolResult(data: unknown, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: typeof data === 'string' ? data : JSON.stringify(data),
      },
    ],
    ...(isError ? { isError: true } : {}),
  };
}

function findHeaderSeparator(buf: Buffer): { index: number; length: number } | null {
  const crlfIdx = buf.indexOf('\r\n\r\n', 0, 'ascii');
  const lfIdx = buf.indexOf('\n\n', 0, 'ascii');
  if (crlfIdx === -1 && lfIdx === -1) return null;
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return { index: crlfIdx, length: 4 };
  }
  return { index: lfIdx, length: 2 };
}

function skipLeadingWhitespace(buf: Buffer): Buffer {
  let offset = 0;
  while (offset < buf.length) {
    const b = buf[offset]!;
    if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
      offset++;
    } else {
      break;
    }
  }
  return offset === 0 ? buf : buf.subarray(offset);
}

export class MemlockMcpHandler {
  private readonly store: MemlockStore;
  private readonly dag: MemlockDag;

  constructor(store: MemlockStore, dag?: MemlockDag) {
    this.store = store;
    this.dag = dag ?? new MemlockDag(store);
  }

  handleRawPayload(
    rawPayload: string,
  ): JsonRpcResponse | null {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPayload);
    } catch {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      };
    }

    if (!isRecord(parsed)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const req = parsed as JsonRpcRequest;
    const notification = isNotification(req);
    const reqId = req.id ?? null;

    if (typeof req.method !== 'string' || req.method.length === 0) {
      if (notification) return null;
      return {
        jsonrpc: '2.0',
        id: reqId,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    // Notifications (no id) NEVER emit a response.
    if (notification) {
      if (req.method === 'notifications/initialized' || req.method === 'initialized') {
        return null;
      }
      return null;
    }

    try {
      switch (req.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: {
                name: 'memlock',
                version: '1.0.0',
              },
            },
          };

        case 'ping':
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {},
          };

        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              tools: MCP_TOOLS,
            },
          };

        case 'tools/call': {
          if (!isRecord(req.params) || typeof req.params.name !== 'string') {
            return {
              jsonrpc: '2.0',
              id: reqId,
              error: {
                code: -32602,
                message: 'Invalid params: expected { name, arguments? }',
              },
            };
          }
          const toolName = req.params.name;
          const args = isRecord(req.params.arguments) ? req.params.arguments : {};
          const toolResult = this.executeTool(toolName, args);
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: toolResult,
          };
        }

        default:
          return {
            jsonrpc: '2.0',
            id: reqId,
            error: {
              code: -32601,
              message: `Method not found: ${req.method}`,
            },
          };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: '2.0',
        id: reqId,
        error: {
          code: -32603,
          message,
        },
      };
    }
  }

  private executeTool(
    name: string,
    args: Record<string, unknown>,
  ): ReturnType<typeof createToolResult> {
    try {
      switch (name) {
        case 'memlock_recall': {
          const query = asOptionalString(args.query);
          if (query === undefined || query.length === 0) {
            return createToolResult('Missing required argument: query', true);
          }
          const limit = asOptionalNumber(args.limit);
          const branch = asOptionalString(args.branch);
          const kindRaw = asOptionalString(args.kind);
          if (
            kindRaw !== undefined &&
            !VALID_NODE_KINDS.includes(kindRaw as NodeKind)
          ) {
            return createToolResult(`Invalid kind: ${kindRaw}`, true);
          }
          const result = this.store.recall({
            query,
            limit,
            branch,
            kind: kindRaw as NodeKind | undefined,
          });
          return createToolResult(result);
        }

        case 'memlock_pin': {
          const kindRaw = asOptionalString(args.kind);
          const content = asOptionalString(args.content);
          if (
            kindRaw === undefined ||
            !VALID_NODE_KINDS.includes(kindRaw as NodeKind)
          ) {
            return createToolResult(
              `Invalid or missing kind. Expected one of: ${VALID_NODE_KINDS.join(', ')}`,
              true,
            );
          }
          if (content === undefined || content.length === 0) {
            return createToolResult('Missing required argument: content', true);
          }
          const key = asOptionalString(args.key);
          const branch = asOptionalString(args.branch);
          const toolRaw = asOptionalString(args.tool);
          const tool: SupportedTool =
            toolRaw !== undefined &&
            VALID_TOOLS.includes(toolRaw as SupportedTool)
              ? (toolRaw as SupportedTool)
              : 'mcp';

          const node = this.dag.append({
            kind: kindRaw as NodeKind,
            content,
            key,
            branch,
            tool,
          });
          return createToolResult(node);
        }

        case 'memlock_anchor': {
          const maxTokens = asOptionalNumber(args.maxTokens);
          const branch = asOptionalString(args.branch);
          const ledger = compileTailAnchor(this.store, {
            maxTokens,
            branch,
          });
          return createToolResult(ledger);
        }

        case 'memlock_dag': {
          const action = asOptionalString(args.action);
          const branch = asOptionalString(args.branch);
          switch (action) {
            case 'timeline': {
              const limit = asOptionalNumber(args.limit);
              const nodes = this.dag.timeline(branch, limit);
              return createToolResult({ branch: branch ?? 'main', nodes });
            }
            case 'checkpoint': {
              const label = asOptionalString(args.label) ?? 'checkpoint';
              const node = this.dag.createCheckpoint(label, branch, 'mcp');
              return createToolResult(node);
            }
            case 'diff': {
              const fromRef = asOptionalString(args.fromRef);
              const toRef = asOptionalString(args.toRef);
              if (!fromRef || !toRef) {
                return createToolResult(
                  'Both fromRef and toRef are required for action "diff"',
                  true,
                );
              }
              const diff = this.dag.diff(fromRef, toRef);
              return createToolResult(diff);
            }
            case 'verify': {
              const integrity = this.dag.verifyIntegrity();
              return createToolResult(integrity);
            }
            default:
              return createToolResult(
                `Invalid dag action "${action ?? ''}". Expected timeline, checkpoint, diff, or verify.`,
                true,
              );
          }
        }

        default:
          return createToolResult(`Unknown tool: ${name}`, true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return createToolResult(msg, true);
    }
  }
}

export async function runMcpServer(
  options: McpServerOptions = {},
): Promise<void> {
  const dir = path.resolve(options.dir ?? process.cwd());
  const memlockDir = path.join(dir, '.memlock');
  fs.mkdirSync(memlockDir, { recursive: true });
  const dbPath = path.join(memlockDir, 'brain.db');

  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

  const store = new MemlockStore(dbPath);
  const handler = new MemlockMcpHandler(store);

  let buffer: Buffer = Buffer.alloc(0);

  const processMessage = (payload: string, framing: FramingMode): void => {
    const trimmed = payload.trim();
    if (trimmed.length === 0) return;
    const response = handler.handleRawPayload(trimmed);
    if (response !== null) {
      writeFramed(stdout, response, framing);
    }
  };

  const drainBuffer = (isEof: boolean): void => {
    while (buffer.length > 0) {
      buffer = skipLeadingWhitespace(buffer);
      if (buffer.length === 0) break;

      const firstByte = buffer[0]!;
      const looksLikeJson = firstByte === 0x7b /* { */ || firstByte === 0x5b /* [ */;

      if (!looksLikeJson) {
        const preview = buffer
          .subarray(0, Math.min(buffer.length, 64))
          .toString('ascii');
        const startsWithHeader = /^[A-Za-z][A-Za-z0-9-]*\s*:/.test(preview);

        if (startsWithHeader) {
          const sep = findHeaderSeparator(buffer);
          if (!sep) {
            if (isEof) {
              buffer = Buffer.alloc(0);
            }
            break;
          }

          const headerStr = buffer.subarray(0, sep.index).toString('ascii');
          const clMatch = /(?:^|\r?\n)content-length\s*:\s*(\d+)/i.exec(headerStr);
          const bodyStart = sep.index + sep.length;
          if (!clMatch) {
            buffer = buffer.subarray(bodyStart);
            writeFramed(
              stdout,
              {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Missing Content-Length header' },
              },
              'content-length',
            );
            continue;
          }

          const contentLength = Number.parseInt(clMatch[1]!, 10);
          if (!Number.isFinite(contentLength) || contentLength < 0) {
            buffer = buffer.subarray(bodyStart);
            writeFramed(
              stdout,
              {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Invalid Content-Length header' },
              },
              'content-length',
            );
            continue;
          }

          if (buffer.length < bodyStart + contentLength) {
            // Wait for complete body bytes
            break;
          }

          const payloadBuf = buffer.subarray(bodyStart, bodyStart + contentLength);
          buffer = buffer.subarray(bodyStart + contentLength);
          processMessage(payloadBuf.toString('utf8'), 'content-length');
          continue;
        }
      }

      // Newline-delimited JSON-RPC framing
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx !== -1) {
        const lineStr = buffer.subarray(0, nlIdx).toString('utf8');
        buffer = buffer.subarray(nlIdx + 1);
        processMessage(lineStr, 'ndjson');
        continue;
      }

      if (isEof) {
        const tailStr = buffer.toString('utf8');
        buffer = Buffer.alloc(0);
        processMessage(tailStr, 'ndjson');
      }
      break;
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanupListeners = () => {
        stdin.off('data', onData);
        stdin.off('end', onEnd);
        stdin.off('close', onClose);
        stdin.off('error', onError);
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
      };

      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (err) reject(err);
        else resolve();
      };

      const onData = (chunk: Buffer | string) => {
        const chunkBuf = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk, 'utf8');
        buffer = buffer.length === 0 ? chunkBuf : Buffer.concat([buffer, chunkBuf]);
        drainBuffer(false);
      };

      const onEnd = () => {
        drainBuffer(true);
        finish();
      };

      const onClose = () => {
        drainBuffer(true);
        finish();
      };

      const onError = (err: Error) => {
        finish(err);
      };

      const onSignal = () => {
        finish();
      };

      stdin.on('data', onData);
      stdin.on('end', onEnd);
      stdin.on('close', onClose);
      stdin.on('error', onError);
      process.once('SIGINT', onSignal);
      process.once('SIGTERM', onSignal);
      if (typeof (stdin as NodeJS.ReadStream).resume === 'function') {
        (stdin as NodeJS.ReadStream).resume();
      }
    });
  } finally {
    store.close();
  }
}
