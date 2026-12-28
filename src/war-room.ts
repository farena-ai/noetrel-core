// Adversarial Engineering War Room for Noetrel Core.
// Pipeline: Architect -> Builder -> QA Breaker -> Fix & Re-Verify loop using Role Agents.
// Completely decoupled from companion personas or social community stores.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import type { CoreStore } from './store.ts';
import type { CoreTurnEngine } from './turn-engine.ts';

export interface WarRoomStage {
  readonly round: number;
  readonly role: 'architect' | 'builder' | 'qa-breaker';
  readonly output: string;
  readonly verdict?: 'PASS' | 'FAIL';
  readonly at: string;
}

export interface WarRoomRecord {
  readonly id: string;
  readonly projectId?: string;
  readonly objective: string;
  readonly status: 'running' | 'passed' | 'failed';
  readonly rounds: number;
  readonly stages: WarRoomStage[];
  readonly createdAt: string;
  readonly completedAt?: string;
}

const WAR_ROOM_SCHEMA = defineSchema('core.war_room', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS war_rooms (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      objective TEXT NOT NULL,
      status TEXT NOT NULL,
      rounds INTEGER NOT NULL DEFAULT 0,
      stages_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
  `);
});

export function parseBreakerVerdict(text: string): 'PASS' | 'FAIL' {
  if (/\bVERDICT\s*:\s*PASS\b/i.test(text)) return 'PASS';
  if (/\bVERDICT\s*:\s*FAIL\b/i.test(text)) return 'FAIL';
  return /\b(all checks? pass|no defects? found|approved)\b/i.test(text) && !/\b(fail|bug|defect|broken|error)\b/i.test(text)
    ? 'PASS'
    : 'FAIL';
}

export class WarRoomOrchestrator {
  readonly #db: DatabaseSync;
  readonly #store: CoreStore;
  readonly #engine: CoreTurnEngine;

  constructor(db: DatabaseSync, store: CoreStore, engine: CoreTurnEngine) {
    this.#db = db;
    this.#store = store;
    this.#engine = engine;
    ensureSchema(db, WAR_ROOM_SCHEMA);
  }

  async run(input: { objective: string; projectId?: string; maxRounds?: number }): Promise<WarRoomRecord> {
    const id = randomUUID();
    const createdAt = new Date().toISOString();
    const maxRounds = Math.max(1, Math.min(5, input.maxRounds ?? 3));
    const stages: WarRoomStage[] = [];

    this.#db
      .prepare('INSERT INTO war_rooms (id, project_id, objective, status, rounds, stages_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, input.projectId ?? null, input.objective.trim(), 'running', 0, '[]', createdAt);

    const saveStages = (status: WarRoomRecord['status'], rounds: number, done = false) => {
      this.#db
        .prepare('UPDATE war_rooms SET status = ?, rounds = ?, stages_json = ?, completed_at = ? WHERE id = ?')
        .run(status, rounds, JSON.stringify(stages), done ? new Date().toISOString() : null, id);
    };

    // Stage 1: Architect
    const archConv = this.#store.createConversation({ title: `[WarRoom Architect] ${input.objective.slice(0, 48)}`, projectId: input.projectId, agentId: 'architect' });
    const archRes = await this.#engine.runTurn(
      archConv.id,
      `Design a concrete, minimal implementation plan and acceptance tests for:\n${input.objective}`,
      () => {},
      { maxSteps: 6 },
    );
    stages.push({ round: 1, role: 'architect', output: archRes.text, at: new Date().toISOString() });
    saveStages('running', 1);

    let lastFeedback = '';
    let passed = false;

    for (let round = 1; round <= maxRounds; round++) {
      // Stage 2: Builder
      const buildConv = this.#store.createConversation({ title: `[WarRoom Builder R${round}]`, projectId: input.projectId, agentId: 'engineer' });
      const buildPrompt = round === 1
        ? `Implement the Architect's plan:\n\n${archRes.text}\n\nObjective: ${input.objective}`
        : `Fix all issues reported by QA Breaker in round ${round - 1}:\n\n${lastFeedback}\n\nOriginal Objective: ${input.objective}`;
      const buildRes = await this.#engine.runTurn(buildConv.id, buildPrompt, () => {}, { maxSteps: 12 });
      stages.push({ round, role: 'builder', output: buildRes.text, at: new Date().toISOString() });
      saveStages('running', round);

      // Stage 3: QA Breaker
      const qaConv = this.#store.createConversation({ title: `[WarRoom QA R${round}]`, projectId: input.projectId, agentId: 'qa-breaker' });
      const qaPrompt =
        `Adversarially verify this build against the objective and plan.\n` +
        `Objective: ${input.objective}\n\nBuilder report:\n${buildRes.text}\n\n` +
        `End your response with an explicit line: "VERDICT: PASS" or "VERDICT: FAIL".`;
      const qaRes = await this.#engine.runTurn(qaConv.id, qaPrompt, () => {}, { maxSteps: 8 });
      const verdict = parseBreakerVerdict(qaRes.text);
      stages.push({ round, role: 'qa-breaker', output: qaRes.text, verdict, at: new Date().toISOString() });
      lastFeedback = qaRes.text;

      if (verdict === 'PASS') {
        passed = true;
        saveStages('passed', round, true);
        break;
      }
      saveStages(round === maxRounds ? 'failed' : 'running', round, round === maxRounds);
    }

    if (!passed) saveStages('failed', maxRounds, true);
    return this.get(id)!;
  }

  get(id: string): WarRoomRecord | undefined {
    const r = this.#db.prepare('SELECT * FROM war_rooms WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id),
      ...(r.project_id ? { projectId: String(r.project_id) } : {}),
      objective: String(r.objective),
      status: String(r.status) as WarRoomRecord['status'],
      rounds: Number(r.rounds ?? 0),
      stages: JSON.parse(String(r.stages_json ?? '[]')) as WarRoomStage[],
      createdAt: String(r.created_at),
      ...(r.completed_at ? { completedAt: String(r.completed_at) } : {}),
    };
  }

  list(limit = 30): WarRoomRecord[] {
    const rows = this.#db.prepare('SELECT id FROM war_rooms ORDER BY created_at DESC LIMIT ?').all(limit) as { id: string }[];
    return rows.map((r) => this.get(String(r.id))!).filter(Boolean);
  }
}
