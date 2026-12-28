// Real Live Model Context Protocol (MCP) Client for Noetrel Core.
// Connects to installed stdio (`npx`/`uvx`/command) and Streamable HTTP MCP servers,
// performs the JSON-RPC initialize -> tools/list handshake, dynamically registers discovered
// tools into ToolRegistry as `mcp_<serverId>_<toolName>`, and proxies live tools/call invocations
// with encrypted vault secret injection and Private Local network enforcement.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isPrivateLocal, netFetch } from './net-guard.ts';
import { MCP_CATALOG, type InstalledMcpServer, type McpCatalogItem } from './mcp-catalog.ts';
import type { ToolDefinition } from './providers/types.ts';
import type { RegisteredTool, ToolRegistry, ToolRunResult } from './tools/registry.ts';
import type { CoreVault } from './vault.ts';

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

interface DiscoveredMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly readOnly: boolean;
}

interface LiveConnection {
  readonly serverId: string;
  readonly transport: 'stdio' | 'http';
  readonly tools: DiscoveredMcpTool[];
  readonly connectedAt: string;
  callTool: (toolName: string, args: Record<string, unknown>) => Promise<ToolRunResult>;
  close: () => void;
}

class StdioMcpSession {
  readonly #proc: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  #nextId = 1;
  #closed = false;

  constructor(command: string, args: string[], env: Record<string, string>) {
    const isWin = process.platform === 'win32';
    const spawnCmd = isWin && /^(npx|npm|uvx)$/i.test(command) ? `${command}.cmd` : command;
    this.#proc = spawn(spawnCmd, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      shell: isWin && /\.cmd$/i.test(spawnCmd),
    });

    const rl = createInterface({ input: this.#proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(trimmed) as JsonRpcMessage;
      } catch {
        return;
      }
      if (msg.id === undefined) return;
      const waiter = this.#pending.get(msg.id);
      if (!waiter) return;
      this.#pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
      else waiter.resolve(msg.result);
    });

    this.#proc.on('exit', (code) => {
      this.#closed = true;
      for (const [, w] of this.#pending) {
        clearTimeout(w.timer);
        w.reject(new Error(`MCP stdio server exited (code ${code ?? 'unknown'})`));
      }
      this.#pending.clear();
    });
  }

  request(method: string, params: unknown, timeoutMs = 20_000): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error('MCP stdio session is closed.'));
    const id = this.#nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectReq(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.#proc.stdin.write(payload, 'utf8');
    });
  }

  notify(method: string, params: unknown = {}): void {
    if (this.#closed) return;
    this.#proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n', 'utf8');
  }

  close(): void {
    this.#closed = true;
    try {
      this.#proc.kill();
    } catch {
      /* ignore */
    }
  }
}

async function httpMcpRpc(
  url: string,
  headers: Record<string, string>,
  method: string,
  params: unknown,
  id: number,
): Promise<unknown> {
  const res = await netFetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    label: `mcp-http:${new URL(url).hostname}`,
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`MCP HTTP ${res.status}: ${txt.slice(0, 240)}`);
  }
  const text = await res.text();
  // Support both plain JSON and SSE-wrapped JSON-RPC responses
  const jsonLine = text.trim().startsWith('{')
    ? text.trim()
    : text
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.startsWith('data:'))
        ?.slice(5)
        .trim();
  if (!jsonLine) throw new Error('Empty MCP HTTP response.');
  const parsed = JSON.parse(jsonLine) as JsonRpcMessage;
  if (parsed.error) throw new Error(`MCP error ${parsed.error.code}: ${parsed.error.message}`);
  return parsed.result;
}

function parseToolsList(raw: unknown): DiscoveredMcpTool[] {
  const list = (raw as { tools?: unknown[] } | undefined)?.tools;
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => {
      const t = item as {
        name?: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
        annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
      };
      if (!t.name) return undefined;
      return {
        name: String(t.name),
        description: String(t.description ?? `MCP tool ${t.name}`),
        inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
        readOnly: t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint !== true,
      };
    })
    .filter((x): x is DiscoveredMcpTool => Boolean(x));
}

function formatMcpCallResult(raw: unknown, toolLabel: string): ToolRunResult {
  const res = raw as { content?: { type?: string; text?: string }[]; isError?: boolean } | undefined;
  const text = Array.isArray(res?.content)
    ? res.content.map((c) => (typeof c.text === 'string' ? c.text : JSON.stringify(c))).join('\n')
    : JSON.stringify(raw ?? '');
  return {
    ok: !res?.isError,
    output: text || '(empty MCP result)',
    receipt: { tool: toolLabel, summary: `MCP ${toolLabel} (${res?.isError ? 'error' : 'ok'})` },
  };
}

export class LiveMcpManager {
  readonly #vault: CoreVault;
  readonly #tools: ToolRegistry;
  readonly #connections = new Map<string, LiveConnection>();

  constructor(vault: CoreVault, tools: ToolRegistry) {
    this.#vault = vault;
    this.#tools = tools;
  }

