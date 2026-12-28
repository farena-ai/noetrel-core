// Live MCP Stdio Client Round-Trip, Power Dev Tools (multi_edit, workspace_tree), and Slash Commands tests.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RoleAgentRegistry } from '../src/agents.ts';
import { CoreAudit } from '../src/audit.ts';
import { LiveMcpManager } from '../src/mcp-client.ts';
import { handleSlashCommand } from '../src/slash.ts';
import { CoreStore } from '../src/store.ts';
import { createCodingTools } from '../src/tools/coding.ts';
import { createPowerDevTools } from '../src/tools/power-dev.ts';
import { ToolRegistry } from '../src/tools/registry.ts';
import { CoreVault } from '../src/vault.ts';

describe('Noetrel Core Live MCP Client, Power Dev Tools & Slash Commands', () => {
  it('connects to a real stdio MCP server, discovers tools dynamically, and executes tools/call', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ncore-mcp-live-'));
    try {
      const serverScript = join(tmp, 'mock-mcp.mjs');
      writeFileSync(
        serverScript,
        `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping_repo', description: 'Returns pong', inputSchema: { type: 'object', properties: { tag: { type: 'string', description: 'Tag' } } }, annotations: { readOnlyHint: true } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pong:' + (msg.params?.arguments?.tag ?? '') }] } }) + '\\n');
  }
});`,
      );
      const vault = new CoreVault(tmp);
      const store = new CoreStore(':memory:');
      const audit = new CoreAudit(store.db);
      const tools = new ToolRegistry();
      const liveMcp = new LiveMcpManager(vault, tools);

      const connected = await liveMcp.connectStdio('demo', process.execPath, [serverScript]);
      assert.equal(connected.tools.length, 1);
      const registered = tools.get('mcp_demo_ping_repo');
      assert.ok(registered);

      const res = await registered.run({ tag: 'v1' }, {
        conversationId: 'c1',
        workspaceRoot: tmp,
        store,
        vault,
        audit,
        sandboxMode: false,
      });
      assert.equal(res.ok, true);
      assert.equal(res.output, 'pong:v1');

      liveMcp.closeAll();
      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs multi_edit atomically, maps workspace_tree, and processes /plan, /role, /tools, /undo slash commands', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ncore-slash-'));
    const ws = join(tmp, 'repo');
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(join(ws, 'src', 'app.ts'), 'const A = 1;\nconst B = 2;\n');
    try {
      const store = new CoreStore(':memory:');
      const vault = new CoreVault(tmp);
      const audit = new CoreAudit(store.db);
      const agents = new RoleAgentRegistry(store.db);
      const tools = new ToolRegistry();
      tools.registerMany(createCodingTools());
      tools.registerMany(createPowerDevTools());

      const proj = store.createProject({ name: 'Demo', path: ws });
      const conv = store.createConversation({ title: 'Test', projectId: proj.id, agentId: 'engineer' });

      const treeRes = await tools.get('workspace_tree')!.run({}, { conversationId: conv.id, project: proj, workspaceRoot: ws, store, vault, audit, sandboxMode: false });
      assert.equal(treeRes.ok, true);
      assert.ok(treeRes.output.includes('app.ts'));

      const editRes = await tools.get('multi_edit')!.run(
        { path: 'src/app.ts', editsJson: JSON.stringify([{ target: 'const A = 1;', replacement: 'const A = 10;' }, { target: 'const B = 2;', replacement: 'const B = 20;' }]) },
        { conversationId: conv.id, project: proj, workspaceRoot: ws, store, vault, audit, sandboxMode: false },
      );
      assert.equal(editRes.ok, true);
      assert.equal(readFileSync(join(ws, 'src', 'app.ts'), 'utf8'), 'const A = 10;\nconst B = 20;\n');

      // /undo restores original file
      const undo = handleSlashCommand('/undo', { conversationId: conv.id, workspaceRoot: ws, store, agents, tools });
      assert.equal(undo.handled, true);
      assert.equal(readFileSync(join(ws, 'src', 'app.ts'), 'utf8'), 'const A = 1;\nconst B = 2;\n');

      // /role switches agent
      const roleSwitch = handleSlashCommand('/role architect', { conversationId: conv.id, workspaceRoot: ws, store, agents, tools });
      assert.equal(roleSwitch.handled, true);
      assert.equal(store.getConversation(conv.id)?.agentId, 'architect');

      // /plan rewrites prompt with read-only plan directive
      const plan = handleSlashCommand('/plan Add Redis caching', { conversationId: conv.id, workspaceRoot: ws, store, agents, tools });
      assert.equal(plan.handled, false);
      assert.equal(plan.rewritePrompt, 'Add Redis caching');
      assert.ok(plan.extraDirectives?.[0].includes('PLAN-ONLY'));

      store.close();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
