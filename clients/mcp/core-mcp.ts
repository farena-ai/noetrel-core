// Stdio MCP Bridge for Noetrel Core (connects Claude Code, Cursor, or Windsurf to Core /mcp).
import { createInterface } from 'node:readline';

const serverUrl = (process.env.NOETREL_CORE_URL ?? 'http://127.0.0.1:7880').replace(/\/+$/, '');
const token = process.env.NOETREL_CORE_TOKEN ?? '';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  void (async () => {
    try {
      const res = await fetch(`${serverUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: trimmed,
      });
      const text = await res.text();
      process.stdout.write(text.trim() + '\n');
    } catch (err) {
      let id: unknown = null;
      try {
        id = (JSON.parse(trimmed) as { id?: unknown }).id ?? null;
      } catch {
        /* ignore */
      }
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        }) + '\n',
      );
    }
  })();
});
