// Multi-Agent Swarm Worker Orchestrator for Noetrel Core.
// Runs parallel engineering/business Role Agents across subtasks and aggregates verified outputs.
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import type { CoreStore } from './store.ts';
import type { RegisteredTool } from './tools/registry.ts';
import type { CoreTurnEngine } from './turn-engine.ts';

export interface SwarmTaskInput {
  readonly label: string;
  readonly agentId?: string;
  readonly prompt: string;
}

export interface SwarmWorkerRecord {
  readonly id: string;
  readonly runId: string;
  readonly label: string;
  readonly agentId: string;
  readonly status: 'queued' | 'running' | 'done' | 'failed';
  readonly output: string;
  readonly receiptsCount: number;
}

export interface SwarmRunRecord {
  readonly id: string;
  readonly projectId?: string;
  readonly title: string;
  readonly status: 'running' | 'done' | 'failed';
  readonly createdAt: string;
  readonly completedAt?: string;
  readonly workers: SwarmWorkerRecord[];
}

const SWARM_SCHEMA = defineSchema('core.swarm', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS swarm_runs (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS swarm_workers (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      label TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      status TEXT NOT NULL,
      output TEXT NOT NULL DEFAULT '',
      receipts_count INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (run_id) REFERENCES swarm_runs(id) ON DELETE CASCADE
    );
  `);
});

export class SwarmOrchestrator {
  readonly #db: DatabaseSync;
  readonly #store: CoreStore;
  readonly #engine: CoreTurnEngine;

  constructor(db: DatabaseSync, store: CoreStore, engine: CoreTurnEngine) {
    this.#db = db;
    this.#store = store;
    this.#engine = engine;
    ensureSchema(db, SWARM_SCHEMA);
  }

  async launch(input: { title: string; projectId?: string; tasks: SwarmTaskInput[] }): Promise<SwarmRunRecord> {
    if (!input.tasks.length) throw new Error('Swarm run requires at least one task.');
    const runId = randomUUID();
    const createdAt = new Date().toISOString();
    this.#db
      .prepare('INSERT INTO swarm_runs (id, project_id, title, status, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(runId, input.projectId ?? null, input.title.trim() || 'Swarm Run', 'running', createdAt);

    const workerMeta = input.tasks.map((task) => {
      const wid = randomUUID();
      const agentId = task.agentId?.trim() || 'engineer';
      this.#db
        .prepare('INSERT INTO swarm_workers (id, run_id, label, agent_id, status) VALUES (?, ?, ?, ?, ?)')
        .run(wid, runId, task.label.trim() || 'worker', agentId, 'running');
      return { wid, task, agentId };
    });

    await Promise.all(
      workerMeta.map(async ({ wid, task, agentId }) => {
        const conv = this.#store.createConversation({
          title: `[Swarm] ${task.label}`,
          projectId: input.projectId,
          agentId,
        });
        try {
          const res = await this.#engine.runTurn(conv.id, task.prompt, () => {}, { maxSteps: 12 });
          this.#db
            .prepare('UPDATE swarm_workers SET status = ?, output = ?, receipts_count = ? WHERE id = ?')
            .run('done', res.text.slice(0, 8000), res.receipts.length, wid);
        } catch (err) {
          this.#db
            .prepare('UPDATE swarm_workers SET status = ?, output = ? WHERE id = ?')
            .run('failed', err instanceof Error ? err.message : String(err), wid);
        }
      }),
    );

    const workers = this.#loadWorkers(runId);
    const anyFailed = workers.some((w) => w.status === 'failed');
    const completedAt = new Date().toISOString();
    this.#db
      .prepare('UPDATE swarm_runs SET status = ?, completed_at = ? WHERE id = ?')
      .run(anyFailed ? 'failed' : 'done', completedAt, runId);
    return this.get(runId)!;
  }

  #loadWorkers(runId: string): SwarmWorkerRecord[] {
    const rows = this.#db.prepare('SELECT * FROM swarm_workers WHERE run_id = ?').all(runId) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      runId: String(r.run_id),
      label: String(r.label),
      agentId: String(r.agent_id),
      status: String(r.status) as SwarmWorkerRecord['status'],
      output: String(r.output ?? ''),
      receiptsCount: Number(r.receipts_count ?? 0),
    }));
  }

  get(runId: string): SwarmRunRecord | undefined {
    const r = this.#db.prepare('SELECT * FROM swarm_runs WHERE id = ?').get(runId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      id: String(r.id),
      ...(r.project_id ? { projectId: String(r.project_id) } : {}),
      title: String(r.title),
      status: String(r.status) as SwarmRunRecord['status'],
      createdAt: String(r.created_at),
      ...(r.completed_at ? { completedAt: String(r.completed_at) } : {}),
      workers: this.#loadWorkers(String(r.id)),
    };
  }

  list(limit = 30): SwarmRunRecord[] {
    const rows = this.#db.prepare('SELECT id FROM swarm_runs ORDER BY created_at DESC LIMIT ?').all(limit) as { id: string }[];
    return rows.map((r) => this.get(String(r.id))!).filter(Boolean);
  }

  createTool(): RegisteredTool {
    return {
      definition: {
        name: 'swarm_dispatch',
        description: 'Fan out independent engineering or analysis subtasks across parallel Role Agents and collect results.',
        category: 'multi-agent',
        risk: 'exec',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Short run title' },
            tasksJson: { type: 'string', description: 'JSON array of { label, agentId?, prompt } objects' },
          },
          required: ['title', 'tasksJson'],
        },
      },
      run: async (args, ctx) => {
        const tasks = JSON.parse(String(args.tasksJson ?? '[]')) as SwarmTaskInput[];
        const run = await this.launch({
          title: String(args.title ?? 'Swarm Dispatch'),
          projectId: ctx.project?.id,
          tasks,
        });
        const summary = run.workers.map((w) => `### ${w.label} (${w.agentId}: ${w.status})\n${w.output.slice(0, 1200)}`).join('\n\n');
        return {
          ok: run.status === 'done',
          output: summary,
          receipt: { tool: 'swarm_dispatch', summary: `Swarm "${run.title}": ${run.workers.length} workers (${run.status})` },
        };
      },
    };
  }
}
