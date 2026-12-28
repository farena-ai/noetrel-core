// Versioned SQLite schema steps so store initialization is fast, deterministic, and additive.
import type { DatabaseSync } from 'node:sqlite';

export interface SchemaStep {
  readonly name: string;
  readonly version: number;
  readonly install: (db: DatabaseSync) => void;
}

const steps = new Map<string, SchemaStep>();
const seen = new WeakMap<DatabaseSync, Map<string, number>>();

export function defineSchema(name: string, version: number, install: (db: DatabaseSync) => void): SchemaStep {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error(`Invalid schema step name: ${name}`);
  if (!Number.isInteger(version) || version < 1) throw new Error(`Invalid schema version for ${name}: ${version}`);
  const existing = steps.get(name);
  if (existing && (existing.version !== version || existing.install.toString() !== install.toString())) {
    throw new Error(`Duplicate schema step definition: ${name}`);
  }
  const step: SchemaStep = { name, version, install };
  steps.set(name, step);
  return step;
}

function recorded(db: DatabaseSync): Map<string, number> {
  let map = seen.get(db);
  if (map) return map;
  map = new Map();
  try {
    const rows = db.prepare('SELECT module, version FROM schema_versions').all() as { module: string; version: number }[];
    for (const row of rows) map.set(String(row.module), Number(row.version));
  } catch {
    /* table does not exist yet */
  }
  seen.set(db, map);
  return map;
}

export function ensureSchema(db: DatabaseSync, step: SchemaStep): boolean {
  const map = recorded(db);
  if (map.get(step.name) === step.version) return false;
  step.install(db);
  db.exec('CREATE TABLE IF NOT EXISTS schema_versions (module TEXT PRIMARY KEY, version INTEGER NOT NULL, at TEXT NOT NULL)');
  db.prepare(
    'INSERT INTO schema_versions (module, version, at) VALUES (?, ?, ?) ON CONFLICT(module) DO UPDATE SET version = excluded.version, at = excluded.at',
  ).run(step.name, step.version, new Date().toISOString());
  map.set(step.name, step.version);
  return true;
}
