// Noetrel Core CLI (`noetrel-core` / `ncore`): interactive engineering REPL + one-shot commands.
import { createInterface } from 'node:readline';

const serverUrl = (process.env.NOETREL_CORE_URL ?? 'http://127.0.0.1:7880').replace(/\/+$/, '');
const token = process.env.NOETREL_CORE_TOKEN ?? '';

async function req(path: string, init?: RequestInit): Promise<unknown> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${serverUrl}${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `HTTP ${res.status}`);
  return data;
}

async function streamTurn(convId: string, prompt: string, rl?: ReturnType<typeof createInterface>): Promise<void> {
  const res = await fetch(`${serverUrl}/api/conversations/${convId}/turn`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ prompt }),
  });
  if (!res.ok || !res.body) throw new Error(`Turn failed: HTTP ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx = buf.indexOf('\n\n');
    while (idx !== -1) {
      const frame = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 2);
      if (frame.startsWith('data:')) {
        const ev = JSON.parse(frame.slice(5).trim()) as {
          type: string;
          delta?: string;
          message?: string;
          call?: { name: string };
          approval?: { id: string; toolName: string; summary: string };
        };
        if (ev.type === 'text' && ev.delta) process.stdout.write(ev.delta);
        if (ev.type === 'tool_start' && ev.call) process.stdout.write(`\n[tool] ${ev.call.name}...\n`);
        if (ev.type === 'approval_required' && ev.approval) {
          process.stdout.write(`\n[APPROVAL REQUIRED] ${ev.approval.toolName}: ${ev.approval.summary}\n`);
          if (rl) {
            const ans = await new Promise<string>((r) => rl.question('Approve? [y=allow / a=always / s=sandbox / n=deny]: ', r));
            const map: Record<string, string> = { y: 'allow', a: 'always', s: 'sandbox', n: 'deny' };
            const decision = map[ans.trim().toLowerCase()] ?? 'deny';
            await req(`/api/approvals/${ev.approval.id}/decide`, { method: 'POST', body: JSON.stringify({ decision }) });
          }
        }
        if (ev.type === 'error' && ev.message) process.stderr.write(`\nError: ${ev.message}\n`);
      }
      idx = buf.indexOf('\n\n');
    }
  }
  process.stdout.write('\n');
}

async function runRepl(): Promise<void> {
  const created = (await req('/api/conversations', {
    method: 'POST',
    body: JSON.stringify({ title: 'CLI Workbench Session', agentId: 'engineer' }),
  })) as { conversation: { id: string } };
  const convId = created.conversation.id;
  process.stdout.write(`Noetrel Core REPL connected to ${serverUrl} (thread ${convId.slice(0, 8)})\n`);
  process.stdout.write('Type a task, /help for slash commands, or /exit to quit.\n\n');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ask = () => {
    rl.question('core> ', (line) => {
      const text = line.trim();
      if (!text) return ask();
      if (text === '/exit' || text === '/quit') {
        rl.close();
        return;
      }
      void streamTurn(convId, text, rl)
        .catch((err) => process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`))
        .finally(() => ask());
    });
  };
  ask();
}

async function main(): Promise<void> {
  const [, , cmd = 'help', ...rest] = process.argv;

  if (cmd === 'repl' || cmd === 'chat') {
    await runRepl();
    return;
  }

  if (cmd === 'health') {
    const data = await req('/api/health');
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }

  if (cmd === 'projects') {
    const data = await req('/api/projects');
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }

  if (cmd === 'tools') {
    const data = await req('/api/tools');
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }

  if (cmd === 'ask' || cmd === 'run') {
    const prompt = rest.join(' ').trim();
    if (!prompt) throw new Error('Usage: noetrel-core run "<engineering task>"');
    const created = (await req('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: prompt.slice(0, 60), agentId: 'engineer' }),
    })) as { conversation: { id: string } };
    await streamTurn(created.conversation.id, prompt);
    return;
  }

  if (cmd === 'war-room') {
    const objective = rest.join(' ').trim();
    if (!objective) throw new Error('Usage: noetrel-core war-room "<objective>"');
    const data = await req('/api/war-room', { method: 'POST', body: JSON.stringify({ objective }) });
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    return;
  }

  process.stdout.write(
    [
      'Noetrel Core CLI (noetrel-core / ncore)',
      '',
      'Usage:',
      '  noetrel-core repl                 Start interactive terminal engineering session',
      '  noetrel-core health               Check Noetrel Core server health',
      '  noetrel-core projects             List attached workspaces',
      '  noetrel-core tools                List built-in & live MCP tools',
      '  noetrel-core run "<task>"         Run one-shot streaming coding/business task',
      '  noetrel-core war-room "<goal>"    Launch Architect -> Builder -> QA War Room',
      '',
      'Environment:',
      '  NOETREL_CORE_URL   Server URL (default http://127.0.0.1:7880)',
      '  NOETREL_CORE_TOKEN Operator or API Bearer token',
    ].join('\n') + '\n',
  );
}

void main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
