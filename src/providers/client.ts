// Unified multi-provider streaming client: Ollama, OpenAI-compatible (OpenAI, LM Studio, vLLM,
// xAI, Gemini OpenAI-compat, OpenRouter), Anthropic Messages API, and CLI subscription runners.
import { spawn } from 'node:child_process';
import { netFetch } from '../net-guard.ts';
import type { ProviderConfig } from '../store.ts';
import type { ChatTurnMessage, ProviderStreamRequest, StreamChunk, ToolCallRequest, ToolDefinition } from './types.ts';

function toOpenAiTools(tools?: ToolDefinition[]): unknown[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

function toOpenAiMessages(req: ProviderStreamRequest): unknown[] {
  const sys = req.systemDynamic ? `${req.systemStatic}\n\n${req.systemDynamic}` : req.systemStatic;
  const out: unknown[] = [{ role: 'system', content: sys }];
  for (const m of req.messages) {
    if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId ?? 'call_0', content: m.content });
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      out.push({
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      });
    } else {
      out.push({ role: m.role, content: m.content });
    }
  }
  return out;
}

function safeParseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { raw };
  } catch {
    return { raw };
  }
}

async function* parseSseLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        yield line;
        nl = buf.indexOf('\n');
      }
    }
    if (buf.trim()) yield buf.trim();
  } finally {
    reader.releaseLock();
  }
}

async function* streamOpenAiCompatible(
  provider: ProviderConfig,
  apiKey: string | undefined,
  req: ProviderStreamRequest,
): AsyncGenerator<StreamChunk> {
  const base = provider.baseUrl.replace(/\/+$/, '');
  const endpoint = provider.kind === 'ollama' && !base.endsWith('/v1') ? `${base}/v1/chat/completions` : `${base}/chat/completions`;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  const payload: Record<string, unknown> = {
    model: req.model,
    messages: toOpenAiMessages(req),
    stream: true,
    ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.tools?.length ? { tools: toOpenAiTools(req.tools) } : {}),
  };

  const res = await netFetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: req.signal,
    label: `provider:${provider.id}`,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`${provider.label} HTTP ${res.status}: ${text.slice(0, 300)}`);
  }

  const partialCalls = new Map<number, { id: string; name: string; args: string }>();
  let stopReason = 'stop';

  for await (const line of parseSseLines(res.body)) {
    if (!line.startsWith('data:')) continue;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]') continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const usage = parsed.usage as { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined;
    if (usage) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: Number(usage.prompt_tokens ?? 0),
          outputTokens: Number(usage.completion_tokens ?? 0),
          cachedTokens: Number(usage.prompt_tokens_details?.cached_tokens ?? 0),
        },
      };
    }
    const choices = parsed.choices as { delta?: Record<string, unknown>; finish_reason?: string }[] | undefined;
    const choice = choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) stopReason = choice.finish_reason;
    const delta = choice.delta;
    if (!delta) continue;
    if (typeof delta.content === 'string' && delta.content.length) {
      yield { type: 'text', delta: delta.content };
    }
    const tcs = delta.tool_calls as { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] | undefined;
    if (tcs) {
      for (const tc of tcs) {
        const idx = tc.index ?? 0;
        const cur = partialCalls.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        partialCalls.set(idx, cur);
      }
    }
  }

  for (const tc of partialCalls.values()) {
    if (!tc.name) continue;
    const call: ToolCallRequest = { id: tc.id, name: tc.name, arguments: safeParseArgs(tc.args) };
    yield { type: 'tool_call', call };
  }
  yield { type: 'done', stopReason };
}

async function* streamAnthropic(
  provider: ProviderConfig,
  apiKey: string | undefined,
  req: ProviderStreamRequest,
): AsyncGenerator<StreamChunk> {
  const base = provider.baseUrl.replace(/\/+$/, '');
  const endpoint = `${base}/v1/messages`;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
  };
  if (apiKey) headers['x-api-key'] = apiKey;

  const systemBlocks: unknown[] = [{ type: 'text', text: req.systemStatic, cache_control: { type: 'ephemeral' } }];
  if (req.systemDynamic) systemBlocks.push({ type: 'text', text: req.systemDynamic });

  const messages: unknown[] = [];
  for (const m of req.messages) {
    if (m.role === 'tool') {
      messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId ?? 'call_0', content: m.content }],
      });
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks: unknown[] = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.toolCalls) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments });
      }
      messages.push({ role: 'assistant', content: blocks });
    } else if (m.role === 'user' || m.role === 'assistant') {
      messages.push({ role: m.role, content: m.content });
    }
  }

  const tools = req.tools?.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));

  const res = await netFetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: req.model,
      max_tokens: req.maxTokens ?? 4096,
      system: systemBlocks,
      messages,
      ...(tools?.length ? { tools } : {}),
      stream: true,
    }),
    signal: req.signal,
    label: `provider:${provider.id}`,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`${provider.label} HTTP ${res.status}: ${text.slice(0, 300)}`);
  }

  const blocks = new Map<number, { type: string; id: string; name: string; json: string }>();
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let stopReason = 'end_turn';

  for await (const line of parseSseLines(res.body)) {
    if (!line.startsWith('data:')) continue;
    const raw = line.slice(5).trim();
    if (!raw) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    const kind = String(ev.type ?? '');
    if (kind === 'message_start') {
      const u = (ev.message as { usage?: { input_tokens?: number; cache_read_input_tokens?: number } } | undefined)?.usage;
      if (u) {
        inputTokens = Number(u.input_tokens ?? 0);
        cachedTokens = Number(u.cache_read_input_tokens ?? 0);
      }
    } else if (kind === 'content_block_start') {
      const idx = Number(ev.index ?? 0);
      const cb = ev.content_block as { type?: string; id?: string; name?: string } | undefined;
      if (cb?.type === 'tool_use') {
        blocks.set(idx, { type: 'tool_use', id: cb.id ?? `call_${idx}`, name: cb.name ?? '', json: '' });
      }
    } else if (kind === 'content_block_delta') {
      const idx = Number(ev.index ?? 0);
      const d = ev.delta as { type?: string; text?: string; partial_json?: string } | undefined;
      if (d?.type === 'text_delta' && d.text) yield { type: 'text', delta: d.text };
      if (d?.type === 'input_json_delta' && d.partial_json) {
        const b = blocks.get(idx);
        if (b) b.json += d.partial_json;
      }
    } else if (kind === 'content_block_stop') {
      const idx = Number(ev.index ?? 0);
      const b = blocks.get(idx);
      if (b?.type === 'tool_use' && b.name) {
        yield { type: 'tool_call', call: { id: b.id, name: b.name, arguments: safeParseArgs(b.json) } };
      }
    } else if (kind === 'message_delta') {
      const d = ev.delta as { stop_reason?: string } | undefined;
      if (d?.stop_reason) stopReason = d.stop_reason;
      const u = ev.usage as { output_tokens?: number } | undefined;
      if (u?.output_tokens) outputTokens = Number(u.output_tokens);
    }
  }
  yield { type: 'usage', usage: { inputTokens, outputTokens, cachedTokens } };
  yield { type: 'done', stopReason };
}

