// Append-only SQLite audit log for tool execution, approvals, auth, vault, and enterprise events.
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';

export interface AuditEvent {
  readonly id?: number;
  readonly at: string;
  readonly actor: string;
  readonly role: string;
  readonly action: string;
  readonly target: string;
  readonly outcome: 'ok' | 'denied' | 'failed' | 'blocked';
  readonly detail?: string;
}

const AUDIT_SCHEMA = defineSchema('core.audit', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      actor TEXT NOT NULL,
      role TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      outcome TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_events(at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_events(action);
  `);
});

export class CoreAudit {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
    ensureSchema(db, AUDIT_SCHEMA);
  }

  record(event: Omit<AuditEvent, 'id' | 'at'> & { at?: string }): void {
    this.#db
      .prepare(
        'INSERT INTO audit_events (at, actor, role, action, target, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        event.at ?? new Date().toISOString(),
        event.actor,
        event.role,
        event.action,
        event.target,
        event.outcome,
        event.detail ?? null,
      );
  }

  list(limit = 100, actionFilter?: string): AuditEvent[] {
    const cap = Math.max(1, Math.min(500, limit));
    const rows = actionFilter
      ? (this.#db
          .prepare(
            'SELECT id, at, actor, role, action, target, outcome, detail FROM audit_events WHERE action = ? ORDER BY id DESC LIMIT ?',
          )
          .all(actionFilter, cap) as Record<string, unknown>[])
      : (this.#db
          .prepare(
            'SELECT id, at, actor, role, action, target, outcome, detail FROM audit_events ORDER BY id DESC LIMIT ?',
          )
          .all(cap) as Record<string, unknown>[]);
    return rows.map((r) => ({
      id: Number(r.id),
      at: String(r.at),
      actor: String(r.actor),
      role: String(r.role),
      action: String(r.action),
      target: String(r.target),
      outcome: String(r.outcome) as AuditEvent['outcome'],
      ...(r.detail ? { detail: String(r.detail) } : {}),
    }));
  }
}
