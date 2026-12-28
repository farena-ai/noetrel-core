// Phase 2 Tests: Role Agents, Core Prompt, Coding Tools, Reverse-Diff Undo, Model Cascade,
// Approval Broker, and end-to-end CoreTurnEngine streaming + tool loop + LoopBreaker.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoleAgentRegistry } from '../src/agents.ts';
import { CoreAudit } from '../src/audit.ts';
import { buildCorePrompt } from '../src/core-prompt.ts';
import { ModelCascade } from '../src/providers/cascade.ts';
import type { StreamChunk } from '../src/providers/types.ts';
import { CoreStore } from '../src/store.ts';
import { createCodingTools, restoreFileSnapshot } from '../src/tools/coding.ts';
import { ApprovalBroker, ToolRegistry } from '../src/tools/registry.ts';
import { CoreTurnEngine, type TurnEvent } from '../src/turn-engine.ts';
import { CoreVault } from '../src/vault.ts';

describe('Noetrel Core Phase 2: Model Layer, Core Prompt & Coding Engine', () => {
  it('builds a zero-companion prompt with static/dynamic cache split', () => {
    const store = new CoreStore(':memory:');
    try {
      const agents = new RoleAgentRegistry(store.db);
      const engineer = agents.get('engineer');
      const prompt = buildCorePrompt({
        agent: engineer,
        outputFormat: 'concise',
        workingSet: ['src/auth.ts'],
      });
      assert.ok(prompt.systemStatic.includes('Software Engineer'));
      assert.ok(prompt.systemStatic.includes('No persona, companion role-play'));
      assert.equal(/\bSara\b/.test(prompt.systemStatic), false);
      assert.ok(prompt.systemDynamic.includes('src/auth.ts'));
    } finally {
      store.close();
    }
  });

  it('trips ModelCascade circuit breaker after 3 failures and routes Compute Mesh warm models', () => {
    const cascade = new ModelCascade();
    cascade.recordFailure('openai', 'gpt-4.1', 'timeout', 1000);
    cascade.recordFailure('openai', 'gpt-4.1', 'timeout', 2000);
    assert.equal(cascade.isAvailable('openai', 'gpt-4.1', 3000), true);
    cascade.recordFailure('openai', 'gpt-4.1', 'timeout', 3000);
    assert.equal(cascade.isAvailable('openai', 'gpt-4.1', 4000), false);
    assert.equal(cascade.isAvailable('openai', 'gpt-4.1', 70_000), true);

    cascade.upsertMeshNode({
      id: 'node-a',
      label: 'Cold GPU',
      baseUrl: 'http://127.0.0.1:11434',
      kind: 'ollama',
      local: true,
      models: ['qwen2.5-coder:32b'],
      warmModels: [],
      healthy: true,
    });
    cascade.upsertMeshNode({
      id: 'node-b',
      label: 'Warm GPU',
      baseUrl: 'http://127.0.0.1:11435',
      kind: 'ollama',
      local: true,
      models: ['qwen2.5-coder:32b'],
      warmModels: ['qwen2.5-coder:32b'],
      healthy: true,
    });
    assert.equal(cascade.pickBestMeshNode('qwen2.5-coder:32b')?.id, 'node-b');
  });

  it('runs coding tools, enforces approval gate, records snapshots, and restores reverse-diff undo', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ncore-p2-'));
    const ws = join(tmp, 'repo');
    const data = join(tmp, 'data');
    try {
      const store = new CoreStore(':memory:');
      const vault = new CoreVault(data);
      const audit = new CoreAudit(store.db);
      const agents = new RoleAgentRegistry(store.db);
      const tools = new ToolRegistry();
      tools.registerMany(createCodingTools());
      const approvals = new ApprovalBroker();
      const cascade = new ModelCascade();

      // Seed repo file
      const { mkdirSync } = await import('node:fs');
      mkdirSync(ws, { recursive: true });
      writeFileSync(join(ws, 'math.ts'), 'export function add(a: number, b: number) { return a - b; }\n');

      const proj = store.createProject({ name: 'MathLib', path: ws });
      const conv = store.createConversation({ title: 'Fix add()', projectId: proj.id, agentId: 'engineer' });

      // Auto-approve pending approval requests
      let approvalPrompted = false;
      approvals.onRequest((req) => {
        approvalPrompted = true;
        approvals.decide(req.id, 'allow');
      });

      let callCount = 0;
      const fakeStream = async function* (): AsyncGenerator<StreamChunk> {
        callCount++;
        if (callCount === 1) {
          yield {
            type: 'tool_call',
            call: {
              id: 'c1',
              name: 'edit_file',
              arguments: { path: 'math.ts', target: 'return a - b;', replacement: 'return a + b;' },
            },
          };
          yield { type: 'done', stopReason: 'tool_calls' };
        } else {
          yield { type: 'text', delta: 'Fixed subtraction bug in math.ts.' };
          yield { type: 'done', stopReason: 'stop' };
        }
      };

      const engine = new CoreTurnEngine({
        store,
        vault,
        audit,
        agents,
        tools,
        approvals,
        cascade,
        defaultWorkspacesDir: ws,
        streamFn: fakeStream,
      });

      const events: TurnEvent[] = [];
      const res = await engine.runTurn(conv.id, 'Fix the bug in math.ts', (e) => events.push(e));
      assert.equal(approvalPrompted, true);
      assert.ok(res.text.includes('Fixed subtraction bug'));
      assert.equal(readFileSync(join(ws, 'math.ts'), 'utf8').includes('return a + b;'), true);

      // Verify snapshot undo restores original file
      const snaps = store.listFileSnapshots(conv.id);
      assert.equal(snaps.length, 1);
      const restored = restoreFileSnapshot(store, snaps[0].id, ws);
      assert.equal(restored.ok, true);
      assert.equal(readFileSync(join(ws, 'math.ts'), 'utf8').includes('return a - b;'), true);

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
