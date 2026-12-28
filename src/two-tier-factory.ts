// Two-Tier Frontier -> Local GPU Factory for Noetrel Core.
// Uses a strong Frontier Architect for planning, executes heavy build + QA iterations on local GPU
// workers to minimize cloud spend, and escalates to a Frontier Oracle only if local retries fail.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import type { CoreStore } from './store.ts';
import type { CoreTurnEngine } from './turn-engine.ts';
import { parseBreakerVerdict } from './war-room.ts';

export interface FactoryRunRecord {
  readonly id: string;
  readonly projectId?: string;
  readonly objective: string;
  readonly status: 'running' | 'completed' | 'escalated' | 'failed';
  readonly frontierSpec: string;
  readonly localBuild: string;
  readonly localQa: string;
  readonly oracleFix?: string;
  readonly estimatedLocalSavingsTokens: number;
  readonly createdAt: string;
  readonly completedAt?: string;
}

const FACTORY_SCHEMA = defineSchema('core.factory', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS factory_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      objective TEXT NOT NULL,
      status TEXT NOT NULL,
      frontier_spec TEXT NOT NULL DEFAULT '',
      local_build TEXT NOT NULL DEFAULT '',
      local_qa TEXT NOT NULL DEFAULT '',
      oracle_fix TEXT,
      estimated_savings_tokens INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
  `);
});

export class TwoTierFactory {
  readonly #db: DatabaseSync;
  readonly #store: CoreStore;
  readonly #engine: CoreTurnEngine;

  constructor(db: DatabaseSync, store: CoreStore, engine: CoreTurnEngine) {
    this.#db = db;
    this.#store = store;
    this.#engine = engine;
    ensureSchema(db, FACTORY_SCHEMA);
  }

  async run(input: {
    objective: string;
    projectId?: string;
    frontierProviderId?: string;
    frontierModel?: string;
    localProviderId?: string;
    localModel?: string;
  }): Promise<FactoryRunRecord> {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const settings = this.#store.getSettings();
    const localProv =
      input.localProviderId ?? settings.providers.find((p) => p.local && p.enabled)?.id ?? settings.defaultProviderId;
    const frontierProv =
      input.frontierProviderId ?? settings.providers.find((p) => !p.local && p.enabled)?.id ?? settings.defaultProviderId;

    this.#db
      .prepare('INSERT INTO factory_runs (id, project_id, objective, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, input.projectId ?? null, input.objective.trim(), 'running', createdAt);

    // Tier 1: Frontier Architect Spec
    const specConv = this.#store.createConversation({
      title: `[Factory Spec] ${input.objective.slice(0, 44)}`,
      projectId: input.projectId,
      agentId: 'architect',
      providerOverride: frontierProv,
      modelOverride: input.frontierModel,
    });
    const specRes = await this.#engine.runTurn(
      specConv.id,
      `Produce a tight, step-by-step engineering specification for a local worker to execute:\n${input.objective}`,
      () => {},
      { maxSteps: 4 },
    );

    // Tier 2: Local GPU Builder + Local QA Breaker
    const buildConv = this.#store.createConversation({
      title: `[Factory Local Build] ${input.objective.slice(0, 40)}`,
      projectId: input.projectId,
      agentId: 'engineer',
      providerOverride: localProv,
      modelOverride: input.localModel,
    });
    const buildRes = await this.#engine.runTurn(
      buildConv.id,
      `Implement this specification cleanly and run tests:\n\n${specRes.text}`,
      () => {},
      { maxSteps: 10 },
    );

    const qaConv = this.#store.createConversation({
      title: `[Factory Local QA] ${input.objective.slice(0, 40)}`,
      projectId: input.projectId,
      agentId: 'qa-breaker',
      providerOverride: localProv,
      modelOverride: input.localModel,
    });
    const qaRes = await this.#engine.runTurn(
      qaConv.id,
      `Verify the build against the spec. Reply ending with "VERDICT: PASS" or "VERDICT: FAIL".\n\nSpec:\n${specRes.text}\n\nBuild:\n${buildRes.text}`,
      () => {},
      { maxSteps: 6 },
    );

    const verdict = parseBreakerVerdict(qaRes.text);
    const savedTokens = Math.max(500, Math.round((buildRes.text.length + qaRes.text.length) / 3.5));

    let status: FactoryRunRecord['status'] = 'completed';
    let oracleFix: string | undefined;

    if (verdict === 'FAIL') {
      const oracleConv = this.#store.createConversation({
        title: `[Factory Oracle Escalation]`,
        projectId: input.projectId,
        agentId: 'engineer',
        providerOverride: frontierProv,
        modelOverride: input.frontierModel,
      });
      const oracleRes = await this.#engine.runTurn(
        oracleConv.id,
        `Local worker QA failed. Resolve the remaining defects:\n\nObjective: ${input.objective}\n\nQA Report:\n${qaRes.text}`,
        () => {},
        { maxSteps: 8 },
      );
      oracleFix = oracleRes.text;
      status = 'escalated';
    }

    this.#db
      .prepare(
        `UPDATE factory_runs SET status = ?, frontier_spec = ?, local_build = ?, local_qa = ?, oracle_fix = ?,
         estimated_savings_tokens = ?, completed_at = ? WHERE id = ?`,
      )
      .run(status, specRes.text, buildRes.text, qaRes.text, oracleFix ?? null, savedTokens, new Date().toISOString(), id);

    return this.get(id)!;
  }

  get(id: string): FactoryRunRecord | undefined {
    const r = this.#db.prepare('SELECT * FROM factory_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id),
      ...(r.project_id ? { projectId: String(r.project_id) } : {}),
      objective: String(r.objective),
      status: String(r.status) as FactoryRunRecord['status'],
      frontierSpec: String(r.frontier_spec ?? ''),
      localBuild: String(r.local_build ?? ''),
      localQa: String(r.local_qa ?? ''),
      ...(r.oracle_fix ? { oracleFix: String(r.oracle_fix) } : {}),
      estimatedLocalSavingsTokens: Number(r.estimated_savings_tokens ?? 0),
      createdAt: String(r.created_at),
      ...(r.completed_at ? { completedAt: String(r.completed_at) } : {}),
    };
  }

  list(limit = 30): FactoryRunRecord[] {
    const rows = this.#db.prepare('SELECT id FROM factory_runs ORDER BY created_at DESC LIMIT ?').all(limit) as { id: string }[];
    return rows.map((r) => this.get(String(r.id))!).filter(Boolean);
  }
}