  /**
   * Connects directly to an arbitrary stdio MCP command (great for custom servers & tests).
   */
  async connectStdio(
    serverId: string,
    command: string,
    args: string[],
    env: Record<string, string> = {},
  ): Promise<{ serverId: string; tools: DiscoveredMcpTool[] }> {
    this.disconnect(serverId);
    const session = new StdioMcpSession(command, args, env);
    try {
      await session.request('initialize', {
        protocolVersion: '2025-03-26',
        clientInfo: { name: 'noetrel-core', version: '1.0.0' },
        capabilities: {},
      });
      session.notify('notifications/initialized', {});
      const listRaw = await session.request('tools/list', {});
      const discovered = parseToolsList(listRaw);

      const conn: LiveConnection = {
        serverId,
        transport: 'stdio',
        tools: discovered,
        connectedAt: new Date().toISOString(),
        callTool: async (toolName, toolArgs) => {
          const out = await session.request('tools/call', { name: toolName, arguments: toolArgs }, 45_000);
          return formatMcpCallResult(out, `mcp_${serverId}_${toolName}`);
        },
        close: () => session.close(),
      };
      this.#connections.set(serverId, conn);
      this.#registerDiscoveredTools(conn);
      return { serverId, tools: discovered };
    } catch (err) {
      session.close();
      throw err;
    }
  }

  /**
   * Connects to an installed catalog server (either stdio npx/uvx or Streamable HTTP).
   */
  async connectInstalled(server: InstalledMcpServer): Promise<{ serverId: string; tools: DiscoveredMcpTool[] }> {
    const item: McpCatalogItem | undefined = MCP_CATALOG.find((c) => c.id === server.id);
    if (server.network && isPrivateLocal()) {
      throw new Error(`MCP server "${server.name}" requires network access, which is blocked in Private Local mode.`);
    }
    const secretVal = item?.secretKey ? this.#vault.get(`mcp:${server.id}:${item.secretKey}`) : undefined;

    if (server.runner === 'remote') {
      const url = item?.url ?? server.commandOrUrl;
      const headers: Record<string, string> = {};
      if (secretVal) headers.authorization = `Bearer ${secretVal}`;
      let rpcId = 1;
      await httpMcpRpc(
        url,
        headers,
        'initialize',
        { protocolVersion: '2025-03-26', clientInfo: { name: 'noetrel-core', version: '1.0.0' }, capabilities: {} },
        rpcId++,
      );
      const listRaw = await httpMcpRpc(url, headers, 'tools/list', {}, rpcId++);
      const discovered = parseToolsList(listRaw);
      this.disconnect(server.id);
      const conn: LiveConnection = {
        serverId: server.id,
        transport: 'http',
        tools: discovered,
        connectedAt: new Date().toISOString(),
        callTool: async (toolName, toolArgs) => {
          const out = await httpMcpRpc(url, headers, 'tools/call', { name: toolName, arguments: toolArgs }, rpcId++);
          return formatMcpCallResult(out, `mcp_${server.id}_${toolName}`);
        },
        close: () => {},
      };
      this.#connections.set(server.id, conn);
      this.#registerDiscoveredTools(conn);
      return { serverId: server.id, tools: discovered };
    }

    const pkgSpec = item?.package ? (server.runner === 'uvx' ? `${item.package}==${item.version}` : `${item.package}@${item.version}`) : '';
    const args = server.runner === 'npx' ? ['-y', pkgSpec] : [pkgSpec];
    if (item?.args) args.push(...item.args);
    if (server.targetPath) {
      if (item?.pathFlag) args.push(item.pathFlag, server.targetPath);
      else args.push(server.targetPath);
    }
    const env: Record<string, string> = {};
    if (item?.secretKey && secretVal) env[item.secretKey] = secretVal;
    return this.connectStdio(server.id, server.runner, args, env);
  }

  #registerDiscoveredTools(conn: LiveConnection): void {
    for (const t of conn.tools) {
      const safeServer = conn.serverId.replace(/[^a-z0-9_]/gi, '_');
      const safeTool = t.name.replace(/[^a-z0-9_]/gi, '_');
      const fullName = `mcp_${safeServer}_${safeTool}`;
      const rawProps = (t.inputSchema.properties as Record<string, { type?: string; description?: string }> | undefined) ?? {};
      const props: ToolDefinition['parameters']['properties'] = {};
      for (const [k, v] of Object.entries(rawProps)) {
        props[k] = { type: v.type ?? 'string', description: v.description ?? k };
      }
      const registered: RegisteredTool = {
        definition: {
          name: fullName,
          description: `[MCP ${conn.serverId}] ${t.description}`,
          category: 'mcp',
          risk: conn.transport === 'http' ? 'network' : t.readOnly ? 'read' : 'exec',
          parameters: {
            type: 'object',
            properties: props,
            required: Array.isArray(t.inputSchema.required) ? t.inputSchema.required.map(String) : undefined,
          },
        },
        run: (args) => conn.callTool(t.name, args),
      };
      this.#tools.register(registered);
    }
  }

  disconnect(serverId: string): void {
    const existing = this.#connections.get(serverId);
    if (!existing) return;
    existing.close();
    this.#connections.delete(serverId);
  }

  closeAll(): void {
    for (const id of [...this.#connections.keys()]) this.disconnect(id);
  }

  status(): { serverId: string; transport: 'stdio' | 'http'; toolCount: number; tools: string[]; connectedAt: string }[] {
    return [...this.#connections.values()].map((c) => ({
      serverId: c.serverId,
      transport: c.transport,
      toolCount: c.tools.length,
      tools: c.tools.map((t) => `mcp_${c.serverId}_${t.name}`),
      connectedAt: c.connectedAt,
    }));
  }
}
