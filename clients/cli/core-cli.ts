// Noetrel Core CLI (`noetrel-core` / `ncore`): talk to a local or remote Noetrel Core server
// from any terminal (health, status, projects, chat, war-room, swarm).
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

async function main(): Promise<void> {
  const [, , cmd = 'help', ...rest] = process.argv;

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

  if (cmd === 'ask' || cmd === 'run') {
    const prompt = rest.join(' ').trim();
    if (!prompt) throw new Error('Usage: noetrel-core run "<engineering task>"');
    const created = (await req('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title: prompt.slice(0, 60), agentId: 'engineer' }),
    })) as { conversation: { id: string } };
    const res = await fetch(`${serverUrl}/api/conversations/${created.conversation.id}/turn`, {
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
          const ev = JSON.parse(frame.slice(5).trim()) as { type: string; delta?: string; message?: string };
          if (ev.type === 'text' && ev.delta) process.stdout.write(ev.delta);
          if (ev.type === 'error' && ev.message) process.stderr.write(`\nError: ${ev.message}\n`);
        }
        idx = buf.indexOf('\n\n');
      }
    }
    process.stdout.write('\n');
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
      '  noetrel-core health',
      '  noetrel-core projects',
      '  noetrel-core run "<task>"',
      '  noetrel-core war-room "<objective>"',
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