async function* streamCliAgent(provider: ProviderConfig, req: ProviderStreamRequest): AsyncGenerator<StreamChunk> {
  const cmd = provider.cliCommand?.trim();
  if (!cmd) throw new Error(`CLI provider ${provider.id} has no cliCommand configured.`);
  const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
  const prompt = `${req.systemStatic}\n\n${req.systemDynamic ?? ''}\n\nTask:\n${lastUser}`.trim();
  const child = spawn(cmd, ['-p', prompt], { stdio: ['ignore', 'pipe', 'pipe'] });
  let errText = '';
  child.stderr.on('data', (d: Buffer) => {
    errText += d.toString('utf8');
  });
  for await (const chunk of child.stdout) {
    yield { type: 'text', delta: Buffer.from(chunk as Buffer).toString('utf8') };
  }
  const code = await new Promise<number>((resolveCode) => child.on('close', (c) => resolveCode(c ?? 1)));
  if (code !== 0) throw new Error(`${provider.label} exited with code ${code}: ${errText.slice(0, 300)}`);
  yield { type: 'done', stopReason: 'stop' };
}

export async function* streamModel(
  provider: ProviderConfig,
  apiKey: string | undefined,
  req: ProviderStreamRequest,
): AsyncGenerator<StreamChunk> {
  if (provider.kind === 'anthropic') {
    yield* streamAnthropic(provider, apiKey, req);
    return;
  }
  if (provider.kind === 'cli-agent') {
    yield* streamCliAgent(provider, req);
    return;
  }
  yield* streamOpenAiCompatible(provider, apiKey, req);
}

/**
 * Discovers installed models on a local or remote provider (Ollama /api/tags or OpenAI /v1/models).
 */
export async function probeProviderModels(
  provider: ProviderConfig,
  apiKey?: string,
): Promise<{ ok: boolean; models: string[]; warmModels: string[]; error?: string }> {
  const base = provider.baseUrl.replace(/\/+$/, '');
  try {
    if (provider.kind === 'ollama') {
      const tagsRes = await netFetch(`${base}/api/tags`, { label: `probe:${provider.id}`, signal: AbortSignal.timeout(5000) });
      if (!tagsRes.ok) return { ok: false, models: [], warmModels: [], error: `HTTP ${tagsRes.status}` };
      const tagsData = (await tagsRes.json()) as { models?: { name?: string }[] };
      const models = (tagsData.models ?? []).map((m) => String(m.name ?? '')).filter(Boolean);
      let warmModels: string[] = [];
      try {
        const psRes = await netFetch(`${base}/api/ps`, { label: `ps:${provider.id}`, signal: AbortSignal.timeout(3000) });
        if (psRes.ok) {
          const psData = (await psRes.json()) as { models?: { name?: string }[] };
          warmModels = (psData.models ?? []).map((m) => String(m.name ?? '')).filter(Boolean);
        }
      } catch {
        /* /api/ps optional */
      }
      return { ok: true, models, warmModels };
    }
    const headers: Record<string, string> = {};
    if (apiKey) {
      if (provider.kind === 'anthropic') {
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers.authorization = `Bearer ${apiKey}`;
      }
    }
    const url = provider.kind === 'anthropic' ? `${base}/v1/models` : `${base}/models`;
    const res = await netFetch(url, { headers, label: `probe:${provider.id}`, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return { ok: false, models: [], warmModels: [], error: `HTTP ${res.status}` };
    const data = (await res.json()) as { data?: { id?: string }[] };
    const models = (data.data ?? []).map((m) => String(m.id ?? '')).filter(Boolean).slice(0, 60);
    return { ok: true, models, warmModels: [] };
  } catch (err) {
    return { ok: false, models: [], warmModels: [], error: err instanceof Error ? err.message : String(err) };
  }
}

export type { ChatTurnMessage };
