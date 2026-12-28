// Core SQLite persistence layer (core.db): projects, conversations, messages, turn checkpoints,
// file snapshots (reverse-diff undo), engineering/business knowledge (FTS5), approvals, usage,
// jobs, goals, and settings. Zero companion tables or persona fields.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';

export type ApprovalPolicy = 'ask' | 'sandbox-first' | 'trusted';
export type OutputFormat = 'concise' | 'detailed' | 'executive' | 'patch-only';

export interface ProviderConfig {
  readonly id: string;
  readonly label: string;
  readonly kind: 'openai-compatible' | 'anthropic' | 'ollama' | 'gemini' | 'cli-agent';
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly local: boolean;
  readonly needsKey: boolean;
  readonly enabled: boolean;
  readonly cliCommand?: string;
}

export interface CoreSettings {
  readonly onboarded: boolean;
  readonly defaultProviderId?: string;
  readonly defaultModel?: string;
  readonly fallbackChain: { providerId: string; model: string }[];
  readonly roleRoutes: Record<string, { providerId: string; model: string }>;
  readonly approvalPolicy: ApprovalPolicy;
  readonly outputFormat: OutputFormat;
  readonly privateLocal: boolean;
  readonly shellNetwork: boolean;
  readonly dailyBudgetUsd: number;
  readonly providers: ProviderConfig[];
  readonly teamModeEnabled: boolean;
}

