// Isolated Child-Process Plugin Host for Noetrel Core's 54 MIT Dev/Ops Plugins.
// Runs each enabled plugin in its own zero-secret Node child process over newline-delimited JSON
// and dynamically exposes its discovered tools inside ToolRegistry as `plugin_<id>_<tool>`.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ToolDefinition } from './providers/types.ts';
import type { RegisteredTool, ToolRegistry, ToolRunResult } from './tools/registry.ts';

interface PluginToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

interface RunningPlugin {
  readonly id: string;
  readonly proc: ChildProcessWithoutNullStreams;
  readonly registeredNames: string[];
  readonly call: (toolName: string, args: Record<string, unknown>) => Promise<ToolRunResult>;
  readonly close: () => void;
}

export class LivePluginHost {
  readonly #pluginsDir: string;
  readonly #tools: ToolRegistry;
  readonly #running = new Map<string, RunningPlugin>();

  constructor(repoRoot: string, tools: ToolRegistry) {
    this.#pluginsDir = join(repoRoot, 'plugins');
    this.#tools = tools;
  }

  async startPlugin(id: string): Promise<{ id: string; tools: string[] }> {
    this.stopPlugin(id);
    const dir = join(this.#pluginsDir, id);
    const manifestPath = join(dir, 'sara-plugin.json');
    const altManifest = join(dir, 'plugin.json');
    const mFile = existsSync(altManifest) ? altManifest : existsSync(manifestPath) ? manifestPath : undefined;
    let entryRel = 'main.mjs';
    if (mFile) {
      try {
        const m = JSON.parse(readFileSync(mFile, 'utf8')) as { main?: string };
        if (m.main) entryRel = String(m.main);
      } catch {
        /* default main.mjs */
      }
    }
    const entryPath = join(dir, entryRel);
    if (!existsSync(entryPath)) throw new Error(`Plugin entry not found: ${id}/${entryRel}`);

    // Minimal isolated environment — zero secrets or parent tokens passed to plugin child process
    const safeEnv: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'production',
      ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
    };

    const proc = spawn(process.execPath, [entryPath], {
      cwd: dir,
      env: safeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const pending = new Map<string, { resolve: (r: ToolRunResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
    let seq = 0;

    const readyPromise = new Promise<PluginToolSpec[]>((resolveReady, rejectReady) => {
      const readyTimer = setTimeout(() => {
        rejectReady(new Error(`Plugin "${id}" did not send ready within 8s.`));
      }, 8000);
      readyTimer.unref?.();

      const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (msg.type === 'ready') {
          clearTimeout(readyTimer);
          const rawTools = Array.isArray(msg.tools) ? msg.tools : [];
          const specs: PluginToolSpec[] = rawTools.map((t) => {
            const o = t as Record<string, unknown>;
            return {
              name: String(o.name ?? 'run'),
              description: String(o.description ?? `Plugin ${id} tool`),
              parameters: (o.parameters && typeof o.parameters === 'object' ? o.parameters : { type: 'object', properties: {} }) as Record<string, unknown>,
            };
          });
          resolveReady(specs);
          return;
        }
        if ((msg.type === 'result' || msg.type === 'error') && typeof msg.id === 'string') {
          const w = pending.get(msg.id);
          if (!w) return;
          pending.delete(msg.id);
          clearTimeout(w.timer);
          if (msg.type === 'error') {
            w.resolve({ ok: false, output: String(msg.error ?? 'Plugin tool error') });
          } else {
            const content =
              typeof msg.content === 'string'
                ? msg.content
                : JSON.stringify(msg.result ?? msg, null, 2);
            w.resolve({ ok: true, output: content });
          }
          return;
        }
        // Refuse privileged host callbacks (network/model/memory) for zero-network isolation
        if (msg.type === 'call' && typeof msg.id === 'string') {
          proc.stdin.write(`${JSON.stringify({ v: 1, id: msg.id, type: 'error', error: 'Isolated plugin has no host network/model access.' })}\n`);
        }
      });

      proc.on('exit', (code) => {
        clearTimeout(readyTimer);
        rejectReady(new Error(`Plugin "${id}" exited before ready (code ${code ?? 'unknown'})`));
        for (const [, w] of pending) {
          clearTimeout(w.timer);
          w.reject(new Error(`Plugin "${id}" exited unexpectedly.`));
        }
        pending.clear();
      });
    });

    proc.stdin.write(`${JSON.stringify({ v: 1, type: 'init', plugin: id, lang: 'en', settings: {}, secrets: {} })}\n`);

    let specs: PluginToolSpec[];
    try {
      specs = await readyPromise;
    } catch (err) {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
      throw err;
    }

    const callTool = (toolName: string, args: Record<string, unknown>): Promise<ToolRunResult> => {
      const reqId = `t${++seq}`;
      return new Promise<ToolRunResult>((resolveCall, rejectCall) => {
        const timer = setTimeout(() => {
          pending.delete(reqId);
          resolveCall({ ok: false, output: `Plugin "${id}" tool "${toolName}" timed out after 20s.` });
        }, 20_000);
        timer.unref?.();
        pending.set(reqId, { resolve: resolveCall, reject: rejectCall, timer });
        proc.stdin.write(`${JSON.stringify({ v: 1, id: reqId, type: 'tool', name: toolName, args })}\n`);
      });
    };

    const registeredNames: string[] = [];
    const safeId = id.replace(/[^a-z0-9_]/gi, '_');
    for (const spec of specs) {
      const safeTool = spec.name.replace(/[^a-z0-9_]/gi, '_');
      const fullName = `plugin_${safeId}_${safeTool}`;
      const rawProps = (spec.parameters.properties as Record<string, { type?: string; description?: string }> | undefined) ?? {};
      const props: ToolDefinition['parameters']['properties'] = {};
      for (const [k, v] of Object.entries(rawProps)) {
        props[k] = { type: v.type ?? 'string', description: v.description ?? k };
      }
      const reg: RegisteredTool = {
        definition: {
          name: fullName,
          description: `[Plugin ${id}] ${spec.description}`,
          category: 'plugin',
          risk: 'exec',
          parameters: {
            type: 'object',
            properties: props,
            required: Array.isArray(spec.parameters.required) ? spec.parameters.required.map(String) : undefined,
          },
        },
        run: async (args) => {
          const r = await callTool(spec.name, args);
          return {
            ...r,
            receipt: { tool: fullName, summary: `Plugin ${id}.${spec.name} (${r.ok ? 'ok' : 'error'})` },
          };
        },
      };
      this.#tools.register(reg);
      registeredNames.push(fullName);
    }

    this.#running.set(id, {
      id,
      proc,
      registeredNames,
      call: callTool,
      close: () => {
        for (const n of registeredNames) this.#tools.unregister(n);
        try {
          proc.stdin.end();
          proc.kill();
        } catch {
          /* ignore */
        }
      },
    });
    return { id, tools: registeredNames };
  }

  stopPlugin(id: string): void {
    const existing = this.#running.get(id);
    if (!existing) return;
    existing.close();
    this.#running.delete(id);
  }

  stopAll(): void {
    for (const id of [...this.#running.keys()]) this.stopPlugin(id);
  }

  status(): { id: string; tools: string[] }[] {
    return [...this.#running.values()].map((p) => ({ id: p.id, tools: p.registeredNames }));
  }
}
