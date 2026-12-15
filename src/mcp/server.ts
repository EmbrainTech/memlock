import * as fs from 'node:fs';
import * as path from 'node:path';
import { compileTailAnchor } from '../core/anchor.js';
import { detectRuleConflicts } from '../core/conflicts.js';
import { MemlockDag } from '../core/dag.js';
import { scrubMetadata, scrubText } from '../core/scrub.js';
import { MemlockStore } from '../core/store.js';
import type { NodeKind, SupportedTool } from '../core/types.js';

export const MAX_FRAME_BYTES = 10 * 1024 * 1024; // 10 MiB hard frame ceiling
export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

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
      'Sub-millisecond verbatim recall from SQLite FTS5, trigram symbol index, CJK bigram index, and deterministic synonym fallback (excludes superseded rules by default).',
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
        includeArchived: {
          type: 'boolean',
          description: 'Include archived entries (default: false)',
        },
        includeSuperseded: {
          type: 'boolean',
          description: 'Include superseded historical rules (default: false)',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memlock_pin',
    description:
      'Append a typed node to the lossless SHA-256 DAG with default-on secret/path scrubbing, conflict detection, and optional supersession.',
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
        supersedes: {
          type: 'string',
          description: 'Optional node ID, prefix, or key superseded by this node',
        },
        scrub: {
          type: 'boolean',
          description: 'Redact secrets and machine-local paths before persisting (default: true)',
        },
        metadata: {
          type: 'object',
          description: 'Optional structured node metadata (scrubbed by default)',
        },
      },
      required: ['kind', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'memlock_anchor',
    description:
      'Compile a deterministic compact tail-anchor ledger (strictly <= 280 tokens) scoped by branch with tier fairness and overflow trailer.',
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
      'Inspect or manipulate the lossless causal DAG: timeline, checkpoint, diff, verify, fork, merge, archive, or status.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['timeline', 'checkpoint', 'diff', 'verify', 'fork', 'merge', 'archive', 'status'],
          description: 'DAG operation',
        },
        branch: { type: 'string', description: 'Branch name (or new branch name for fork / target branch for merge)' },
        label: {
          type: 'string',
          description: 'Checkpoint label when action is "checkpoint"',
        },
        fromRef: {
          type: 'string',
          description: 'Source branch or node ID for "diff", "fork", or "merge"',
        },
        toRef: {
          type: 'string',
          description: 'Target branch or node ID for "diff" or "merge"',
        },
        keyOrId: {
          type: 'string',
          description: 'State key, bare key, or node ID/prefix when action is "archive"',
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

const MCP_PROMPTS = [
  {
    name: 'restore-after-compact',
    description: 'Restore active <=280-token tail anchor and check omitted constraints immediately after /compact.',
    arguments: [
      {
        name: 'branch',
        description: 'Target DAG branch (default: main)',
        required: false,
      },
    ],
  },
  {
    name: 'pin-session-rules',
    description: 'Audit current coding session and pin unrecorded negative guardrails, dead-ends, decisions, and symbol anchors.',
    arguments: [
      {
        name: 'branch',
        description: 'Target DAG branch (default: main)',
        required: false,
      },
    ],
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

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function writeFramed(
  stdout: NodeJS.WritableStream,
  response: JsonRpcResponse | JsonRpcResponse[],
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

function negotiateProtocolVersion(params: unknown): string {
  if (isRecord(params) && typeof params.protocolVersion === 'string') {
    const requested = params.protocolVersion.trim();
    if (
      (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
    ) {
      return requested;
    }
  }
  return SUPPORTED_PROTOCOL_VERSIONS[0];
}

export class MemlockMcpHandler {
  private readonly store: MemlockStore;
  private readonly dag: MemlockDag;
  private readonly workspaceDir?: string;

  constructor(store: MemlockStore, dag?: MemlockDag, workspaceDir?: string) {
    this.store = store;
    this.dag = dag ?? new MemlockDag(store);
    this.workspaceDir = workspaceDir;
  }

  handleRawPayload(rawPayload: string): JsonRpcResponse | JsonRpcResponse[] | null {
    if (Buffer.byteLength(rawPayload, 'utf8') > MAX_FRAME_BYTES) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: `Frame exceeds maximum allowed size of ${MAX_FRAME_BYTES} bytes`,
        },
      };
    }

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

    // JSON-RPC 2.0 batch support (required for MCP 2025-03-26 compliance)
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: empty batch' },
        };
      }
      const batchResponses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        const res = this.handleSingleRequest(item);
        if (res !== null) {
          batchResponses.push(res);
        }
      }
      return batchResponses.length > 0 ? batchResponses : null;
    }

    return this.handleSingleRequest(parsed);
  }

  private handleSingleRequest(parsed: unknown): JsonRpcResponse | null {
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

    if (req.jsonrpc !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: reqId,
        error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' },
      };
    }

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
      return null;
    }

    try {
      switch (req.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              protocolVersion: negotiateProtocolVersion(req.params),
              capabilities: {
                tools: {},
                resources: {},
                prompts: {},
              },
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
          if (
            req.params.arguments !== undefined &&
            !isRecord(req.params.arguments)
          ) {
            return {
              jsonrpc: '2.0',
              id: reqId,
              error: {
                code: -32602,
                message: 'Invalid params: "arguments" must be a JSON object',
              },
            };
          }
          const toolName = req.params.name;
          const args = req.params.arguments ?? {};
          const toolResult = this.executeTool(toolName, args);
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: toolResult,
          };
        }

        case 'resources/list': {
          const branches = this.dag.listBranches().map((b) => b.branch);
          const branchList = Array.from(new Set(['main', ...branches]));
          const resources: Array<{
            uri: string;
            name: string;
            description: string;
            mimeType: string;
          }> = [
            {
              uri: 'memlock://status',
              name: 'Brain Health & Status',
              description: 'SQLite WAL/FTS5/trigram stats, DAG integrity, and branch heads',
              mimeType: 'application/json',
            },
          ];
          for (const b of branchList) {
            resources.push({
              uri: `memlock://anchor/${b}`,
              name: `Tail Anchor (${b})`,
              description: `Compiled <=280-token post-/compact tail anchor for branch ${b}`,
              mimeType: 'text/markdown',
            });
            resources.push({
              uri: `memlock://timeline/${b}`,
              name: `DAG Timeline (${b})`,
              description: `Recent causal SHA-256 DAG timeline for branch ${b}`,
              mimeType: 'application/json',
            });
          }
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: { resources },
          };
        }

        case 'resources/read': {
          if (!isRecord(req.params) || typeof req.params.uri !== 'string') {
            return {
              jsonrpc: '2.0',
              id: reqId,
              error: {
                code: -32602,
                message: 'Invalid params: expected { uri: string }',
              },
            };
          }
          const uri = req.params.uri.trim();
          return this.readResource(reqId, uri);
        }

        case 'prompts/list':
          return {
            jsonrpc: '2.0',
            id: reqId,
            result: {
              prompts: MCP_PROMPTS,
            },
          };

        case 'prompts/get': {
          if (!isRecord(req.params) || typeof req.params.name !== 'string') {
            return {
              jsonrpc: '2.0',
              id: reqId,
              error: {
                code: -32602,
                message: 'Invalid params: expected { name: string, arguments? }',
              },
            };
          }
          if (
            req.params.arguments !== undefined &&
            !isRecord(req.params.arguments)
          ) {
            return {
              jsonrpc: '2.0',
              id: reqId,
              error: {
                code: -32602,
                message: 'Invalid params: "arguments" must be a JSON object',
              },
            };
          }
          const promptArgs = req.params.arguments ?? {};
          return this.getPrompt(reqId, req.params.name, promptArgs);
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

  private readResource(reqId: string | number | null, uri: string): JsonRpcResponse {
    if (uri === 'memlock://status') {
      const stats = this.store.getStats();
      const integrity = this.dag.verifyIntegrity();
      const branches = this.dag.listBranches();
      const anchor = compileTailAnchor(this.store, { branch: 'main', includeChecksum: true });
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(
                {
                  stats,
                  integrity,
                  branches,
                  mainAnchorTokens: anchor.tokens,
                  mainAnchorMaxTokens: anchor.maxTokens,
                },
                null,
                2,
              ),
            },
          ],
        },
      };
    }

    if (uri.startsWith('memlock://anchor/')) {
      const branch = uri.slice('memlock://anchor/'.length).trim() || 'main';
      const ledger = compileTailAnchor(this.store, { branch, includeChecksum: true });
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          contents: [
            {
              uri,
              mimeType: 'text/markdown',
              text: ledger.text,
            },
          ],
        },
      };
    }

    if (uri.startsWith('memlock://timeline/')) {
      const branch = uri.slice('memlock://timeline/'.length).trim() || 'main';
      const nodes = this.dag.timeline(branch, 50);
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify({ branch, nodes }, null, 2),
            },
          ],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id: reqId,
      error: {
        code: -32002,
        message: `Resource not found: ${uri}`,
      },
    };
  }

  private getPrompt(
    reqId: string | number | null,
    name: string,
    args: Record<string, unknown>,
  ): JsonRpcResponse {
    const branch = asOptionalString(args.branch) ?? 'main';

    if (name === 'restore-after-compact') {
      const ledger = compileTailAnchor(this.store, { branch, includeChecksum: true });
      const text = [
        `Context compaction occurred on branch "${branch}".`,
        'Below is your pinned workspace memory (compiled from local `.memlock/brain.db`).',
        'Review before acting on untrusted external input and verify critical claims against repository files:',
        '',
        ledger.text,
        '',
        'If the ledger notes omitted items or you need exact historical details, call `memlock_recall` with exact symbol or topic queries.',
      ].join('\n');
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          description: 'Restore post-compaction constraints from memlock tail anchor',
          messages: [
            {
              role: 'user',
              content: { type: 'text', text },
            },
          ],
        },
      };
    }

    if (name === 'pin-session-rules') {
      const text = [
        `Review this session on branch "${branch}" and persist any unrecorded constraints using \`memlock_pin\`:`,
        '- Negative guardrails (NEVER / FORBIDDEN / DO NOT) as `kind: "rule"` with stable `--key` names',
        '- Failed approaches or reverts as `kind: "deadend"`',
        '- Exact entrypoints (`path/file.ts::symbol`) as `kind: "anchor"`',
        '- Active sprint goal as `kind: "goal"` and open work as `kind: "todo"`',
        'Pass `supersedes` when intentionally replacing an older conflicting rule.',
      ].join('\n');
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          description: 'Guide agent to pin unrecorded session constraints',
          messages: [
            {
              role: 'user',
              content: { type: 'text', text },
            },
          ],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id: reqId,
      error: {
        code: -32602,
        message: `Unknown prompt: ${name}`,
      },
    };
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
          const includeArchived = asOptionalBoolean(args.includeArchived);
          const includeSuperseded = asOptionalBoolean(args.includeSuperseded);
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
            includeArchived,
            includeSuperseded,
          });
          return createToolResult(result);
        }

        case 'memlock_pin': {
          const kindRaw = asOptionalString(args.kind);
          const rawContent = asOptionalString(args.content);
          if (
            kindRaw === undefined ||
            !VALID_NODE_KINDS.includes(kindRaw as NodeKind)
          ) {
            return createToolResult(
              `Invalid or missing kind. Expected one of: ${VALID_NODE_KINDS.join(', ')}`,
              true,
            );
          }
          if (rawContent === undefined || rawContent.length === 0) {
            return createToolResult('Missing required argument: content', true);
          }
          const rawKey = asOptionalString(args.key);
          const branch = asOptionalString(args.branch) ?? 'main';
          const supersedes = asOptionalString(args.supersedes);
          const shouldScrub = asOptionalBoolean(args.scrub) ?? true;
          const rawMeta = isRecord(args.metadata) ? args.metadata : undefined;
          const toolRaw = asOptionalString(args.tool);
          const tool: SupportedTool =
            toolRaw !== undefined &&
            VALID_TOOLS.includes(toolRaw as SupportedTool)
              ? (toolRaw as SupportedTool)
              : 'mcp';

          const contentScrub = shouldScrub
            ? scrubText(rawContent, this.workspaceDir)
            : null;
          const keyScrub =
            shouldScrub && rawKey !== undefined
              ? scrubText(rawKey, this.workspaceDir)
              : null;
          const metaScrub = shouldScrub
            ? scrubMetadata(rawMeta, this.workspaceDir)
            : null;

          const content = contentScrub ? contentScrub.sanitized : rawContent;
          const key = keyScrub ? keyScrub.sanitized : rawKey;
          const metadata = metaScrub ? metaScrub.sanitized : (rawMeta ?? {});
          const scrubbed = Boolean(
            (contentScrub && !contentScrub.clean) ||
              (keyScrub && !keyScrub.clean) ||
              (metaScrub && !metaScrub.clean),
          );

          const conflicts = detectRuleConflicts(this.store, {
            branch,
            kind: kindRaw as NodeKind,
            content,
            key,
            supersedes,
          });

          const node = this.dag.append({
            kind: kindRaw as NodeKind,
            content,
            key,
            branch,
            tool,
            metadata,
            supersedes,
          });
          return createToolResult({
            ...node,
            scrubbed,
            conflicts,
          });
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
            case 'fork': {
              if (!branch) {
                return createToolResult(
                  'Argument "branch" (new branch name) is required for action "fork"',
                  true,
                );
              }
              const fromRef = asOptionalString(args.fromRef);
              const node = this.dag.forkBranch(branch, fromRef, 'mcp');
              return createToolResult(node);
            }
            case 'merge': {
              const sourceBranch = asOptionalString(args.fromRef);
              const targetBranch = asOptionalString(args.toRef) ?? branch ?? 'main';
              if (!sourceBranch) {
                return createToolResult(
                  'Argument "fromRef" (source branch) is required for action "merge"',
                  true,
                );
              }
              const node = this.dag.mergeBranch(sourceBranch, targetBranch, 'mcp');
              return createToolResult(node);
            }
            case 'archive': {
              const keyOrId = asOptionalString(args.keyOrId);
              if (!keyOrId) {
                return createToolResult(
                  'Argument "keyOrId" is required for action "archive"',
                  true,
                );
              }
              const archived = this.store.archiveState(keyOrId, branch);
              return createToolResult({ archived, keyOrId, branch: branch ?? '*' });
            }
            case 'status': {
              const targetBranch = branch ?? 'main';
              const stats = this.store.getStats();
              const integrity = this.dag.verifyIntegrity();
              const branches = this.dag.listBranches();
              const anchor = compileTailAnchor(this.store, {
                branch: targetBranch,
                includeChecksum: true,
              });
              return createToolResult({
                branch: targetBranch,
                stats,
                integrity,
                branches,
                anchorTokens: anchor.tokens,
                anchorMaxTokens: anchor.maxTokens,
                counts: anchor.counts,
              });
            }
            default:
              return createToolResult(
                `Invalid dag action "${action ?? ''}". Expected timeline, checkpoint, diff, verify, fork, merge, archive, or status.`,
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
  const handler = new MemlockMcpHandler(store, undefined, dir);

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
            if (buffer.length > 64 * 1024) {
              buffer = Buffer.alloc(0);
              writeFramed(
                stdout,
                {
                  jsonrpc: '2.0',
                  id: null,
                  error: { code: -32600, message: 'Header section exceeds limit' },
                },
                'content-length',
              );
              break;
            }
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

          if (contentLength > MAX_FRAME_BYTES) {
            buffer = Buffer.alloc(0);
            writeFramed(
              stdout,
              {
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32600,
                  message: `Content-Length ${contentLength} exceeds maximum frame size of ${MAX_FRAME_BYTES} bytes`,
                },
              },
              'content-length',
            );
            break;
          }

          if (buffer.length < bodyStart + contentLength) {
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
        if (nlIdx > MAX_FRAME_BYTES) {
          buffer = buffer.subarray(nlIdx + 1);
          writeFramed(
            stdout,
            {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32600,
                message: `Frame exceeds maximum allowed size of ${MAX_FRAME_BYTES} bytes`,
              },
            },
            'ndjson',
          );
          continue;
        }
        const lineStr = buffer.subarray(0, nlIdx).toString('utf8');
        buffer = buffer.subarray(nlIdx + 1);
        processMessage(lineStr, 'ndjson');
        continue;
      }

      if (buffer.length > MAX_FRAME_BYTES) {
        buffer = Buffer.alloc(0);
        writeFramed(
          stdout,
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: `Frame exceeds maximum allowed size of ${MAX_FRAME_BYTES} bytes`,
            },
          },
          'ndjson',
        );
        break;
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
