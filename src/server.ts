// Noetrel Core HTTP/SSE Server, OpenAI-Compatible API (/v1/*), MCP Endpoint (/mcp),
// and Static Web Workbench Server. Zero companion routes or persona endpoints.
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RoleAgentRegistry } from './agents.ts';
import { CoreAudit } from './audit.ts';
import { CoreAuth, type AuthPrincipal } from './auth.ts';
import { BusinessOpsStore } from './business-ops.ts';
import { WorkInfraHub, type PilotMode } from './channels/work-channels.ts';
import { CORE_BRAND, CORE_VERSION, type CoreConfig } from './config.ts';
import { CoreEcosystem } from './ecosystem.ts';
import { TeamGovernance, type TeamRole } from './enterprise/team.ts';
import { GoalRunner } from './goals.ts';
import { McpRegistry, type McpCategory } from './mcp-catalog.ts';
import { LiveMcpManager } from './mcp-client.ts';
import { isPrivateLocal, recentOutbound, setPrivateLocal } from './net-guard.ts';
import { LivePluginHost } from './plugin-runner.ts';
import { ModelCascade } from './providers/cascade.ts';
import { probeProviderModels } from './providers/client.ts';
import { CORE_AI_DISCLOSURE } from './safety.ts';
import { handleSlashCommand } from './slash.ts';
import { CoreStore, type ProviderConfig } from './store.ts';
import { SwarmOrchestrator } from './swarm.ts';
import { createCodingTools, getGitSummary, restoreFileSnapshot } from './tools/coding.ts';
import { computeUnifiedDiff, createDiagnosticsTool, runWorkspaceDiagnostics } from './tools/diagnostics.ts';
import { createPowerDevTools } from './tools/power-dev.ts';
import { ApprovalBroker, ToolRegistry, type ApprovalDecision } from './tools/registry.ts';
import { resolveInside } from './fs-util.ts';
import { readdirSync } from 'node:fs';
import { CoreTurnEngine, type StreamFn } from './turn-engine.ts';
import { TwoTierFactory } from './two-tier-factory.ts';
import { CoreVault } from './vault.ts';
import { WarRoomOrchestrator } from './war-room.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const WEB_DIR = join(REPO_ROOT, 'web');
const MAX_BODY_BYTES = 1_048_576;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export interface CoreRuntime {
  readonly config: CoreConfig;
  readonly store: CoreStore;
  readonly vault: CoreVault;
  readonly auth: CoreAuth;
  readonly audit: CoreAudit;
  readonly agents: RoleAgentRegistry;
  readonly tools: ToolRegistry;
  readonly approvals: ApprovalBroker;
  readonly cascade: ModelCascade;
  readonly engine: CoreTurnEngine;
  readonly swarm: SwarmOrchestrator;
  readonly warRoom: WarRoomOrchestrator;
  readonly factory: TwoTierFactory;
  readonly goals: GoalRunner;
  readonly mcp: McpRegistry;
  readonly liveMcp: LiveMcpManager;
  readonly ecosystem: CoreEcosystem;
  readonly pluginHost: LivePluginHost;
  readonly biz: BusinessOpsStore;
  readonly infra: WorkInfraHub;
  readonly team: TeamGovernance;
  readonly server: Server;
  close: () => Promise<void>;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('Request payload exceeds 1MB limit.');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object body.');
  }
  return parsed as Record<string, unknown>;
}

function serveStatic(res: ServerResponse, pathname: string): boolean {
  const clean = pathname === '/' ? '/index.html' : pathname;
  if (clean.includes('..') || clean.includes('\\')) return false;
  const full = join(WEB_DIR, clean);
  if (!full.startsWith(WEB_DIR) || !existsSync(full)) return false;
  const ext = extname(full).toLowerCase();
  const mime = MIME[ext] ?? 'application/octet-stream';
  res.writeHead(200, {
    'content-type': mime,
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
  });
  res.end(readFileSync(full));
  return true;
}