export interface ProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly description: string;
  readonly checkpoint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ConversationRecord {
  readonly id: string;
  readonly projectId?: string;
  readonly agentId: string;
  readonly title: string;
  readonly modelOverride?: string;
  readonly providerOverride?: string;
  readonly worktreePath?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MessageRecord {
  readonly id: string;
  readonly conversationId: string;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCalls?: unknown[];
  readonly toolName?: string;
  readonly receipts?: unknown[];
  readonly model?: string;
  readonly createdAt: string;
}

export interface KnowledgeEntry {
  readonly id: string;
  readonly projectId?: string;
  readonly category: 'decision' | 'lesson' | 'runbook' | 'fact' | 'business';
  readonly title: string;
  readonly content: string;
  readonly tags: string[];
  readonly updatedAt: string;
}

export interface FileSnapshot {
  readonly id: string;
  readonly conversationId: string;
  readonly projectId?: string;
  readonly filePath: string;
  readonly beforeContent: string | null;
  readonly afterContent: string;
  readonly createdAt: string;
}

export interface TurnCheckpoint {
  readonly conversationId: string;
  readonly step: number;
  readonly summary: string;
  readonly pendingGoal: string;
  readonly stateJson: string;
  readonly updatedAt: string;
}

export interface UsageEntry {
  readonly id: number;
  readonly at: string;
  readonly providerId: string;
  readonly model: string;
  readonly role: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly costUsd: number;
  readonly latencyMs: number;
  readonly ok: boolean;
}

export const DEFAULT_SETTINGS: CoreSettings = {
  onboarded: false,
  fallbackChain: [],
  roleRoutes: {},
  approvalPolicy: 'ask',
  outputFormat: 'concise',
  privateLocal: false,
  shellNetwork: true,
  dailyBudgetUsd: 0, // 0 = open budget until operator sets a cap
  providers: [
    {
      id: 'ollama-local',
      label: 'Ollama (Local)',
      kind: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      defaultModel: 'qwen2.5-coder:14b',
      local: true,
      needsKey: false,
      enabled: true,
    },
    {
      id: 'lmstudio-local',
      label: 'LM Studio (Local)',
      kind: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1234/v1',
      defaultModel: 'local-model',
      local: true,
      needsKey: false,
      enabled: false,
    },
    {
      id: 'openai',
      label: 'OpenAI API',
      kind: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1',
      local: false,
      needsKey: true,
      enabled: false,
    },
    {
      id: 'anthropic',
      label: 'Anthropic API',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-20250514',
      local: false,
      needsKey: true,
      enabled: false,
    },
    {
      id: 'xai',
      label: 'xAI (Grok) API',
      kind: 'openai-compatible',
      baseUrl: 'https://api.x.ai/v1',
      defaultModel: 'grok-3',
      local: false,
      needsKey: true,
      enabled: false,
    },
    {
      id: 'gemini',
      label: 'Google AI Studio (Gemini)',
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      defaultModel: 'gemini-2.5-pro',
      local: false,
      needsKey: true,
      enabled: false,
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      kind: 'openai-compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'anthropic/claude-sonnet-4',
      local: false,
      needsKey: true,
      enabled: false,
    },
  ],
  teamModeEnabled: false,
};

const CORE_SCHEMA = defineSchema('core.store', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      checkpoint TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      agent_id TEXT NOT NULL DEFAULT 'engineer',
      title TEXT NOT NULL,
      model_override TEXT,
      provider_override TEXT,
      worktree_path TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_calls TEXT,
      tool_name TEXT,
      receipts TEXT,
      model TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);

    CREATE TABLE IF NOT EXISTS turn_checkpoints (
      conversation_id TEXT PRIMARY KEY,
      step INTEGER NOT NULL,
      summary TEXT NOT NULL,
      pending_goal TEXT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS file_snapshots (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      project_id TEXT,
      file_path TEXT NOT NULL,
      before_content TEXT,
      after_content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_conv ON file_snapshots(conversation_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS knowledge (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
      id UNINDEXED,
      title,
      content,
      tags
    );

    CREATE TABLE IF NOT EXISTS tool_grants (
      tool_name TEXT NOT NULL,
      scope TEXT NOT NULL,
      granted_at TEXT NOT NULL,
      PRIMARY KEY (tool_name, scope)
    );

    CREATE TABLE IF NOT EXISTS usage_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      role TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      ok INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_usage_at ON usage_ledger(at DESC);
  `);
});

export class CoreStore {
  readonly db: DatabaseSync;

  constructor(dataDir: string) {
    const dbPath = dataDir === ':memory:' ? ':memory:' : join(dataDir, 'core.db');
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    ensureSchema(this.db, CORE_SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // --- Settings ---
  getSettings(): CoreSettings {
    const row = this.db.prepare('SELECT value FROM kv_settings WHERE key = ?').get('settings') as { value?: string } | undefined;
    if (!row?.value) return structuredClone(DEFAULT_SETTINGS);
    try {
      const parsed = JSON.parse(row.value) as Partial<CoreSettings>;
      return {
        ...structuredClone(DEFAULT_SETTINGS),
        ...parsed,
        providers: Array.isArray(parsed.providers) && parsed.providers.length ? parsed.providers : structuredClone(DEFAULT_SETTINGS.providers),
      };
    } catch {
      return structuredClone(DEFAULT_SETTINGS);
    }
  }

  updateSettings(patch: Partial<CoreSettings>): CoreSettings {
    const current = this.getSettings();
    const next: CoreSettings = { ...current, ...patch };
    this.db
      .prepare('INSERT INTO kv_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('settings', JSON.stringify(next));
    return next;
  }

  // --- Projects ---
  createProject(input: { name: string; path: string; description?: string }): ProjectRecord {
    const now = new Date().toISOString();
    const rec: ProjectRecord = {
      id: randomUUID(),
      name: input.name.trim() || 'Workspace',
      path: input.path.trim(),
      description: input.description?.trim() ?? '',
      checkpoint: '',
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare('INSERT INTO projects (id, name, path, description, checkpoint, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(rec.id, rec.name, rec.path, rec.description, rec.checkpoint, rec.createdAt, rec.updatedAt);
    return rec;
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all() as Record<string, unknown>[];
    return rows.map(mapProject);
  }

  getProject(id: string): ProjectRecord | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapProject(row) : undefined;
  }

  updateProjectCheckpoint(id: string, checkpoint: string): ProjectRecord | undefined {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE projects SET checkpoint = ?, updated_at = ? WHERE id = ?').run(checkpoint, now, id);
    return this.getProject(id);
  }

  deleteProject(id: string): boolean {
    const r = this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }

  // --- Conversations & Messages ---
  createConversation(input: {
    title?: string;
    projectId?: string;
    agentId?: string;
    providerOverride?: string;
    modelOverride?: string;
  }): ConversationRecord {
    const now = new Date().toISOString();
    const rec: ConversationRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      agentId: input.agentId?.trim() || 'engineer',
      title: input.title?.trim() || 'New Task',
      providerOverride: input.providerOverride,
      modelOverride: input.modelOverride,
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare(
        'INSERT INTO conversations (id, project_id, agent_id, title, model_override, provider_override, worktree_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        rec.id,
        rec.projectId ?? null,
        rec.agentId,
        rec.title,
        rec.modelOverride ?? null,
        rec.providerOverride ?? null,
        null,
        rec.createdAt,
        rec.updatedAt,
      );
    return rec;
  }

  listConversations(projectId?: string): ConversationRecord[] {
    const rows = projectId
      ? (this.db.prepare('SELECT * FROM conversations WHERE project_id = ? ORDER BY updated_at DESC').all(projectId) as Record<string, unknown>[])
      : (this.db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC').all() as Record<string, unknown>[]);
    return rows.map(mapConversation);
  }

  getConversation(id: string): ConversationRecord | undefined {
    const row = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapConversation(row) : undefined;
  }

  updateConversation(
    id: string,
    patch: Partial<Pick<ConversationRecord, 'title' | 'agentId' | 'projectId' | 'providerOverride' | 'modelOverride' | 'worktreePath'>>,
  ): ConversationRecord | undefined {
    const existing = this.getConversation(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        'UPDATE conversations SET title = ?, agent_id = ?, project_id = ?, provider_override = ?, model_override = ?, worktree_path = ?, updated_at = ? WHERE id = ?',
      )
      .run(
        patch.title ?? existing.title,
        patch.agentId ?? existing.agentId,
        patch.projectId !== undefined ? patch.projectId : (existing.projectId ?? null),
        patch.providerOverride !== undefined ? patch.providerOverride : (existing.providerOverride ?? null),
        patch.modelOverride !== undefined ? patch.modelOverride : (existing.modelOverride ?? null),
        patch.worktreePath !== undefined ? patch.worktreePath : (existing.worktreePath ?? null),
        now,
        id,
      );
    return this.getConversation(id);
  }

  deleteConversation(id: string): boolean {
    const r = this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }

  addMessage(msg: Omit<MessageRecord, 'id' | 'createdAt'>): MessageRecord {
    const rec: MessageRecord = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      ...msg,
    };
    this.db
      .prepare(
        'INSERT INTO messages (id, conversation_id, role, content, tool_calls, tool_name, receipts, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        rec.id,
        rec.conversationId,
        rec.role,
        rec.content,
        rec.toolCalls ? JSON.stringify(rec.toolCalls) : null,
        rec.toolName ?? null,
        rec.receipts ? JSON.stringify(rec.receipts) : null,
        rec.model ?? null,
        rec.createdAt,
      );
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(rec.createdAt, rec.conversationId);
    return rec;
  }

  listMessages(conversationId: string, limit = 200): MessageRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC LIMIT ?')
      .all(conversationId, limit) as Record<string, unknown>[];
    return rows.map(mapMessage);
  }

  // --- Durable Turn Checkpoints ---
  saveTurnCheckpoint(cp: Omit<TurnCheckpoint, 'updatedAt'>): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO turn_checkpoints (conversation_id, step, summary, pending_goal, state_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           step = excluded.step, summary = excluded.summary, pending_goal = excluded.pending_goal,
           state_json = excluded.state_json, updated_at = excluded.updated_at`,
      )
      .run(cp.conversationId, cp.step, cp.summary, cp.pendingGoal, cp.stateJson, now);
  }

  getTurnCheckpoint(conversationId: string): TurnCheckpoint | undefined {
    const r = this.db.prepare('SELECT * FROM turn_checkpoints WHERE conversation_id = ?').get(conversationId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      conversationId: String(r.conversation_id),
      step: Number(r.step),
      summary: String(r.summary),
      pendingGoal: String(r.pending_goal),
      stateJson: String(r.state_json),
      updatedAt: String(r.updated_at),
    };
  }

  clearTurnCheckpoint(conversationId: string): void {
    this.db.prepare('DELETE FROM turn_checkpoints WHERE conversation_id = ?').run(conversationId);
  }

  // --- File Snapshots (Reverse-Diff Undo) ---
  recordFileSnapshot(input: Omit<FileSnapshot, 'id' | 'createdAt'>): FileSnapshot {
    const snap: FileSnapshot = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      ...input,
    };
    this.db
      .prepare(
        'INSERT INTO file_snapshots (id, conversation_id, project_id, file_path, before_content, after_content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(snap.id, snap.conversationId, snap.projectId ?? null, snap.filePath, snap.beforeContent, snap.afterContent, snap.createdAt);
    return snap;
  }

  listFileSnapshots(conversationId: string, limit = 50): FileSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM file_snapshots WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(conversationId, limit) as Record<string, unknown>[];
    return rows.map(mapSnapshot);
  }

  getFileSnapshot(id: string): FileSnapshot | undefined {
    const row = this.db.prepare('SELECT * FROM file_snapshots WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapSnapshot(row) : undefined;
  }

  // --- Engineering & Business Knowledge Base (FTS5) ---
  upsertKnowledge(entry: Omit<KnowledgeEntry, 'id' | 'updatedAt'> & { id?: string }): KnowledgeEntry {
    const id = entry.id ?? randomUUID();
    const updatedAt = new Date().toISOString();
    const tagsJson = JSON.stringify(entry.tags);
    this.db
      .prepare(
        `INSERT INTO knowledge (id, project_id, category, title, content, tags, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           project_id = excluded.project_id, category = excluded.category, title = excluded.title,
           content = excluded.content, tags = excluded.tags, updated_at = excluded.updated_at`,
      )
      .run(id, entry.projectId ?? null, entry.category, entry.title, entry.content, tagsJson, updatedAt);
    this.db.prepare('DELETE FROM knowledge_fts WHERE id = ?').run(id);
    this.db
      .prepare('INSERT INTO knowledge_fts (id, title, content, tags) VALUES (?, ?, ?, ?)')
      .run(id, entry.title, entry.content, entry.tags.join(' '));
    return { ...entry, id, updatedAt };
  }

  searchKnowledge(query: string, projectId?: string, limit = 8): KnowledgeEntry[] {
    const terms = query
      .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 2)
      .slice(0, 8);
    if (!terms.length) return this.listKnowledge(projectId, limit);
    const ftsQuery = terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
    const rows = projectId
      ? (this.db
          .prepare(
            `SELECT k.* FROM knowledge k
             JOIN knowledge_fts f ON k.id = f.id
             WHERE knowledge_fts MATCH ? AND (k.project_id = ? OR k.project_id IS NULL)
             ORDER BY rank LIMIT ?`,
          )
          .all(ftsQuery, projectId, limit) as Record<string, unknown>[])
      : (this.db
          .prepare(
            `SELECT k.* FROM knowledge k
             JOIN knowledge_fts f ON k.id = f.id
             WHERE knowledge_fts MATCH ?
             ORDER BY rank LIMIT ?`,
          )
          .all(ftsQuery, limit) as Record<string, unknown>[]);
    return rows.map(mapKnowledge);
  }

  listKnowledge(projectId?: string, limit = 50): KnowledgeEntry[] {
    const rows = projectId
      ? (this.db.prepare('SELECT * FROM knowledge WHERE project_id = ? OR project_id IS NULL ORDER BY updated_at DESC LIMIT ?').all(projectId, limit) as Record<string, unknown>[])
      : (this.db.prepare('SELECT * FROM knowledge ORDER BY updated_at DESC LIMIT ?').all(limit) as Record<string, unknown>[]);
    return rows.map(mapKnowledge);
  }

  deleteKnowledge(id: string): boolean {
    this.db.prepare('DELETE FROM knowledge_fts WHERE id = ?').run(id);
    const r = this.db.prepare('DELETE FROM knowledge WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }

  // --- Tool Grants (Always Allow) ---
  hasToolGrant(toolName: string, scope = 'global'): boolean {
    const r = this.db.prepare('SELECT 1 FROM tool_grants WHERE tool_name = ? AND (scope = ? OR scope = ?)').get(toolName, scope, 'global');
    return Boolean(r);
  }

  grantTool(toolName: string, scope = 'global'): void {
    this.db
      .prepare('INSERT INTO tool_grants (tool_name, scope, granted_at) VALUES (?, ?, ?) ON CONFLICT(tool_name, scope) DO UPDATE SET granted_at = excluded.granted_at')
      .run(toolName, scope, new Date().toISOString());
  }

  revokeToolGrant(toolName: string, scope = 'global'): void {
    this.db.prepare('DELETE FROM tool_grants WHERE tool_name = ? AND scope = ?').run(toolName, scope);
  }

  listToolGrants(): { toolName: string; scope: string; grantedAt: string }[] {
    const rows = this.db.prepare('SELECT tool_name, scope, granted_at FROM tool_grants ORDER BY granted_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => ({
      toolName: String(r.tool_name),
      scope: String(r.scope),
      grantedAt: String(r.granted_at),
    }));
  }

  // --- Usage & Spend Ledger ---
  recordUsage(entry: Omit<UsageEntry, 'id' | 'at'>): void {
    this.db
      .prepare(
        'INSERT INTO usage_ledger (at, provider_id, model, role, input_tokens, output_tokens, cached_tokens, cost_usd, latency_ms, ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        new Date().toISOString(),
        entry.providerId,
        entry.model,
        entry.role,
        entry.inputTokens,
        entry.outputTokens,
        entry.cachedTokens,
        entry.costUsd,
        entry.latencyMs,
        entry.ok ? 1 : 0,
      );
  }

  usageSummary(): {
    todayUsd: number;
    totalTurns: number;
    byModel: { providerId: string; model: string; turns: number; okRate: number; avgLatencyMs: number; costUsd: number; inputTokens: number; outputTokens: number }[];
  } {
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const todayRow = this.db
      .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM usage_ledger WHERE at >= ?')
      .get(`${todayPrefix}T00:00:00.000Z`) as { total: number };
    const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM usage_ledger').get() as { cnt: number };
    const rows = this.db
      .prepare(
        `SELECT provider_id, model, COUNT(*) AS turns, AVG(ok) AS ok_rate, AVG(latency_ms) AS avg_ms,
                SUM(cost_usd) AS cost_usd, SUM(input_tokens) AS in_tok, SUM(output_tokens) AS out_tok
         FROM usage_ledger GROUP BY provider_id, model ORDER BY turns DESC LIMIT 32`,
      )
      .all() as Record<string, unknown>[];
    return {
      todayUsd: Number(todayRow.total ?? 0),
      totalTurns: Number(countRow.cnt ?? 0),
      byModel: rows.map((r) => ({
        providerId: String(r.provider_id),
        model: String(r.model),
        turns: Number(r.turns),
        okRate: Math.round(Number(r.ok_rate ?? 0) * 100),
        avgLatencyMs: Math.round(Number(r.avg_ms ?? 0)),
        costUsd: Number(r.cost_usd ?? 0),
        inputTokens: Number(r.in_tok ?? 0),
        outputTokens: Number(r.out_tok ?? 0),
      })),
    };
  }
}

