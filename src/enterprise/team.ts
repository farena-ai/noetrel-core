// Optional Team & Enterprise Governance Layer for Noetrel Core.
// Provides Organizations, Team Members, Workspace RBAC, Invite Codes, OIDC/SSO Config,
// and Per-Workspace Spending Ceilings without complicating default Workstation mode.
import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from '../db-schema.ts';

export type TeamRole = 'org_admin' | 'manager' | 'engineer' | 'viewer';

export interface TeamMember {
  readonly id: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: TeamRole;
  readonly status: 'active' | 'invited' | 'disabled';
  readonly createdAt: string;
}

export interface TeamWorkspace {
  readonly id: string;
  readonly name: string;
  readonly monthlyBudgetUsd: number;
  readonly allowedModelIds: string[];
  readonly createdAt: string;
}

export interface SsoProviderConfig {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly scimEnabled: boolean;
  readonly enabled: boolean;
  readonly updatedAt: string;
}

const ENTERPRISE_SCHEMA = defineSchema('core.enterprise', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_members (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL,
      invite_code TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS team_workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      monthly_budget_usd REAL NOT NULL DEFAULT 0,
      allowed_models_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_grants (
      workspace_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      role TEXT NOT NULL,
      PRIMARY KEY (workspace_id, member_id),
      FOREIGN KEY (workspace_id) REFERENCES team_workspaces(id) ON DELETE CASCADE,
      FOREIGN KEY (member_id) REFERENCES team_members(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS sso_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      issuer_url TEXT NOT NULL,
      client_id TEXT NOT NULL,
      scim_enabled INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
});

export class TeamGovernance {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, ENTERPRISE_SCHEMA);
  }

  inviteMember(email: string, displayName: string, role: TeamRole): { member: TeamMember; inviteCode: string } {
    const id = randomUUID();
    const inviteCode = `ncore_inv_${randomBytes(12).toString('base64url')}`;
    const createdAt = new Date().toISOString();
    this.#db
      .prepare('INSERT INTO team_members (id, email, display_name, role, status, invite_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, email.trim().toLowerCase(), displayName.trim(), role, 'invited', inviteCode, createdAt);
    return {
      member: { id, email: email.trim().toLowerCase(), displayName: displayName.trim(), role, status: 'invited', createdAt },
      inviteCode,
    };
  }

  acceptInvite(inviteCode: string): TeamMember | undefined {
    const row = this.#db.prepare('SELECT * FROM team_members WHERE invite_code = ? AND status = ?').get(inviteCode.trim(), 'invited') as Record<string, unknown> | undefined;
    if (!row) return undefined;
    this.#db.prepare('UPDATE team_members SET status = ?, invite_code = NULL WHERE id = ?').run('active', String(row.id));
    return this.listMembers().find((m) => m.id === String(row.id));
  }

  listMembers(): TeamMember[] {
    const rows = this.#db.prepare('SELECT * FROM team_members ORDER BY created_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      email: String(r.email),
      displayName: String(r.display_name),
      role: String(r.role) as TeamRole,
      status: String(r.status) as TeamMember['status'],
      createdAt: String(r.created_at),
    }));
  }

  createWorkspace(name: string, monthlyBudgetUsd = 0, allowedModelIds: string[] = []): TeamWorkspace {
    const rec: TeamWorkspace = {
      id: randomUUID(),
      name: name.trim(),
      monthlyBudgetUsd: Math.max(0, Number(monthlyBudgetUsd)),
      allowedModelIds,
      createdAt: new Date().toISOString(),
    };
    this.#db
      .prepare('INSERT INTO team_workspaces (id, name, monthly_budget_usd, allowed_models_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(rec.id, rec.name, rec.monthlyBudgetUsd, JSON.stringify(rec.allowedModelIds), rec.createdAt);
    return rec;
  }

  grantWorkspaceRole(workspaceId: string, memberId: string, role: TeamRole): void {
    this.#db
      .prepare(
        `INSERT INTO workspace_grants (workspace_id, member_id, role) VALUES (?, ?, ?)
         ON CONFLICT(workspace_id, member_id) DO UPDATE SET role = excluded.role`,
      )
      .run(workspaceId, memberId, role);
  }

  checkWorkspaceAccess(workspaceId: string, memberId: string): TeamRole | undefined {
    const r = this.#db
      .prepare('SELECT role FROM workspace_grants WHERE workspace_id = ? AND member_id = ?')
      .get(workspaceId, memberId) as { role?: string } | undefined;
    return r?.role as TeamRole | undefined;
  }

  listWorkspaces(): TeamWorkspace[] {
    const rows = this.#db.prepare('SELECT * FROM team_workspaces ORDER BY created_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      monthlyBudgetUsd: Number(r.monthly_budget_usd ?? 0),
      allowedModelIds: JSON.parse(String(r.allowed_models_json ?? '[]')) as string[],
      createdAt: String(r.created_at),
    }));
  }

  configureSso(cfg: Omit<SsoProviderConfig, 'updatedAt'>): SsoProviderConfig {
    const updatedAt = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO sso_config (id, issuer_url, client_id, scim_enabled, enabled, updated_at)
         VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET issuer_url = excluded.issuer_url, client_id = excluded.client_id,
           scim_enabled = excluded.scim_enabled, enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(cfg.issuerUrl.trim(), cfg.clientId.trim(), cfg.scimEnabled ? 1 : 0, cfg.enabled ? 1 : 0, updatedAt);
    return { ...cfg, updatedAt };
  }

  getSso(): SsoProviderConfig | undefined {
    const r = this.#db.prepare('SELECT * FROM sso_config WHERE id = 1').get() as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      issuerUrl: String(r.issuer_url),
      clientId: String(r.client_id),
      scimEnabled: Number(r.scim_enabled) === 1,
      enabled: Number(r.enabled) === 1,
      updatedAt: String(r.updated_at),
    };
  }
}
