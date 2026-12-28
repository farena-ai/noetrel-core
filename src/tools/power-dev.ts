// Additional Hermes/OpenClaw-class Developer, Web Search, Browser Inspection,
// Multi-Edit, Git Commit/Branch, and Workspace Tree tools for Noetrel Core.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveInside, writeFileAtomic } from '../fs-util.ts';
import { netFetch } from '../net-guard.ts';
import { redactSecrets } from '../vault.ts';
import { condenseOutput } from './coding.ts';
import type { RegisteredTool, ToolRunResult } from './registry.ts';

const execFileAsync = promisify(execFile);
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'target', '__pycache__']);

async function gitRun(args: string[], cwd: string): Promise<{ ok: boolean; output: string }> {
  try {
    const r = await execFileAsync('git', args, { cwd, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
    return { ok: true, output: `${r.stdout}${r.stderr}`.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, output: `${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`.trim() };
  }
}

function buildTree(dir: string, depth: number, prefix = '', maxLines = 180, lines: string[] = []): string[] {
  if (depth < 0 || lines.length >= maxLines) return lines;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => !SKIP.has(e.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  } catch {
    return lines;
  }
  entries.forEach((e, i) => {
    if (lines.length >= maxLines) return;
    const last = i === entries.length - 1;
    lines.push(`${prefix}${last ? '└── ' : '├── '}${e.name}${e.isDirectory() ? '/' : ''}`);
    if (e.isDirectory() && depth > 0) {
      buildTree(join(dir, e.name), depth - 1, prefix + (last ? '    ' : '│   '), maxLines, lines);
    }
  });
  return lines;
}

export function createPowerDevTools(): RegisteredTool[] {
  return [
    {
      definition: {
        name: 'workspace_tree',
        description: 'Render a concise directory tree of the active workspace up to depth 3.',
        category: 'coding',
        risk: 'read',
        parameters: {
          type: 'object',
          properties: {
            subdir: { type: 'string', description: 'Optional relative subdirectory' },
            depth: { type: 'number', description: 'Max recursion depth (1-4, default 3)' },
          },
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const sub = String(args.subdir ?? '').trim();
        const target = sub ? resolveInside(ctx.workspaceRoot, sub) : ctx.workspaceRoot;
        const depth = Math.max(1, Math.min(4, Number(args.depth ?? 3)));
        const lines = buildTree(target, depth);
        return {
          ok: true,
          output: lines.length ? lines.join('\n') : '(empty directory)',
          receipt: { tool: 'workspace_tree', summary: `Mapped ${lines.length} entries` },
        };
      },
    },

    {
      definition: {
        name: 'multi_edit',
        description: 'Apply multiple atomic target->replacement edits to one file in a single operation and record one Undo snapshot.',
        category: 'coding',
        risk: 'write',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Workspace-relative file path' },
            editsJson: { type: 'string', description: 'JSON array of { target, replacement } objects' },
          },
          required: ['path', 'editsJson'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const rel = String(args.path ?? '');
        const full = resolveInside(ctx.workspaceRoot, rel);
        if (!existsSync(full)) return { ok: false, output: `File not found: ${rel}` };
        const edits = JSON.parse(String(args.editsJson ?? '[]')) as { target: string; replacement: string }[];
        if (!Array.isArray(edits) || !edits.length) return { ok: false, output: 'editsJson must be a non-empty array.' };
        const before = readFileSync(full, 'utf8');
        let next = before;
        for (let i = 0; i < edits.length; i++) {
          const { target, replacement } = edits[i];
          if (!target || !next.includes(target)) {
            return { ok: false, output: `Edit #${i + 1} target not found in ${rel}. No edits applied.` };
          }
          next = next.replace(target, replacement);
        }
        writeFileAtomic(full, next);
        const snap = ctx.store.recordFileSnapshot({
          conversationId: ctx.conversationId,
          projectId: ctx.project?.id,
          filePath: rel,
          beforeContent: before,
          afterContent: next,
        });
        return {
          ok: true,
          output: `Applied ${edits.length} atomic edits to ${rel}. Snapshot ${snap.id} saved.`,
          receipt: { tool: 'multi_edit', summary: `Multi-edited ${rel} (${edits.length} hunks)`, filesChanged: [rel], snapshotId: snap.id },
        };
      },
    },

    {
      definition: {
        name: 'git_commit',
        description: 'Stage specified files (or all tracked changes) and create a clean git commit in the active workspace.',
        category: 'git',
        risk: 'exec',
        parameters: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Commit message' },
            files: { type: 'string', description: 'Optional comma-separated paths to stage (default: all modified)' },
          },
          required: ['message'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const msg = String(args.message ?? '').trim();
        if (!msg) return { ok: false, output: 'Commit message is required.' };
        const files = String(args.files ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const stage = await gitRun(files.length ? ['add', '--', ...files] : ['add', '-A'], ctx.workspaceRoot);
        if (!stage.ok) return { ok: false, output: stage.output };
        const commit = await gitRun(['commit', '-m', msg], ctx.workspaceRoot);
        return {
          ok: commit.ok,
          output: commit.output || '(committed)',
          receipt: { tool: 'git_commit', summary: `git commit: ${msg.slice(0, 60)}` },
        };
      },
    },

    {
      definition: {
        name: 'git_branch',
        description: 'List branches or switch/create a new git branch cleanly.',
        category: 'git',
        risk: 'exec',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', description: 'list | create | checkout', enum: ['list', 'create', 'checkout'] },
            name: { type: 'string', description: 'Branch name for create/checkout' },
          },
          required: ['action'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const action = String(args.action ?? 'list');
        if (action === 'list') return gitRun(['branch', '-vv'], ctx.workspaceRoot);
        const name = String(args.name ?? '').trim();
        if (!name) return { ok: false, output: 'Branch name is required.' };
        return gitRun(action === 'create' ? ['checkout', '-b', name] : ['checkout', name], ctx.workspaceRoot);
      },
    },

    {
      definition: {
        name: 'web_search',
        description: 'Search the live web for technical documentation, errors, or business data (respects Private Local mode).',
        category: 'ops',
        risk: 'network',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query string' },
            limit: { type: 'number', description: 'Max results (default 6)' },
          },
          required: ['query'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const query = String(args.query ?? '').trim();
        if (!query) return { ok: false, output: 'Search query required.' };
        const limit = Math.max(1, Math.min(10, Number(args.limit ?? 6)));
        const res = await netFetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
          headers: { 'user-agent': 'NoetrelCore/1.0' },
          label: 'tool:web_search',
          signal: AbortSignal.timeout(12_000),
        });
        if (!res.ok) return { ok: false, output: `Search HTTP ${res.status}` };
        const html = await res.text();
        const matches = [...html.matchAll(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].slice(0, limit);
        if (!matches.length) return { ok: true, output: '(no web search hits returned)' };
        const lines = matches.map((m, i) => {
          const title = m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
          const href = m[1];
          return `${i + 1}. ${title}\n   ${href}`;
        });
        return {
          ok: true,
          output: redactSecrets(lines.join('\n'), ctx.vault.secretValues()),
          receipt: { tool: 'web_search', summary: `Web search "${query.slice(0, 50)}" (${lines.length} results)` },
        };
      },
    },

    {
      definition: {
        name: 'browser_inspect',
        description: 'Inspect a local or public web URL: HTTP status, title, meta, headings, scripts, accessibility flags, and response timing.',
        category: 'pilot',
        risk: 'network',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Target URL (e.g. http://127.0.0.1:3000)' },
          },
          required: ['url'],
        },
      },
      async run(args): Promise<ToolRunResult> {
        const url = String(args.url ?? '').trim();
        const t0 = Date.now();
        const res = await netFetch(url, { label: 'tool:browser_inspect', signal: AbortSignal.timeout(12_000) });
        const ms = Date.now() - t0;
        const html = await res.text();
        const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? '(no title)';
        const h1s = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => m[1].replace(/<[^>]+>/g, '').trim()).slice(0, 5);
        const imgsNoAlt = [...html.matchAll(/<img\b(?![^>]*\balt=)[^>]*>/gi)].length;
        const links = [...html.matchAll(/<a\b[^>]*href=/gi)].length;
        const report = [
          `URL: ${url}`,
          `HTTP: ${res.status} (${ms}ms, ${html.length} bytes)`,
          `Title: ${title}`,
          `H1 Headings: ${h1s.length ? h1s.join(' | ') : '(none)'}`,
          `Links: ${links} | Images missing alt: ${imgsNoAlt}`,
          `CSP Header: ${res.headers.get('content-security-policy') ?? '(none)'}`,
          '',
          'Text excerpt:',
          condenseOutput(html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(), 1200),
        ].join('\n');
        return {
          ok: res.ok,
          output: report,
          receipt: { tool: 'browser_inspect', summary: `Inspected ${url} -> HTTP ${res.status} (${ms}ms)` },
        };
      },
    },
  ];
}