function mapProject(r: Record<string, unknown>): ProjectRecord {
  return {
    id: String(r.id),
    name: String(r.name),
    path: String(r.path),
    description: String(r.description ?? ''),
    checkpoint: String(r.checkpoint ?? ''),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapConversation(r: Record<string, unknown>): ConversationRecord {
  return {
    id: String(r.id),
    ...(r.project_id ? { projectId: String(r.project_id) } : {}),
    agentId: String(r.agent_id ?? 'engineer'),
    title: String(r.title),
    ...(r.model_override ? { modelOverride: String(r.model_override) } : {}),
    ...(r.provider_override ? { providerOverride: String(r.provider_override) } : {}),
    ...(r.worktree_path ? { worktreePath: String(r.worktree_path) } : {}),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapMessage(r: Record<string, unknown>): MessageRecord {
  return {
    id: String(r.id),
    conversationId: String(r.conversation_id),
    role: String(r.role) as MessageRecord['role'],
    content: String(r.content),
    ...(r.tool_calls ? { toolCalls: JSON.parse(String(r.tool_calls)) as unknown[] } : {}),
    ...(r.tool_name ? { toolName: String(r.tool_name) } : {}),
    ...(r.receipts ? { receipts: JSON.parse(String(r.receipts)) as unknown[] } : {}),
    ...(r.model ? { model: String(r.model) } : {}),
    createdAt: String(r.created_at),
  };
}

function mapSnapshot(r: Record<string, unknown>): FileSnapshot {
  return {
    id: String(r.id),
    conversationId: String(r.conversation_id),
    ...(r.project_id ? { projectId: String(r.project_id) } : {}),
    filePath: String(r.file_path),
    beforeContent: r.before_content === null ? null : String(r.before_content),
    afterContent: String(r.after_content),
    createdAt: String(r.created_at),
  };
}

function mapKnowledge(r: Record<string, unknown>): KnowledgeEntry {
  return {
    id: String(r.id),
    ...(r.project_id ? { projectId: String(r.project_id) } : {}),
    category: String(r.category) as KnowledgeEntry['category'],
    title: String(r.title),
    content: String(r.content),
    tags: r.tags ? (JSON.parse(String(r.tags)) as string[]) : [],
    updatedAt: String(r.updated_at),
  };
}
