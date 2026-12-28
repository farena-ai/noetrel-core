// Phase 3 Tests: Swarm Workers, Adversarial War Room, Two-Tier Factory, and Autonomous Goals.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoleAgentRegistry } from '../src/agents.ts';
import { CoreAudit } from '../src/audit.ts';
import { GoalRunner } from '../src/goals.ts';
import { ModelCascade } from '../src/providers/cascade.ts';
import type { ProviderStreamRequest, StreamChunk } from '../src/providers/types.ts';
import { CoreStore, type ProviderConfig } from '../src/store.ts';
import { SwarmOrchestrator } from '../src/swarm.ts';
import { createCodingTools } from '../src/tools/coding.ts';
import { ApprovalBroker, ToolRegistry } from '../src/tools/registry.ts';
import { CoreTurnEngine } from '../src/turn-engine.ts';
import { TwoTierFactory } from '../src/two-tier-factory.ts';
import { CoreVault } from '../src/vault.ts';
import { WarRoomOrchestrator } from '../src/war-room.ts';

describe('Noetrel Core Phase 3: Multi-Agent Engineering', () => {
  it('runs Swarm workers, War Room (FAIL -> Fix -> PASS), Two-Tier Factory, and host-verified Goals', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ncore-p3-'));
    const ws = join(tmp, 'ws');
    const data = join(tmp, 'data');
    mkdirSync(ws, { recursive: true });
    try {
      const store = new CoreStore(':memory:');
      store.updateSettings({ approvalPolicy: 'trusted' });
      const vault = new CoreVault(data);
      const audit = new CoreAudit(store.db);
      const agents = new RoleAgentRegistry(store.db);
      const tools = new ToolRegistry();
      tools.registerMany(createCodingTools());
      const approvals = new ApprovalBroker();
      const cascade = new ModelCascade();

      let qaAttempts = 0;
      const fakeStream = async function* (
        _p: ProviderConfig,
        _k: string | undefined,
        req: ProviderStreamRequest,
      ): AsyncGenerator<StreamChunk> {
        if (req.systemStatic.includes('QA Breaker')) {
          qaAttempts++;
          const verdict = qaAttempts === 1 ? 'Found missing null check.\nVERDICT: FAIL' : 'All checks verified.\nVERDICT: PASS';
          yield { type: 'text', delta: verdict };
        } else if (req.systemStatic.includes('Systems Architect')) {
          yield { type: 'text', delta: 'Plan: add input validation and unit test.' };
        } else {
          yield { type: 'text', delta: 'Implemented requested changes and checked output.' };
        }
        yield { type: 'done', stopReason: 'stop' };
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

      // 1. Swarm fan-out
      const swarm = new SwarmOrchestrator(store.db, store, engine);
      const run = await swarm.launch({
        title: 'Parallel Audit',
        tasks: [
          { label: 'Security Pass', agentId: 'security-auditor', prompt: 'Audit auth module.' },
          { label: 'Code Review', agentId: 'reviewer', prompt: 'Review diff.' },
        ],
      });
      assert.equal(run.status, 'done');
      assert.equal(run.workers.length, 2);

      // 2. Adversarial War Room (Round 1 FAIL -> Round 2 PASS)
      const warRoom = new WarRoomOrchestrator(store.db, store, engine);
      const wr = await warRoom.run({ objective: 'Harden JWT parser', maxRounds: 3 });
      assert.equal(wr.status, 'passed');
      assert.equal(wr.rounds, 2);

      // 3. Two-Tier Factory (local QA passes on next call)
      const factory = new TwoTierFactory(store.db, store, engine);
      const fr = await factory.run({ objective: 'Add CSV exporter' });
      assert.equal(fr.status, 'completed');
      assert.ok(fr.estimatedLocalSavingsTokens >= 500);

      // 4. Goal Runner with real host verification command
      const goals = new GoalRunner(store.db, store, engine, ws);
      const g = await goals.runGoal({
        objective: 'Verify node runtime version',
        doneWhenCommand: 'node -e "process.exit(0)"',
        maxRounds: 2,
      });
      assert.equal(g.status, 'passed');
      assert.equal(g.roundsCompleted, 1);
      assert.equal(g.lastCheckExitCode, 0);

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
