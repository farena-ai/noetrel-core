// Autonomous Goals (/goal) and Scheduled Loops (/loop) for Noetrel Core.
// Goals run a real host Done-When verification command after every round rather than trusting
// unverified model claims; Loops run bounded periodic checks with change-only alerting.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import type { CoreStore } from './store.ts';
import { condenseOutput, runShellCommand } from './tools/coding.ts';
import type { CoreTurnEngine } from './turn-engine.ts';

export interface GoalRecord {
  readonly id: string;
  readonly projectId?: string;
  readonly conversationId: string;
  readonly objective: string;
  readonly doneWhenCommand: string;
  readonly maxRounds: number;
  readonly roundsCompleted: number;
  readonly status: 'running' | 'passed' | 'failed';
  readonly lastCheckExitCode?: number;
  readonly lastCheckOutput: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LoopRecord {
  readonly id: string;
  readonly projectId?: string;
  readonly name: string;
  readonly command: string;
  readonly intervalSec: number;
  readonly maxRuns: number;
  readonly runsCompleted: number;
  readonly enabled: boolean;
  readonly lastOutput: string;
  readonly lastExitCode?: number;
  readonly updatedAt: string;
}

const GOALS_SCHEMA = defineSchema('core.goals', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS core_goals (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      conversation_id TEXT NOT NULL,
      objective TEXT NOT NULL,
      done_when_command TEXT NOT NULL,
      max_rounds INTEGER NOT NULL DEFAULT 5,
      rounds_completed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      last_check_exit_code INTEGER,
      last_check_output TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS core_loops (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      name TEXT NOT NULL,
      command TEXT NOT NULL,
      interval_sec INTEGER NOT NULL DEFAULT 300,
      max_runs INTEGER NOT NULL DEFAULT 24,
      runs_completed INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_output TEXT NOT NULL DEFAULT '',
      last_exit_code INTEGER,
      updated_at TEXT NOT NULL
    );
  `);
});

export class GoalRunner {
  readonly #db: DatabaseSync;
  readonly #store: CoreStore;
  readonly #engine: CoreTurnEngine;
  readonly #defaultWorkspacesDir: string;

  constructor(db: DatabaseSync, store: CoreStore, engine: CoreTurnEngine, defaultWorkspacesDir: string) {
    this.#db = db;
    this.#store = store;
    this.#engine = engine;
    this.#defaultWorkspacesDir = defaultWorkspacesDir;
    ensureSchema(db, GOALS_SCHEMA);
  }

  async runGoal(input: {
    objective: string;
    doneWhenCommand: string;
    projectId?: string;
    maxRounds?: number;
  }): Promise<GoalRecord> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const maxRounds = Math.max(1, Math.min(20, input.maxRounds ?? 5));
    const conv = this.#store.createConversation({
      title: `[Goal] ${input.objective.slice(0, 50)}`,
      projectId: input.projectId,
      agentId: 'engineer',
    });
    const project = input.projectId ? this.#store.getProject(input.projectId) : undefined;
    const cwd = project?.path && existsSync(project.path) ? project.path : this.#defaultWorkspacesDir;

    this.#db
      .prepare(
        `INSERT INTO core_goals (id, project_id, conversation_id, objective, done_when_command, max_rounds, rounds_completed, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 'running', ?, ?)`,
      )
      .run(id, input.projectId ?? null, conv.id, input.objective.trim(), input.doneWhenCommand.trim(), maxRounds, now, now);

    let lastFailure = '';
    for (let round = 1; round <= maxRounds; round++) {
      const prompt = round === 1
        ? `Goal: ${input.objective}\nDone-when verification command (run by harness after your round): ${input.doneWhenCommand}`
        : `Round ${round}/${maxRounds}. The Done-When check failed with:\n${lastFailure}\nFix the root cause without weakening tests.`;

      await this.#engine.runTurn(conv.id, prompt, () => {}, { maxSteps: 10 });
      const check = await runShellCommand(input.doneWhenCommand, cwd, 120_000);
      const condensed = condenseOutput(check.output, 2500);
      const passed = check.exitCode === 0;
      this.#db
        .prepare(
          'UPDATE core_goals SET rounds_completed = ?, status = ?, last_check_exit_code = ?, last_check_output = ?, updated_at = ? WHERE id = ?',
        )
        .run(round, passed ? 'passed' : round === maxRounds ? 'failed' : 'running', check.exitCode, condensed, new Date().toISOString(), id);

      if (passed) break;
      lastFailure = `Exit ${check.exitCode}:\n${condensed}`;
    }

    return this.getGoal(id)!;
  }

  getGoal(id: string): GoalRecord | undefined {
    const r = this.#db.prepare('SELECT * FROM core_goals WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id),
      ...(r.project_id ? { projectId: String(r.project_id) } : {}),
      conversationId: String(r.conversation_id),
      objective: String(r.objective),
      doneWhenCommand: String(r.done_when_command),
      maxRounds: Number(r.max_rounds),
      roundsCompleted: Number(r.rounds_completed),
      status: String(r.status) as GoalRecord['status'],
      ...(r.last_check_exit_code !== null && r.last_check_exit_code !== undefined
        ? { lastCheckExitCode: Number(r.last_check_exit_code) }
        : {}),
      lastCheckOutput: String(r.last_check_output ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listGoals(limit = 30): GoalRecord[] {
    const rows = this.#db.prepare('SELECT id FROM core_goals ORDER BY updated_at DESC LIMIT ?').all(limit) as { id: string }[];
    return rows.map((r) => this.getGoal(String(r.id))!).filter(Boolean);
  }

  createLoop(input: { name: string; command: string; projectId?: string; intervalSec?: number; maxRuns?: number }): LoopRecord {
    const id = randomUUID();
    const now = new Date().toISOString();
    const intervalSec = Math.max(30, Math.min(86_400, input.intervalSec ?? 300));
    const maxRuns = Math.max(1, Math.min(1000, input.maxRuns ?? 24));
    this.#db
      .prepare(
        `INSERT INTO core_loops (id, project_id, name, command, interval_sec, max_runs, runs_completed, enabled, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?)`,
      )
      .run(id, input.projectId ?? null, input.name.trim(), input.command.trim(), intervalSec, maxRuns, now);
    return this.getLoop(id)!;
  }

  async runLoopOnce(id: string): Promise<LoopRecord> {
    const loop = this.getLoop(id);
    if (!loop) throw new Error(`Loop not found: ${id}`);
    const project = loop.projectId ? this.#store.getProject(loop.projectId) : undefined;
    const cwd = project?.path && existsSync(project.path) ? project.path : this.#defaultWorkspacesDir;
    const res = await runShellCommand(loop.command, cwd, 60_000);
    const nextRuns = loop.runsCompleted + 1;
    const enabled = nextRuns < loop.maxRuns ? 1 : 0;
    this.#db
      .prepare('UPDATE core_loops SET runs_completed = ?, enabled = ?, last_output = ?, last_exit_code = ?, updated_at = ? WHERE id = ?')
      .run(nextRuns, enabled, condenseOutput(res.output, 2000), res.exitCode, new Date().toISOString(), id);
    return this.getLoop(id)!;
  }

  getLoop(id: string): LoopRecord | undefined {
    const r = this.#db.prepare('SELECT * FROM core_loops WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id),
      ...(r.project_id ? { projectId: String(r.project_id) } : {}),
      name: String(r.name),
      command: String(r.command),
      intervalSec: Number(r.interval_sec),
      maxRuns: Number(r.max_runs),
      runsCompleted: Number(r.runs_completed),
      enabled: Number(r.enabled) === 1,
      lastOutput: String(r.last_output ?? ''),
      ...(r.last_exit_code !== null && r.last_exit_code !== undefined ? { lastExitCode: Number(r.last_exit_code) } : {}),
      updatedAt: String(r.updated_at),
    };
  }

  listLoops(): LoopRecord[] {
    const rows = this.#db.prepare('SELECT id FROM core_loops ORDER BY updated_at DESC').all() as { id: string }[];
    return rows.map((r) => this.getLoop(String(r.id))!).filter(Boolean);
  }

  deleteLoop(id: string): boolean {
    const r = this.#db.prepare('DELETE FROM core_loops WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }
}
