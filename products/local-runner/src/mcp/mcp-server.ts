/**
 * Optional MCP catalog/discovery adapter (Phase 15.07).
 * Loopback + admin-key authenticated. Read-only discovery by default;
 * function invocation requires explicit `allowInvoke: true`.
 *
 * Dependency: `@modelcontextprotocol/sdk` (MIT, verified 1.32.2).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkspacePaths } from '@meitheal/adapter-local';
import { exportAuthorizedCatalog } from '../catalog/catalog-export.js';
import { LOOPBACK_HOST } from '../runtime/runner.js';

export interface McpAdapterOptions {
  readonly controlDb: DatabaseSync;
  readonly paths: WorkspacePaths;
  readonly adminKey: string;
  readonly port?: number;
  /** Explicit opt-in for side-effecting invoke tool. Default false (read-only discovery). */
  readonly allowInvoke?: boolean;
  /**
   * Optional invoke hook (runner FunctionInvoker). Required when allowInvoke is true.
   * Identity must be derived by the hook — never from MCP client payloads as actor claims.
   */
  readonly invoke?: (input: {
    functionId: string;
    version?: string;
    args: unknown;
  }) => Promise<unknown>;
}

export interface RunningMcpAdapter {
  readonly url: string;
  readonly port: number;
  stop(): Promise<void>;
}

function unauthorized(res: ServerResponse): void {
  res.writeHead(401, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'unauthorized' }));
}

function readBearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return undefined;
  return h.slice('Bearer '.length).trim();
}

async function withTempCatalogExport(
  options: Pick<McpAdapterOptions, 'controlDb' | 'paths'>,
  prefix: string,
): Promise<{ fingerprint: string; files: readonly string[]; body: unknown; cleanup: () => void }> {
  const outDir = join(options.paths.generatedDir, `${prefix}-${randomUUID()}`);
  mkdirSync(options.paths.generatedDir, { recursive: true, mode: 0o700 });
  const result = await exportAuthorizedCatalog({
    controlDb: options.controlDb,
    paths: options.paths,
    outDir,
  });
  const body = JSON.parse(readFileSync(join(outDir, 'catalog.json'), 'utf8'));
  return {
    fingerprint: result.fingerprint,
    files: result.files,
    body,
    cleanup: () => {
      rmSync(outDir, { recursive: true, force: true });
    },
  };
}

/**
 * Start a loopback MCP Streamable HTTP server exposing the authorized catalog.
 * Same scoped catalog generator as `platform catalog export`.
 */
export async function startMcpCatalogAdapter(
  options: McpAdapterOptions,
): Promise<RunningMcpAdapter> {
  if (options.allowInvoke === true && options.invoke === undefined) {
    throw new Error('allowInvoke requires an invoke hook');
  }

  const mcp = new McpServer({
    name: 'platform-local-catalog',
    version: '0.0.0',
  });

  mcp.tool(
    'catalog_get',
    'Return the authorized workspace catalog JSON (read-only). Same generator as platform catalog export.',
    async () => {
      const exported = await withTempCatalogExport(options, 'mcp-catalog');
      try {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(exported.body, null, 2),
            },
          ],
        };
      } finally {
        exported.cleanup();
      }
    },
  );

  mcp.tool(
    'catalog_capabilities',
    'List runtime capability descriptors from the authorized catalog (read-only).',
    async () => {
      const exported = await withTempCatalogExport(options, 'mcp-caps');
      try {
        const caps =
          exported.body &&
          typeof exported.body === 'object' &&
          'runtime' in (exported.body as object)
            ? (exported.body as { runtime: unknown }).runtime
            : null;
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(caps, null, 2) }],
        };
      } finally {
        exported.cleanup();
      }
    },
  );

  if (options.allowInvoke === true && options.invoke) {
    const invoke = options.invoke;
    mcp.tool(
      'function_invoke',
      'Invoke a function through the trusted gateway (OPT-IN). Side effects possible.',
      {
        functionId: z.string().min(1),
        version: z.string().optional(),
        args: z.unknown().optional(),
      },
      async (args) => {
        const output = await invoke({
          functionId: String(args['functionId']),
          ...(args['version'] !== undefined ? { version: String(args['version']) } : {}),
          args: args['args'] ?? {},
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(output, null, 2) }],
        };
      },
    );
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  await mcp.connect(transport);

  const server = createServer((req, res) => {
    const host = req.headers.host ?? '';
    if (!host.startsWith('127.0.0.1') && !host.startsWith('localhost')) {
      res.writeHead(421, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'misdirected' }));
      return;
    }
    const token = readBearer(req);
    if (token !== options.adminKey) {
      unauthorized(res);
      return;
    }
    void transport.handleRequest(req, res);
  });

  const port = options.port ?? 0;
  await new Promise<void>((resolve, reject) => {
    server.listen(port, LOOPBACK_HOST, () => resolve());
    server.on('error', reject);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('MCP server failed to bind');
  }

  return {
    url: `http://${LOOPBACK_HOST}:${address.port}/`,
    port: address.port,
    stop: async () => {
      await mcp.close();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