export function createCoreRuntime(config: CoreConfig, opts?: { streamFn?: StreamFn; inMemoryDb?: boolean }): CoreRuntime {
  const vault = new CoreVault(config.dataDir, config.masterKeyEnv);
  const store = new CoreStore(opts?.inMemoryDb ? ':memory:' : config.dataDir);
  const auth = new CoreAuth(vault);
  const audit = new CoreAudit(store.db);
  const agents = new RoleAgentRegistry(store.db);
  const tools = new ToolRegistry();
  const approvals = new ApprovalBroker();
  const cascade = new ModelCascade();
  const biz = new BusinessOpsStore(store.db);
  const infra = new WorkInfraHub(store.db, vault);
  const mcp = new McpRegistry(store.db, vault);
  const liveMcp = new LiveMcpManager(vault, tools);
  const ecosystem = new CoreEcosystem(store.db, REPO_ROOT, config.dataDir);
  const pluginHost = new LivePluginHost(REPO_ROOT, tools);
  const team = new TeamGovernance(store.db);

  const settings = store.getSettings();
  setPrivateLocal(config.privateLocal || settings.privateLocal);

  const engine = new CoreTurnEngine({
    store,
    vault,
    audit,
    agents,
    tools,
    approvals,
    cascade,
    defaultWorkspacesDir: config.workspacesDir,
    streamFn: opts?.streamFn,
  });

  const swarm = new SwarmOrchestrator(store.db, store, engine);
  const warRoom = new WarRoomOrchestrator(store.db, store, engine);
  const factory = new TwoTierFactory(store.db, store, engine);
  const goals = new GoalRunner(store.db, store, engine, config.workspacesDir);

  // Register all Core tools (Coding, Power Dev, Diagnostics, Git, Shell, Knowledge, Swarm, Business Ops, SSH Ops)
  tools.registerMany(createCodingTools());
  tools.registerMany(createPowerDevTools());
  tools.register(createDiagnosticsTool());
  tools.register(swarm.createTool());
  tools.registerMany(biz.createTools());
  tools.registerMany(infra.createTools());

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
    );

    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = url.pathname;
    const parts = pathname.split('/').filter(Boolean);

    // --- Public health & auth routes ---
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        product: 'noetrel-core',
        brand: CORE_BRAND,
        version: CORE_VERSION,
        mode: config.mode,
        privateLocal: isPrivateLocal(),
        disclosure: CORE_AI_DISCLOSURE,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/auth/status') {
      const principal = auth.authenticate(req);
      sendJson(res, 200, {
        authenticated: Boolean(principal),
        principal: principal ?? null,
        mode: config.mode,
        onboarded: store.getSettings().onboarded,
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const token = String(body.token ?? '');
      const ip = req.socket.remoteAddress ?? '127.0.0.1';
      const principal = auth.verifyToken(token, ip);
      if (!principal) {
        audit.record({ actor: ip, role: 'anonymous', action: 'auth.login', target: 'session', outcome: 'denied' });
        sendJson(res, 401, { error: 'Invalid operator token.' });
        return;
      }
      auth.createSession(principal, res, Boolean(config.origin?.startsWith('https:')));
      audit.record({ actor: principal.id, role: principal.role, action: 'auth.login', target: 'session', outcome: 'ok' });
      sendJson(res, 200, { ok: true, principal });
      return;
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      auth.clearSession(req, res);
      sendJson(res, 200, { ok: true });
      return;
    }

    // Native desktop app auto-session handoff on localhost (prevents manual token paste on owner's own PC/Mac)
    if (method === 'GET' && pathname === '/desktop-auth') {
      const tok = url.searchParams.get('token') ?? '';
      const principal = auth.verifyToken(tok, req.socket.remoteAddress ?? '127.0.0.1');
      if (principal) {
        auth.createSession(principal, res, false);
        res.writeHead(302, { location: '/' });
        res.end();
        return;
      }
      res.writeHead(302, { location: '/' });
      res.end();
      return;
    }

    // Serve static Web Workbench assets without requiring auth on the HTML/JS/CSS shell
    if (method === 'GET' && !pathname.startsWith('/api/') && !pathname.startsWith('/v1/') && pathname !== '/mcp') {
      if (serveStatic(res, pathname)) return;
    }

    // --- All API / OpenAI / MCP endpoints require valid authentication ---
    const principal: AuthPrincipal | undefined = auth.authenticate(req);
    if (!principal) {
      sendJson(res, 401, { error: 'Authentication required. Sign in with your Noetrel Core operator token.' });
      return;
    }

    // --- OpenAI-compatible API (/v1/models, /v1/chat/completions) ---
    if (pathname === '/v1/models' && method === 'GET') {
      const s = store.getSettings();
      const data = s.providers
        .filter((p) => p.enabled)
        .map((p) => ({ id: `${p.id}/${p.defaultModel}`, object: 'model', owned_by: 'noetrel-core' }));
      sendJson(res, 200, { object: 'list', data });
      return;
    }

    if (pathname === '/v1/chat/completions' && method === 'POST') {
      const body = await readJsonBody(req);
      const msgs = (body.messages as { role?: string; content?: string }[] | undefined) ?? [];
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content ?? '';
      const conv = store.createConversation({ title: 'API Completion', agentId: 'engineer' });
      const result = await engine.runTurn(conv.id, String(lastUser), () => {}, { maxSteps: 6 });
      sendJson(res, 200, {
        id: `chatcmpl-${result.messageId}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: String(body.model ?? store.getSettings().defaultModel ?? 'noetrel-core'),
        choices: [{ index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' }],
      });
      return;
    }

    // --- MCP Server JSON-RPC Endpoint (/mcp) ---
    if (pathname === '/mcp' && method === 'POST') {
      const body = await readJsonBody(req);
      const rpcMethod = String(body.method ?? '');
      const id = body.id ?? null;
      if (rpcMethod === 'initialize') {
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'noetrel-core', version: CORE_VERSION },
            capabilities: { tools: {} },
          },
        });
        return;
      }
      if (rpcMethod === 'tools/list') {
        const defs = tools.definitions().map((d) => ({
          name: d.name,
          description: d.description,
          inputSchema: d.parameters,
        }));
        sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: defs } });
        return;
      }
      if (rpcMethod === 'tools/call') {
        const params = (body.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
        const reg = tools.get(String(params.name ?? ''));
        if (!reg) {
          sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${params.name}` } });
          return;
        }
        if (reg.definition.risk !== 'read' && store.getSettings().approvalPolicy !== 'trusted') {
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32001, message: 'Write/exec MCP calls require Trusted Workspace mode or explicit Workbench approval.' },
          });
          return;
        }
        const out = await reg.run(params.arguments ?? {}, {
          conversationId: 'mcp',
          workspaceRoot: config.workspacesDir,
          store,
          vault,
          audit,
          sandboxMode: false,
        });
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: out.output }], isError: !out.ok },
        });
        return;
      }
      sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported MCP method: ${rpcMethod}` } });
      return;
    }

    // --- API Keys ---
    if (pathname === '/api/auth/keys' && method === 'GET') {
      sendJson(res, 200, { keys: auth.listApiKeys() });
      return;
    }
    if (pathname === '/api/auth/keys' && method === 'POST') {
      const body = await readJsonBody(req);
      const minted = auth.mintApiKey(String(body.label ?? 'CLI Token'), (body.role as AuthPrincipal['role']) ?? 'engineer');
      audit.record({ actor: principal.id, role: principal.role, action: 'auth.key.mint', target: minted.id, outcome: 'ok' });
      sendJson(res, 201, minted);
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'auth' && parts[2] === 'keys' && parts[3] && method === 'DELETE') {
      const ok = auth.revokeApiKey(parts[3]);
      sendJson(res, ok ? 200 : 404, { ok });
      return;
    }

    // --- Settings, Vault, Audit, Outbound ---
    if (pathname === '/api/settings' && method === 'GET') {
      sendJson(res, 200, { settings: store.getSettings(), mode: config.mode, privateLocal: isPrivateLocal() });
      return;
    }
    if (pathname === '/api/settings' && method === 'PUT') {
      const body = await readJsonBody(req);
      const updated = store.updateSettings(body);
      setPrivateLocal(config.privateLocal || updated.privateLocal);
      audit.record({ actor: principal.id, role: principal.role, action: 'settings.update', target: 'core', outcome: 'ok' });
      sendJson(res, 200, { settings: updated, privateLocal: isPrivateLocal() });
      return;
    }
    if (pathname === '/api/vault' && method === 'GET') {
      sendJson(res, 200, { names: vault.listNames().filter((n) => !n.startsWith('auth:')) });
      return;
    }
    if (pathname === '/api/vault' && method === 'POST') {
      const body = await readJsonBody(req);
      const name = String(body.name ?? '').trim();
      const value = String(body.value ?? '');
      if (!name || name.startsWith('auth:')) {
        sendJson(res, 400, { error: 'Invalid vault key name.' });
        return;
      }
      vault.set(name, value);
      audit.record({ actor: principal.id, role: principal.role, action: 'vault.set', target: name, outcome: 'ok' });
      sendJson(res, 200, { ok: true, name });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'vault' && parts[2] && method === 'DELETE') {
      const name = decodeURIComponent(parts[2]);
      const ok = !name.startsWith('auth:') && vault.delete(name);
      sendJson(res, ok ? 200 : 404, { ok });
      return;
    }
    if (pathname === '/api/audit' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') ?? 100);
      sendJson(res, 200, { events: audit.list(limit) });
      return;
    }
    if (pathname === '/api/outbound' && method === 'GET') {
      sendJson(res, 200, { privateLocal: isPrivateLocal(), entries: recentOutbound(80) });
      return;
    }

    // --- Projects & Checkpoints ---
    if (pathname === '/api/projects' && method === 'GET') {
      sendJson(res, 200, { projects: store.listProjects() });
      return;
    }
    if (pathname === '/api/projects' && method === 'POST') {
      const body = await readJsonBody(req);
      const proj = store.createProject({
        name: String(body.name ?? 'Project'),
        path: String(body.path ?? config.workspacesDir),
        description: body.description ? String(body.description) : undefined,
      });
      sendJson(res, 201, { project: proj });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'projects' && parts[2] && parts[3] === 'checkpoint' && method === 'PUT') {
      const body = await readJsonBody(req);
      const proj = store.updateProjectCheckpoint(parts[2], String(body.checkpoint ?? ''));
      sendJson(res, proj ? 200 : 404, { project: proj ?? null });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'projects' && parts[2] && !parts[3] && method === 'DELETE') {
      sendJson(res, 200, { ok: store.deleteProject(parts[2]) });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'projects' && parts[2] && parts[3] === 'files' && method === 'GET') {
      const proj = store.getProject(parts[2]);
      if (!proj || !existsSync(proj.path)) {
        sendJson(res, 404, { error: 'Project workspace not found on disk.' });
        return;
      }
      const skip = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'target', '__pycache__']);
      const files: string[] = [];
      const walk = (dir: string, relBase = '') => {
        if (files.length >= 250) return;
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (files.length >= 250 || skip.has(e.name)) continue;
          const rel = relBase ? `${relBase}/${e.name}` : e.name;
          if (e.isDirectory()) walk(join(dir, e.name), rel);
          else if (e.isFile()) files.push(rel);
        }
      };
      walk(proj.path);
      const git = await getGitSummary(proj.path);
      sendJson(res, 200, { files: files.sort(), git });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'projects' && parts[2] && parts[3] === 'file' && method === 'GET') {
      const proj = store.getProject(parts[2]);
      const rel = url.searchParams.get('path') ?? '';
      if (!proj || !rel) {
        sendJson(res, 400, { error: 'Missing project or path.' });
        return;
      }
      const full = resolveInside(proj.path, rel);
      if (!existsSync(full)) {
        sendJson(res, 404, { error: 'File not found.' });
        return;
      }
      const content = readFileSync(full, 'utf8').slice(0, 120_000);
      sendJson(res, 200, { path: rel, content });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'projects' && parts[2] && parts[3] === 'diagnostics' && method === 'POST') {
      const proj = store.getProject(parts[2]);
      if (!proj || !existsSync(proj.path)) {
        sendJson(res, 404, { error: 'Project workspace not found.' });
        return;
      }
      const diag = await runWorkspaceDiagnostics(proj.path);
      sendJson(res, 200, diag);
      return;
    }
    if (pathname === '/api/tools' && method === 'GET') {
      sendJson(res, 200, { tools: tools.definitions() });
      return;
    }

    // --- Knowledge Base ---
    if (pathname === '/api/knowledge' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const projectId = url.searchParams.get('projectId') ?? undefined;
      const entries = q ? store.searchKnowledge(q, projectId, 20) : store.listKnowledge(projectId, 50);
      sendJson(res, 200, { entries });
      return;
    }
    if (pathname === '/api/knowledge' && method === 'POST') {
      const body = await readJsonBody(req);
      const entry = store.upsertKnowledge({
        projectId: body.projectId ? String(body.projectId) : undefined,
        category: (body.category as 'decision' | 'lesson' | 'runbook' | 'fact' | 'business') ?? 'fact',
        title: String(body.title ?? 'Note'),
        content: String(body.content ?? ''),
        tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
      });
      sendJson(res, 201, { entry });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'knowledge' && parts[2] && method === 'DELETE') {
      sendJson(res, 200, { ok: store.deleteKnowledge(parts[2]) });
      return;
    }

    // --- Conversations, Streaming Turns, Controls & Snapshots ---
    if (pathname === '/api/conversations' && method === 'GET') {
      const projectId = url.searchParams.get('projectId') ?? undefined;
      sendJson(res, 200, { conversations: store.listConversations(projectId) });
      return;
    }
    if (pathname === '/api/conversations' && method === 'POST') {
      const body = await readJsonBody(req);
      const conv = store.createConversation({
        title: body.title ? String(body.title) : undefined,
        projectId: body.projectId ? String(body.projectId) : undefined,
        agentId: body.agentId ? String(body.agentId) : 'engineer',
        providerOverride: body.providerOverride ? String(body.providerOverride) : undefined,
        modelOverride: body.modelOverride ? String(body.modelOverride) : undefined,
      });
      sendJson(res, 201, { conversation: conv });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2] && !parts[3] && method === 'PATCH') {
      const body = await readJsonBody(req);
      const updated = store.updateConversation(parts[2], {
        ...(body.title !== undefined ? { title: String(body.title) } : {}),
        ...(body.agentId !== undefined ? { agentId: String(body.agentId) } : {}),
        ...(body.projectId !== undefined ? { projectId: String(body.projectId) || undefined } : {}),
        ...(body.providerOverride !== undefined ? { providerOverride: String(body.providerOverride) || undefined } : {}),
        ...(body.modelOverride !== undefined ? { modelOverride: String(body.modelOverride) || undefined } : {}),
      });
      sendJson(res, updated ? 200 : 404, { conversation: updated ?? null });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2] && !parts[3] && method === 'DELETE') {
      sendJson(res, 200, { ok: store.deleteConversation(parts[2]) });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2] && parts[3] === 'messages' && method === 'GET') {
      sendJson(res, 200, {
        messages: store.listMessages(parts[2]),
        checkpoint: store.getTurnCheckpoint(parts[2]) ?? null,
        snapshots: store.listFileSnapshots(parts[2]),
        active: engine.isActive(parts[2]),
      });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2] && parts[3] === 'turn' && method === 'POST') {
      const convId = parts[2];
      const body = await readJsonBody(req);
      const prompt = String(body.prompt ?? '').trim();
      if (!prompt) {
        sendJson(res, 400, { error: 'Missing prompt.' });
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const writeEv = (ev: unknown) => {
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      };
      try {
        const conv = store.getConversation(convId);
        const proj = conv?.projectId ? store.getProject(conv.projectId) : undefined;
        const wsRoot = proj?.path && existsSync(proj.path) ? proj.path : config.workspacesDir;
        const slash = handleSlashCommand(prompt, {
          conversationId: convId,
          workspaceRoot: wsRoot,
          store,
          agents,
          tools,
        });
        if (slash.handled) {
          store.addMessage({ conversationId: convId, role: 'user', content: prompt });
          const saved = store.addMessage({ conversationId: convId, role: 'assistant', content: slash.reply ?? '' });
          writeEv({ type: 'text', delta: slash.reply ?? '' });
          writeEv({ type: 'done', messageId: saved.id, receipts: [] });
        } else {
          const enabledSkills = ecosystem
            .listSkills()
            .filter((s) => s.enabled)
            .slice(0, 6)
            .map((s) => ({ name: s.name, summary: s.summary }));
          await engine.runTurn(convId, slash.rewritePrompt ?? prompt, writeEv, {
            activeSkills: enabledSkills,
            extraDirectives: slash.extraDirectives,
          });
        }
      } catch (err) {
        writeEv({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      } finally {
        res.end();
      }
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2] && parts[3] === 'steer' && method === 'POST') {
      const body = await readJsonBody(req);
      sendJson(res, 200, { ok: engine.steer(parts[2], String(body.note ?? '')) });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2] && parts[3] === 'pause' && method === 'POST') {
      sendJson(res, 200, { ok: engine.pause(parts[2]) });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2] && parts[3] === 'resume' && method === 'POST') {
      sendJson(res, 200, { ok: engine.resume(parts[2]) });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2] && parts[3] === 'abort' && method === 'POST') {
      sendJson(res, 200, { ok: engine.abort(parts[2]) });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'conversations' && parts[2] && parts[3] === 'export' && method === 'GET') {
      const conv = store.getConversation(parts[2]);
      if (!conv) {
        sendJson(res, 404, { error: 'Conversation not found.' });
        return;
      }
      const msgs = store.listMessages(parts[2], 500);
      const format = url.searchParams.get('format') ?? 'md';
      if (format === 'json') {
        sendJson(res, 200, { conversation: conv, messages: msgs });
        return;
      }
      const md = [
        `# ${conv.title}`,
        `- Agent: ${conv.agentId}`,
        `- Exported: ${new Date().toISOString()}`,
        '',
        ...msgs.map((m) => `## ${m.role.toUpperCase()} (${m.createdAt})\n\n${m.content}\n`),
      ].join('\n');
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' });
      res.end(md);
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'snapshots' && parts[2] && parts[3] === 'diff' && method === 'GET') {
      const snap = store.getFileSnapshot(parts[2]);
      if (!snap) {
        sendJson(res, 404, { error: 'Snapshot not found.' });
        return;
      }
      sendJson(res, 200, {
        id: snap.id,
        filePath: snap.filePath,
        createdAt: snap.createdAt,
        lines: computeUnifiedDiff(snap.beforeContent, snap.afterContent),
      });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'snapshots' && parts[2] && parts[3] === 'restore' && method === 'POST') {
      const snap = store.getFileSnapshot(parts[2]);
      const proj = snap?.projectId ? store.getProject(snap.projectId) : undefined;
      const wsRoot = proj?.path && existsSync(proj.path) ? proj.path : config.workspacesDir;
      const out = restoreFileSnapshot(store, parts[2], wsRoot);
      sendJson(res, out.ok ? 200 : 400, out);
      return;
    }

    // --- Approvals & Tool Grants ---
    if (pathname === '/api/approvals' && method === 'GET') {
      sendJson(res, 200, { pending: approvals.listPending(), grants: store.listToolGrants() });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'approvals' && parts[2] && parts[3] === 'decide' && method === 'POST') {
      const body = await readJsonBody(req);
      const decision = String(body.decision ?? 'deny') as ApprovalDecision;
      const ok = approvals.decide(parts[2], decision);
      sendJson(res, ok ? 200 : 404, { ok });
      return;
    }
    if (pathname === '/api/grants' && method === 'DELETE') {
      const toolName = url.searchParams.get('toolName') ?? '';
      const scope = url.searchParams.get('scope') ?? 'global';
      store.revokeToolGrant(toolName, scope);
      sendJson(res, 200, { ok: true });
      return;
    }

    // --- Models, Cascade Health, Mesh & Usage ---
    if (pathname === '/api/models/health' && method === 'GET') {
      sendJson(res, 200, { circuits: cascade.healthReport(), mesh: cascade.listMeshNodes(), usage: store.usageSummary() });
      return;
    }
    if (pathname === '/api/models/probe' && method === 'POST') {
      const body = await readJsonBody(req);
      const providerId = String(body.providerId ?? '');
      const prov = store.getSettings().providers.find((p) => p.id === providerId);
      if (!prov) {
        sendJson(res, 404, { error: 'Provider not found.' });
        return;
      }
      const key = prov.needsKey ? vault.get(`provider:${prov.id}`) : undefined;
      const result = await probeProviderModels(prov, key);
      sendJson(res, 200, result);
      return;
    }
    if (pathname === '/api/models/reset-circuits' && method === 'POST') {
      cascade.reset();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/mesh/nodes' && method === 'GET') {
      sendJson(res, 200, { nodes: cascade.listMeshNodes() });
      return;
    }
    if (pathname === '/api/mesh/nodes' && method === 'POST') {
      const body = await readJsonBody(req);
      const node = cascade.upsertMeshNode({
        id: String(body.id ?? `node-${Date.now()}`),
        label: String(body.label ?? 'Compute Node'),
        baseUrl: String(body.baseUrl ?? 'http://127.0.0.1:11434'),
        kind: (body.kind as 'ollama' | 'openai-compatible') ?? 'ollama',
        local: Boolean(body.local ?? true),
        models: Array.isArray(body.models) ? body.models.map(String) : [],
        warmModels: Array.isArray(body.warmModels) ? body.warmModels.map(String) : [],
        healthy: true,
        lastCheckedAt: new Date().toISOString(),
      });
      sendJson(res, 201, { node });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'mesh' && parts[2] === 'nodes' && parts[3] && method === 'DELETE') {
      sendJson(res, 200, { ok: cascade.removeMeshNode(parts[3]) });
      return;
    }

    // --- Role Agents, Swarm, War Room, Factory, Goals & Loops ---
    if (pathname === '/api/agents' && method === 'GET') {
      sendJson(res, 200, { agents: agents.list() });
      return;
    }
    if (pathname === '/api/agents' && method === 'POST') {
      const body = await readJsonBody(req);
      const ag = agents.upsertCustom({
        id: String(body.id ?? ''),
        name: String(body.name ?? ''),
        title: String(body.title ?? ''),
        directive: String(body.directive ?? ''),
        preferredProviderId: body.preferredProviderId ? String(body.preferredProviderId) : undefined,
        preferredModel: body.preferredModel ? String(body.preferredModel) : undefined,
        temperature: body.temperature !== undefined ? Number(body.temperature) : 0.2,
      });
      sendJson(res, 201, { agent: ag });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'agents' && parts[2] && method === 'DELETE') {
      sendJson(res, 200, { ok: agents.deleteCustom(parts[2]) });
      return;
    }
    if (pathname === '/api/swarm' && method === 'GET') {
      sendJson(res, 200, { runs: swarm.list() });
      return;
    }
    if (pathname === '/api/swarm' && method === 'POST') {
      const body = await readJsonBody(req);
      const run = await swarm.launch({
        title: String(body.title ?? 'Swarm Run'),
        projectId: body.projectId ? String(body.projectId) : undefined,
        tasks: (body.tasks as { label: string; agentId?: string; prompt: string }[]) ?? [],
      });
      sendJson(res, 201, { run });
      return;
    }
    if (pathname === '/api/war-room' && method === 'GET') {
      sendJson(res, 200, { rooms: warRoom.list() });
      return;
    }
    if (pathname === '/api/war-room' && method === 'POST') {
      const body = await readJsonBody(req);
      const room = await warRoom.run({
        objective: String(body.objective ?? ''),
        projectId: body.projectId ? String(body.projectId) : undefined,
        maxRounds: body.maxRounds ? Number(body.maxRounds) : 3,
      });
      sendJson(res, 201, { room });
      return;
    }
    if (pathname === '/api/factory' && method === 'GET') {
      sendJson(res, 200, { runs: factory.list() });
      return;
    }
    if (pathname === '/api/factory' && method === 'POST') {
      const body = await readJsonBody(req);
      const run = await factory.run({
        objective: String(body.objective ?? ''),
        projectId: body.projectId ? String(body.projectId) : undefined,
      });
      sendJson(res, 201, { run });
      return;
    }
    if (pathname === '/api/goals' && method === 'GET') {
      sendJson(res, 200, { goals: goals.listGoals() });
      return;
    }
    if (pathname === '/api/goals' && method === 'POST') {
      const body = await readJsonBody(req);
      const g = await goals.runGoal({
        objective: String(body.objective ?? ''),
        doneWhenCommand: String(body.doneWhenCommand ?? 'npm test'),
        projectId: body.projectId ? String(body.projectId) : undefined,
        maxRounds: body.maxRounds ? Number(body.maxRounds) : 5,
      });
      sendJson(res, 201, { goal: g });
      return;
    }
    if (pathname === '/api/loops' && method === 'GET') {
      sendJson(res, 200, { loops: goals.listLoops() });
      return;
    }
    if (pathname === '/api/loops' && method === 'POST') {
      const body = await readJsonBody(req);
      const l = goals.createLoop({
        name: String(body.name ?? 'Check Loop'),
        command: String(body.command ?? ''),
        projectId: body.projectId ? String(body.projectId) : undefined,
        intervalSec: body.intervalSec ? Number(body.intervalSec) : 300,
        maxRuns: body.maxRuns ? Number(body.maxRuns) : 24,
      });
      sendJson(res, 201, { loop: l });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'loops' && parts[2] && parts[3] === 'run' && method === 'POST') {
      const loop = await goals.runLoopOnce(parts[2]);
      sendJson(res, 200, { loop });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'loops' && parts[2] && !parts[3] && method === 'DELETE') {
      sendJson(res, 200, { ok: goals.deleteLoop(parts[2]) });
      return;
    }

    // --- MCP Catalog, Skills & Plugins ---
    if (pathname === '/api/mcp/catalog' && method === 'GET') {
      const cat = (url.searchParams.get('category') || undefined) as McpCategory | undefined;
      const q = url.searchParams.get('q') ?? undefined;
      sendJson(res, 200, { catalog: mcp.catalog(cat, q), installed: mcp.listInstalled(), live: liveMcp.status() });
      return;
    }
    if (pathname === '/api/mcp/live' && method === 'GET') {
      sendJson(res, 200, { live: liveMcp.status() });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'mcp' && parts[2] && parts[3] === 'connect' && method === 'POST') {
      const installed = mcp.getInstalled(parts[2]);
      if (!installed) {
        sendJson(res, 404, { error: 'MCP server not installed.' });
        return;
      }
      const connected = await liveMcp.connectInstalled(installed);
      sendJson(res, 200, connected);
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'mcp' && parts[2] && parts[3] === 'disconnect' && method === 'POST') {
      liveMcp.disconnect(parts[2]);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/mcp/install' && method === 'POST') {
      const body = await readJsonBody(req);
      const srv = mcp.installFromCatalog(String(body.id ?? ''), {
        targetPath: body.targetPath ? String(body.targetPath) : undefined,
        secret: body.secret ? String(body.secret) : undefined,
      });
      sendJson(res, 201, { server: srv });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'mcp' && parts[2] && method === 'PATCH') {
      const body = await readJsonBody(req);
      sendJson(res, 200, { server: mcp.toggle(parts[2], Boolean(body.enabled)) ?? null });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'mcp' && parts[2] && method === 'DELETE') {
      sendJson(res, 200, { ok: mcp.uninstall(parts[2]) });
      return;
    }
    if (pathname === '/api/skills' && method === 'GET') {
      sendJson(res, 200, { skills: ecosystem.listSkills() });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'skills' && parts[2] === 'import-preview' && method === 'POST') {
      const body = await readJsonBody(req);
      const preview = await ecosystem.previewImportSkillUrl(String(body.url ?? ''));
      sendJson(res, 200, preview);
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'skills' && parts[2] === 'import-save' && method === 'POST') {
      const body = await readJsonBody(req);
      const skill = ecosystem.saveImportedSkill(String(body.id ?? ''), String(body.content ?? ''));
      sendJson(res, 201, { skill });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'skills' && parts[2] && method === 'PATCH') {
      const body = await readJsonBody(req);
      ecosystem.toggleSkill(parts[2], Boolean(body.enabled));
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname === '/api/plugins' && method === 'GET') {
      sendJson(res, 200, { plugins: ecosystem.listPlugins(), live: pluginHost.status() });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'plugins' && parts[2] && method === 'PATCH') {
      const body = await readJsonBody(req);
      const on = Boolean(body.enabled);
      ecosystem.togglePlugin(parts[2], on);
      if (on) {
        try {
          const started = await pluginHost.startPlugin(parts[2]);
          sendJson(res, 200, { ok: true, live: true, tools: started.tools });
        } catch (err) {
          sendJson(res, 200, { ok: true, live: false, error: err instanceof Error ? err.message : String(err) });
        }
      } else {
        pluginHost.stopPlugin(parts[2]);
        sendJson(res, 200, { ok: true, live: false, tools: [] });
      }
      return;
    }

    // --- Business Ops ---
    if (pathname === '/api/biz/overview' && method === 'GET') {
      sendJson(res, 200, {
        tables: biz.listTables(),
        taskflows: biz.listTaskFlows(),
        invoices: biz.listInvoices(),
        expenses: biz.listExpenses(),
        forms: biz.listForms(),
      });
      return;
    }
    if (pathname === '/api/biz/tables' && method === 'POST') {
      const body = await readJsonBody(req);
      const cols = Array.isArray(body.columns) ? body.columns.map(String) : String(body.columns ?? 'Name,Status').split(',');
      sendJson(res, 201, { table: biz.createTable(String(body.name ?? 'Ops Table'), cols) });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'biz' && parts[2] === 'tables' && parts[3] && parts[4] === 'rows') {
      if (method === 'GET') {
        sendJson(res, 200, { rows: biz.listTableRows(parts[3]) });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(res, 201, { row: biz.addTableRow(parts[3], (body.data as Record<string, unknown>) ?? body) });
        return;
      }
    }
    if (pathname === '/api/biz/taskflows' && method === 'POST') {
      const body = await readJsonBody(req);
      const steps = Array.isArray(body.steps) ? body.steps.map(String) : String(body.steps ?? 'Plan,Build,Ship').split(',');
      sendJson(res, 201, { taskflow: biz.createTaskFlow(String(body.name ?? 'Pipeline'), steps) });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'biz' && parts[2] === 'taskflows' && parts[3] && parts[4] === 'advance' && method === 'POST') {
      const body = await readJsonBody(req);
      const flow = biz.advanceTaskFlow(parts[3], Number(body.stepIndex ?? 0), (body.status as 'done' | 'failed') ?? 'done', body.note ? String(body.note) : undefined);
      sendJson(res, flow ? 200 : 404, { taskflow: flow ?? null });
      return;
    }
    if (pathname === '/api/biz/invoices' && method === 'POST') {
      const body = await readJsonBody(req);
      const inv = biz.createInvoice({
        clientName: String(body.clientName ?? 'Client'),
        dueDate: String(body.dueDate ?? new Date().toISOString().slice(0, 10)),
        items: (body.items as { description: string; qty: number; unitPrice: number }[]) ?? [],
      });
      sendJson(res, 201, { invoice: inv });
      return;
    }
    if (pathname === '/api/biz/expenses' && method === 'POST') {
      const body = await readJsonBody(req);
      const exp = biz.recordExpense({
        vendor: String(body.vendor ?? 'Vendor'),
        category: String(body.category ?? 'Operations'),
        amount: Number(body.amount ?? 0),
        note: body.note ? String(body.note) : undefined,
      });
      sendJson(res, 201, { expense: exp });
      return;
    }
    if (pathname === '/api/biz/forms' && method === 'POST') {
      const body = await readJsonBody(req);
      const form = biz.createForm(String(body.title ?? 'Intake Form'), (body.fields as { name: string; type: 'text' }[]) ?? []);
      sendJson(res, 201, { form });
      return;
    }

    // --- Work Channels, SSH & Pilot ---
    if (pathname === '/api/infra' && method === 'GET') {
      sendJson(res, 200, { channels: infra.listChannels(), sshHosts: infra.listSshHosts(), pilotMode: infra.getPilotMode() });
      return;
    }
    if (pathname === '/api/channels' && method === 'POST') {
      const body = await readJsonBody(req);
      const ch = infra.upsertChannel({
        kind: String(body.kind ?? 'webhook') as 'github' | 'gitlab' | 'slack' | 'teams' | 'email' | 'google-workspace' | 'm365' | 'webhook',
        label: String(body.label ?? 'Channel'),
        endpoint: body.endpoint ? String(body.endpoint) : '',
        secret: body.secret ? String(body.secret) : undefined,
      });
      sendJson(res, 201, { channel: ch });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'channels' && parts[2] && method === 'DELETE') {
      sendJson(res, 200, { ok: infra.deleteChannel(parts[2]) });
      return;
    }
    if (pathname === '/api/ssh' && method === 'POST') {
      const body = await readJsonBody(req);
      const host = infra.upsertSshHost({
        label: String(body.label ?? 'Server'),
        host: String(body.host ?? ''),
        port: body.port ? Number(body.port) : 22,
        username: String(body.username ?? 'root'),
        keyPath: body.keyPath ? String(body.keyPath) : undefined,
        role: (body.role as 'dev' | 'staging' | 'production' | 'fleet') ?? 'dev',
      });
      sendJson(res, 201, { host });
      return;
    }
    if (parts[0] === 'api' && parts[1] === 'ssh' && parts[2] && method === 'DELETE') {
      sendJson(res, 200, { ok: infra.deleteSshHost(parts[2]) });
      return;
    }
    if (pathname === '/api/pilot/mode' && method === 'PUT') {
      const body = await readJsonBody(req);
      sendJson(res, 200, { pilotMode: infra.setPilotMode(String(body.mode ?? 'off') as PilotMode) });
      return;
    }

    // --- Optional Team / Enterprise Governance ---
    if (pathname === '/api/team/overview' && method === 'GET') {
      sendJson(res, 200, { members: team.listMembers(), workspaces: team.listWorkspaces(), sso: team.getSso() ?? null });
      return;
    }
    if (pathname === '/api/team/members' && method === 'POST') {
      const body = await readJsonBody(req);
      const out = team.inviteMember(String(body.email ?? ''), String(body.displayName ?? ''), (body.role as TeamRole) ?? 'engineer');
      sendJson(res, 201, out);
      return;
    }
    if (pathname === '/api/team/workspaces' && method === 'POST') {
      const body = await readJsonBody(req);
      const ws = team.createWorkspace(String(body.name ?? 'Team Workspace'), Number(body.monthlyBudgetUsd ?? 0));
      sendJson(res, 201, { workspace: ws });
      return;
    }
    if (pathname === '/api/team/sso' && method === 'PUT') {
      const body = await readJsonBody(req);
      const sso = team.configureSso({
        issuerUrl: String(body.issuerUrl ?? ''),
        clientId: String(body.clientId ?? ''),
        scimEnabled: Boolean(body.scimEnabled),
        enabled: Boolean(body.enabled),
      });
      sendJson(res, 200, { sso });
      return;
    }

    sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : 'Internal server error' });
      } else {
        res.end();
      }
    });
  });

  return {
    config,
    store,
    vault,
    auth,
    audit,
    agents,
    tools,
    approvals,
    cascade,
    engine,
    swarm,
    warRoom,
    factory,
    goals,
    mcp,
    liveMcp,
    ecosystem,
    pluginHost,
    biz,
    infra,
    team,
    server,
    close: async () => {
      liveMcp.closeAll();
      pluginHost.stopAll();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      store.close();
    },
  };
}

export type { ProviderConfig };
