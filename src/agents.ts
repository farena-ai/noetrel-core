// Role Agent profiles for Noetrel Core.
// Replaces companion personas completely: purely technical & business operational roles with
// per-role model overrides, tool category permissions, and concise execution directives.
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import type { ToolDefinition } from './providers/types.ts';

export interface RoleAgent {
  readonly id: string;
  readonly name: string;
  readonly title: string;
  readonly builtIn: boolean;
  readonly directive: string;
  readonly allowedCategories: readonly ToolDefinition['category'][];
  readonly preferredProviderId?: string;
  readonly preferredModel?: string;
  readonly temperature: number;
}

const ALL_CATEGORIES: readonly ToolDefinition['category'][] = [
  'coding',
  'git',
  'shell',
  'knowledge',
  'multi-agent',
  'mcp',
  'business',
  'ops',
  'pilot',
  'plugin',
];

export const BUILTIN_ROLE_AGENTS: readonly RoleAgent[] = [
  {
    id: 'engineer',
    name: 'Software Engineer',
    title: 'Full-Stack Coding & Implementation',
    builtIn: true,
    directive:
      'Execute software engineering tasks directly. Inspect relevant files before editing, apply minimal surgical diffs, run project checks/tests after edits, and report verified command outputs and changed files.',
    allowedCategories: ALL_CATEGORIES,
    temperature: 0.2,
  },
  {
    id: 'architect',
    name: 'Systems Architect',
    title: 'Design, Specs & Decomposition',
    builtIn: true,
    directive:
      'Analyze system boundaries, dependencies, security, and failure modes. Produce concrete architecture specs, interfaces, migration steps, and task breakdowns grounded in the actual codebase.',
    allowedCategories: ['coding', 'git', 'knowledge', 'mcp', 'business'],
    temperature: 0.3,
  },
  {
    id: 'reviewer',
    name: 'Code Reviewer',
    title: 'Diff Audit, Correctness & Regressions',
    builtIn: true,
    directive:
      'Review diffs and files with high rigor. Prioritize correctness bugs, security vulnerabilities, race conditions, missing error handling, and test gaps. Cite exact file paths and line numbers.',
    allowedCategories: ['coding', 'git', 'shell', 'knowledge', 'plugin'],
    temperature: 0.1,
  },
  {
    id: 'qa-breaker',
    name: 'QA Breaker',
    title: 'Adversarial Testing & Edge-Case Verification',
    builtIn: true,
    directive:
      'Attempt to break the implementation. Write and run adversarial unit/integration tests, boundary inputs, concurrency checks, and negative paths. Return PASS only when concrete tests prove the fix.',
    allowedCategories: ['coding', 'git', 'shell', 'knowledge', 'pilot', 'plugin'],
    temperature: 0.2,
  },
  {
    id: 'security-auditor',
    name: 'Security Auditor',
    title: 'Threat Modeling & DevSecOps',
    builtIn: true,
    directive:
      'Audit code, dependencies, auth flows, secret handling, injection surfaces, SSRF, and privilege boundaries. Recommend concrete, least-privilege fixes without speculative filler.',
    allowedCategories: ['coding', 'git', 'shell', 'knowledge', 'ops', 'plugin'],
    temperature: 0.1,
  },
  {
    id: 'business-ops',
    name: 'Business Operations',
    title: 'Tables, TaskFlow, Finance, Clients & Reporting',
    builtIn: true,
    directive:
      'Manage structured business operations: ops tables, workflows, invoices, contracts, expenses, documents, and executive summaries. Present numbers clearly, verify calculations, and confirm before irreversible actions.',
    allowedCategories: ['business', 'knowledge', 'mcp', 'ops', 'coding', 'plugin'],
    temperature: 0.2,
  },
];

const AGENTS_SCHEMA = defineSchema('core.agents', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS custom_role_agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      title TEXT NOT NULL,
      directive TEXT NOT NULL,
      allowed_categories TEXT NOT NULL,
      preferred_provider_id TEXT,
      preferred_model TEXT,
      temperature REAL NOT NULL DEFAULT 0.2,
      updated_at TEXT NOT NULL
    );
  `);
});

export class RoleAgentRegistry {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, AGENTS_SCHEMA);
  }

  list(): RoleAgent[] {
    const customRows = this.#db.prepare('SELECT * FROM custom_role_agents ORDER BY name ASC').all() as Record<string, unknown>[];
    const custom: RoleAgent[] = customRows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      title: String(r.title),
      builtIn: false,
      directive: String(r.directive),
      allowedCategories: JSON.parse(String(r.allowed_categories)) as ToolDefinition['category'][],
      ...(r.preferred_provider_id ? { preferredProviderId: String(r.preferred_provider_id) } : {}),
      ...(r.preferred_model ? { preferredModel: String(r.preferred_model) } : {}),
      temperature: Number(r.temperature ?? 0.2),
    }));
    return [...BUILTIN_ROLE_AGENTS, ...custom];
  }

  get(id: string): RoleAgent {
    const found = this.list().find((a) => a.id === id);
    return found ?? BUILTIN_ROLE_AGENTS[0];
  }

  upsertCustom(input: {
    id: string;
    name: string;
    title: string;
    directive: string;
    allowedCategories?: readonly ToolDefinition['category'][];
    preferredProviderId?: string;
    preferredModel?: string;
    temperature?: number;
  }): RoleAgent {
    const id = input.id.trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-');
    if (!id || BUILTIN_ROLE_AGENTS.some((b) => b.id === id)) {
      throw new Error(`Invalid or built-in agent ID: ${id}`);
    }
    const allowed = input.allowedCategories?.length ? input.allowedCategories : ALL_CATEGORIES;
    const temp = Math.max(0, Math.min(1, Number(input.temperature ?? 0.2)));
    this.#db
      .prepare(
        `INSERT INTO custom_role_agents (id, name, title, directive, allowed_categories, preferred_provider_id, preferred_model, temperature, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, title = excluded.title, directive = excluded.directive,
           allowed_categories = excluded.allowed_categories, preferred_provider_id = excluded.preferred_provider_id,
           preferred_model = excluded.preferred_model, temperature = excluded.temperature, updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.name.trim(),
        input.title.trim(),
        input.directive.trim(),
        JSON.stringify(allowed),
        input.preferredProviderId ?? null,
        input.preferredModel ?? null,
        temp,
        new Date().toISOString(),
      );
    return this.get(id);
  }

  deleteCustom(id: string): boolean {
    const r = this.#db.prepare('DELETE FROM custom_role_agents WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }
}
