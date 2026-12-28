// Work Channels (Slack, Teams, GitHub, GitLab, Email/Google Workspace/M365),
// SSH Remote Hosts & Fleet Ops, and Live Pilot / Browser Operator state for Noetrel Core.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { defineSchema, ensureSchema } from '../db-schema.ts';
import type { RegisteredTool } from '../tools/registry.ts';
import type { CoreVault } from '../vault.ts';

const execFileAsync = promisify(execFile);

export type WorkChannelKind = 'github' | 'gitlab' | 'slack' | 'teams' | 'email' | 'google-workspace' | 'm365' | 'webhook';

export interface WorkChannelConfig {
  readonly id: string;
  readonly kind: WorkChannelKind;
  readonly label: string;
  readonly endpoint: string;
  readonly enabled: boolean;
  readonly hasSecret: boolean;
  readonly updatedAt: string;
}

export interface SshHostConfig {
  readonly id: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly keyPath?: string;
  readonly role: 'dev' | 'staging' | 'production' | 'fleet';
  readonly updatedAt: string;
}

export type PilotMode = 'off' | 'guide-me' | 'execute-careful' | 'execute-fast';

const INFRA_SCHEMA = defineSchema('core.infra', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_channels (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      endpoint TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ssh_hosts (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22,
      username TEXT NOT NULL,
      key_path TEXT,
      role TEXT NOT NULL DEFAULT 'dev',
      updated_at TEXT NOT NULL
    );
  `);
});

export class WorkInfraHub {
  readonly #db: DatabaseSync;
  readonly #vault: CoreVault;
  #pilotMode: PilotMode = 'off';

  constructor(db: DatabaseSync, vault: CoreVault) {
    this.#db = db;
    this.#vault = vault;
    ensureSchema(db, INFRA_SCHEMA);
  }

  getPilotMode(): PilotMode {
    return this.#pilotMode;
  }

  setPilotMode(mode: PilotMode): PilotMode {
    this.#pilotMode = mode;
    return this.#pilotMode;
  }

  // --- Work Channels ---
  upsertChannel(input: {
    id?: string;
    kind: WorkChannelKind;
    label: string;
    endpoint?: string;
    secret?: string;
    enabled?: boolean;
  }): WorkChannelConfig {
    const id = input.id?.trim() || `${input.kind}-${randomUUID().slice(0, 8)}`;
    const updatedAt = new Date().toISOString();
    if (input.secret?.trim()) this.#vault.set(`channel:${id}`, input.secret.trim());
    this.#db
      .prepare(
        `INSERT INTO work_channels (id, kind, label, endpoint, enabled, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET label = excluded.label, endpoint = excluded.endpoint, enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(id, input.kind, input.label.trim(), input.endpoint?.trim() ?? '', input.enabled === false ? 0 : 1, updatedAt);
    return this.listChannels().find((c) => c.id === id)!;
  }

  listChannels(): WorkChannelConfig[] {
    const rows = this.#db.prepare('SELECT * FROM work_channels ORDER BY updated_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => {
      const id = String(r.id);
      return {
        id,
        kind: String(r.kind) as WorkChannelKind,
        label: String(r.label),
        endpoint: String(r.endpoint ?? ''),
        enabled: Number(r.enabled) === 1,
        hasSecret: this.#vault.has(`channel:${id}`),
        updatedAt: String(r.updated_at),
      };
    });
  }

  deleteChannel(id: string): boolean {
    this.#vault.delete(`channel:${id}`);
    const r = this.#db.prepare('DELETE FROM work_channels WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }

  // --- SSH & Fleet Ops ---
  upsertSshHost(input: {
    id?: string;
    label: string;
    host: string;
    port?: number;
    username: string;
    keyPath?: string;
    role?: SshHostConfig['role'];
  }): SshHostConfig {
    const id = input.id?.trim() || randomUUID().slice(0, 12);
    const updatedAt = new Date().toISOString();
    const port = Math.max(1, Math.min(65535, Number(input.port ?? 22)));
    this.#db
      .prepare(
        `INSERT INTO ssh_hosts (id, label, host, port, username, key_path, role, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET label = excluded.label, host = excluded.host, port = excluded.port,
           username = excluded.username, key_path = excluded.key_path, role = excluded.role, updated_at = excluded.updated_at`,
      )
      .run(id, input.label.trim(), input.host.trim(), port, input.username.trim(), input.keyPath?.trim() ?? null, input.role ?? 'dev', updatedAt);
    return this.listSshHosts().find((h) => h.id === id)!;
  }

  listSshHosts(): SshHostConfig[] {
    const rows = this.#db.prepare('SELECT * FROM ssh_hosts ORDER BY label ASC').all() as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      label: String(r.label),
      host: String(r.host),
      port: Number(r.port ?? 22),
      username: String(r.username),
      ...(r.key_path ? { keyPath: String(r.key_path) } : {}),
      role: String(r.role ?? 'dev') as SshHostConfig['role'],
      updatedAt: String(r.updated_at),
    }));
  }

  deleteSshHost(id: string): boolean {
    const r = this.#db.prepare('DELETE FROM ssh_hosts WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }

  async runSshCommand(hostId: string, command: string): Promise<{ ok: boolean; output: string }> {
    const h = this.listSshHosts().find((x) => x.id === hostId);
    if (!h) return { ok: false, output: `SSH host not found: ${hostId}` };
    const args = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-p', String(h.port)];
    if (h.keyPath) args.push('-i', h.keyPath);
    args.push(`${h.username}@${h.host}`, command);
    try {
      const res = await execFileAsync('ssh', args, { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
      return { ok: true, output: `${res.stdout}${res.stderr}`.trim() };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return { ok: false, output: `${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`.trim() };
    }
  }

  createTools(): RegisteredTool[] {
    return [
      {
        definition: {
          name: 'ssh_exec',
          description: 'Execute an approved command on a registered SSH server or fleet node.',
          category: 'ops',
          risk: 'exec',
          parameters: {
            type: 'object',
            properties: {
              hostId: { type: 'string', description: 'Registered SSH host ID' },
              command: { type: 'string', description: 'Remote shell command' },
            },
            required: ['hostId', 'command'],
          },
        },
        run: async (args) => {
          const res = await this.runSshCommand(String(args.hostId ?? ''), String(args.command ?? ''));
          return {
            ok: res.ok,
            output: res.output || '(no output)',
            receipt: { tool: 'ssh_exec', summary: `SSH ${args.hostId}: ${String(args.command).slice(0, 60)}` },
          };
        },
      },
    ];
  }
}
