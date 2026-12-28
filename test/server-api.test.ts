// Phase 5 Integration Tests: HTTP Server, Auth Cookie & Bearer Token, SSE Turn Streaming,
// OpenAI-Compatible API (/v1/*), MCP JSON-RPC (/mcp), Static Workbench UI, and Zero Companion Copy.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCoreDataRoot, loadCoreConfig } from '../src/config.ts';
import type { StreamChunk } from '../src/providers/types.ts';
import { createCoreRuntime } from '../src/server.ts';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

describe('Noetrel Core Phase 5: HTTP Server, Workbench UI, OpenAI API & MCP Endpoint', () => {
  it('contains zero companion/persona strings in web/ Workbench UI', () => {
    for (const file of ['index.html', 'core.css', 'core.js']) {
      const content = readFileSync(join(ROOT, 'web', file), 'utf8');
      assert.equal(/\b(Sara|Living Community|Glass House|Intimacy|Adult mode|Companion Mode)\b/i.test(content), false, `Companion UI copy leaked into web/${file}`);
    }
  });

  it('serves health, authenticates operator, streams SSE coding turns, OpenAI /v1, and MCP /mcp', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'ncore-srv-'));
    try {
      assertCoreDataRoot(tmp);
      const cfg = loadCoreConfig({
        NOETREL_CORE_PORT: '0',
        NOETREL_CORE_DATA: tmp,
      });

      const fakeStream = async function* (): AsyncGenerator<StreamChunk> {
        yield { type: 'text', delta: 'Verified build OK.' };
        yield { type: 'done', stopReason: 'stop' };
      };

      const runtime = createCoreRuntime(cfg, { streamFn: fakeStream });
      const token = runtime.auth.consumeBootstrapToken()!;
      await new Promise<void>((res) => runtime.server.listen(0, '127.0.0.1', () => res()));
      const addr = runtime.server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      try {
        // 1. Public health
        const h = await (await fetch(`${base}/api/health`)).json() as { ok: boolean; product: string };
        assert.equal(h.ok, true);
        assert.equal(h.product, 'noetrel-core');

        // 2. Unauthenticated API rejected
        const unauth = await fetch(`${base}/api/projects`);
        assert.equal(unauth.status, 401);

        // 3. Static Workbench HTML served cleanly
        const html = await (await fetch(`${base}/`)).text();
        assert.ok(html.includes('Noetrel Core'));

        // 4. Authenticated SSE coding turn
        const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
        const convRes = await (await fetch(`${base}/api/conversations`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ title: 'Smoke Test', agentId: 'engineer' }),
        })).json() as { conversation: { id: string } };
        const turnRes = await fetch(`${base}/api/conversations/${convRes.conversation.id}/turn`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ prompt: 'Verify server' }),
        });
        const sseText = await turnRes.text();
        assert.ok(sseText.includes('Verified build OK.'));

        // 5. OpenAI-compatible API
        const oai = await (await fetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: 'default', messages: [{ role: 'user', content: 'Hello Core' }] }),
        })).json() as { choices: { message: { content: string } }[] };
        assert.equal(oai.choices[0].message.content, 'Verified build OK.');

        // 6. MCP JSON-RPC initialize & tools/list
        const mcpInit = await (await fetch(`${base}/mcp`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
        })).json() as { result: { serverInfo: { name: string } } };
        assert.equal(mcpInit.result.serverInfo.name, 'noetrel-core');

        const mcpTools = await (await fetch(`${base}/mcp`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        })).json() as { result: { tools: { name: string }[] } };
        assert.ok(mcpTools.result.tools.some((t) => t.name === 'read_file'));
        assert.ok(mcpTools.result.tools.some((t) => t.name === 'swarm_dispatch'));
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
