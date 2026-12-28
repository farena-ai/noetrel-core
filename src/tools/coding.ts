// Core Coding, Git, Worktree, CodeMap, DevLoop, Checkpoint, Knowledge, and Guarded HTTP tools.
// Every file write records a reverse-diff FileSnapshot; shell output > 4,000 chars is condensed
// with secret redaction; risky commands can execute in an isolated throwaway sandbox copy.
import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { resolveInside, writeFileAtomic } from '../fs-util.ts';
import { netFetch } from '../net-guard.ts';
import type { CoreStore } from '../store.ts';
import { redactSecrets } from '../vault.ts';
import type { RegisteredTool, ToolRunContext, ToolRunResult } from './registry.ts';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_CHARS = 4000;
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'target', '__pycache__', '.venv']);

export function condenseOutput(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, Math.floor(maxChars * 0.45));
  const tail = text.slice(-Math.floor(maxChars * 0.45));
  const omitted = text.length - head.length - tail.length;
  return `${head}\n\n... [${omitted} characters condensed — rerun with targeted filter for full trace] ...\n\n${tail}`;
}

async function runExec(
  file: string,
  args: string[],
  cwd: string,
  timeoutMs = 60_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(file, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    return { exitCode: 0, stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? '') };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? e.message ?? ''),
    };
  }
}

export async function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs = 120_000,
): Promise<{ exitCode: number; output: string }> {
  const isWin = process.platform === 'win32';
  const shell = isWin ? 'powershell.exe' : 'bash';
  const shellArgs = isWin ? ['-NoProfile', '-NonInteractive', '-Command', command] : ['-lc', command];
  return new Promise((resolveRun) => {
    const child = spawn(shell, shellArgs, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const append = (buf: Buffer) => {
      if (out.length < 256_000) out += buf.toString('utf8');
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => {
      child.kill();
      out += '\n[Timed out]';
    }, timeoutMs);
    timer.unref?.();
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveRun({ exitCode: code ?? 1, output: out });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolveRun({ exitCode: 1, output: err.message });
    });
  });
}

function walkWorkspace(root: string, maxFiles = 300): string[] {
  const results: string[] = [];
  const visit = (dir: string) => {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (results.length >= maxFiles) break;
      if (IGNORE_DIRS.has(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.isFile()) results.push(relative(root, full).replace(/\\/g, '/'));
    }
  };
  visit(root);
  return results;
}

export async function getGitSummary(cwd: string): Promise<string> {
  if (!existsSync(join(cwd, '.git'))) return '';
  const status = await runExec('git', ['status', '--short', '--branch'], cwd, 5000);
  if (status.exitCode !== 0) return '';
  return status.stdout.trim().slice(0, 1200);
}

export function createCodingTools(): RegisteredTool[] {
  return [
    {
      definition: {
        name: 'read_file',
        description: 'Read a text file inside the active workspace, optionally bounded by startLine and endLine (1-indexed).',
        category: 'coding',
        risk: 'read',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Workspace-relative file path' },
            startLine: { type: 'number', description: 'Optional 1-indexed starting line' },
            endLine: { type: 'number', description: 'Optional 1-indexed ending line' },
          },
          required: ['path'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const rel = String(args.path ?? '');
        const full = resolveInside(ctx.workspaceRoot, rel);
        if (!existsSync(full)) return { ok: false, output: `File not found: ${rel}` };
        const raw = readFileSync(full, 'utf8');
        const lines = raw.split('\n');
        const start = Math.max(1, Number(args.startLine ?? 1));
        const end = Math.min(lines.length, Number(args.endLine ?? Math.min(lines.length, start + 299)));
        const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
        return {
          ok: true,
          output: redactSecrets(condenseOutput(slice, 16_000), ctx.vault.secretValues()),
          receipt: { tool: 'read_file', summary: `Read ${rel} (L${start}-L${end})` },
        };
      },
    },

    {
      definition: {
        name: 'write_file',
        description: 'Create or overwrite a file in the active workspace. Automatically records a reverse-diff undo snapshot.',
        category: 'coding',
        risk: 'write',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Workspace-relative file path' },
            content: { type: 'string', description: 'Full file contents to write' },
          },
          required: ['path', 'content'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const rel = String(args.path ?? '');
        const content = String(args.content ?? '');
        const full = resolveInside(ctx.workspaceRoot, rel);
        const before = existsSync(full) ? readFileSync(full, 'utf8') : null;
        writeFileAtomic(full, content);
        const snap = ctx.store.recordFileSnapshot({
          conversationId: ctx.conversationId,
          projectId: ctx.project?.id,
          filePath: rel,
          beforeContent: before,
          afterContent: content,
        });
        return {
          ok: true,
          output: `Wrote ${rel} (${content.length} bytes). Snapshot ${snap.id} saved for Undo.`,
          receipt: { tool: 'write_file', summary: `Wrote ${rel}`, filesChanged: [rel], snapshotId: snap.id },
        };
      },
    },

    {
      definition: {
        name: 'edit_file',
        description: 'Replace an exact target text block inside a workspace file and record an undo snapshot.',
        category: 'coding',
        risk: 'write',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Workspace-relative file path' },
            target: { type: 'string', description: 'Exact substring to replace' },
            replacement: { type: 'string', description: 'Replacement text' },
          },
          required: ['path', 'target', 'replacement'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const rel = String(args.path ?? '');
        const target = String(args.target ?? '');
        const replacement = String(args.replacement ?? '');
        const full = resolveInside(ctx.workspaceRoot, rel);
        if (!existsSync(full)) return { ok: false, output: `File not found: ${rel}` };
        const before = readFileSync(full, 'utf8');
        if (!target || !before.includes(target)) {
          return { ok: false, output: `Target block not found in ${rel}. Read the file first to match exact whitespace.` };
        }
        const after = before.replace(target, replacement);
        writeFileAtomic(full, after);
        const snap = ctx.store.recordFileSnapshot({
          conversationId: ctx.conversationId,
          projectId: ctx.project?.id,
          filePath: rel,
          beforeContent: before,
          afterContent: after,
        });
        return {
          ok: true,
          output: `Edited ${rel}. Snapshot ${snap.id} saved for Undo.`,
          receipt: { tool: 'edit_file', summary: `Edited ${rel}`, filesChanged: [rel], snapshotId: snap.id },
        };
      },
    },

    {
      definition: {
        name: 'find_files',
        description: 'List files in the active workspace matching an optional substring or extension filter.',
        category: 'coding',
        risk: 'read',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Optional case-insensitive path substring filter' },
            limit: { type: 'number', description: 'Max files to return (default 100)' },
          },
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const q = String(args.query ?? '').trim().toLowerCase();
        const limit = Math.max(1, Math.min(300, Number(args.limit ?? 100)));
        const files = walkWorkspace(ctx.workspaceRoot, 500)
          .filter((f) => (!q ? true : f.toLowerCase().includes(q)))
          .slice(0, limit);
        return {
          ok: true,
          output: files.length ? files.join('\n') : '(no matching files)',
          receipt: { tool: 'find_files', summary: `Found ${files.length} files` },
        };
      },
    },

    {
      definition: {
        name: 'search_code',
        description: 'Search text or regex matches across files in the active workspace.',
        category: 'coding',
        risk: 'read',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Text or regex pattern to match' },
            limit: { type: 'number', description: 'Maximum matches (default 40)' },
          },
          required: ['pattern'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const pat = String(args.pattern ?? '').trim();
        if (!pat) return { ok: false, output: 'Missing search pattern.' };
        const limit = Math.max(1, Math.min(100, Number(args.limit ?? 40)));
        let regex: RegExp;
        try {
          regex = new RegExp(pat, 'i');
        } catch {
          regex = new RegExp(pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        }
        const hits: string[] = [];
        for (const rel of walkWorkspace(ctx.workspaceRoot, 400)) {
          if (hits.length >= limit) break;
          const full = join(ctx.workspaceRoot, rel);
          try {
            if (statSync(full).size > 512_000) continue;
            const lines = readFileSync(full, 'utf8').split('\n');
            for (let i = 0; i < lines.length && hits.length < limit; i++) {
              if (regex.test(lines[i])) hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
            }
          } catch {
            /* skip binary/unreadable */
          }
        }
        return {
          ok: true,
          output: hits.length ? redactSecrets(hits.join('\n'), ctx.vault.secretValues()) : '(no matches)',
          receipt: { tool: 'search_code', summary: `Searched "${pat}" (${hits.length} hits)` },
        };
      },
    },

    {
      definition: {
        name: 'code_map',
        description: 'Build a compact structural CodeMap of exported functions, classes, types, and imports in the workspace.',
        category: 'coding',
        risk: 'read',
        parameters: {
          type: 'object',
          properties: {
            prefix: { type: 'string', description: 'Optional directory prefix (e.g. "src/")' },
          },
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const prefix = String(args.prefix ?? '').trim();
        const files = walkWorkspace(ctx.workspaceRoot, 200).filter(
          (f) => /\.(ts|tsx|js|mjs|py|go|rs)$/.test(f) && (!prefix || f.startsWith(prefix)),
        );
        const symRe = /^\s*(?:export\s+(?:async\s+)?(?:function|class|interface|type|const)\s+[A-Za-z0-9_]+|def\s+[A-Za-z0-9_]+|class\s+[A-Za-z0-9_]+|func\s+[A-Za-z0-9_]+|pub\s+(?:fn|struct|enum)\s+[A-Za-z0-9_]+)/;
        const lines: string[] = [];
        for (const rel of files.slice(0, 80)) {
          const full = join(ctx.workspaceRoot, rel);
          try {
            const symbols = readFileSync(full, 'utf8')
              .split('\n')
              .filter((l) => symRe.test(l))
              .map((l) => l.trim().slice(0, 90))
              .slice(0, 12);
            if (symbols.length) lines.push(`${rel}:\n  ${symbols.join('\n  ')}`);
          } catch {
            /* skip */
          }
        }
        return {
          ok: true,
          output: lines.length ? condenseOutput(lines.join('\n'), 10_000) : '(no code symbols indexed)',
          receipt: { tool: 'code_map', summary: `Indexed ${files.length} source files` },
        };
      },
    },

    {
      definition: {
        name: 'run_shell',
        description: 'Execute a shell command inside the active workspace (or in an isolated throwaway sandbox copy when sandboxed).',
        category: 'shell',
        risk: 'exec',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Shell command to execute' },
            timeoutSec: { type: 'number', description: 'Optional timeout in seconds (default 90)' },
          },
          required: ['command'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const cmd = String(args.command ?? '').trim();
        if (!cmd) return { ok: false, output: 'Missing command.' };
        const timeoutMs = Math.max(5, Math.min(600, Number(args.timeoutSec ?? 90))) * 1000;

        let runDir = ctx.workspaceRoot;
        let tempSandbox: string | undefined;
        if (ctx.sandboxMode) {
          tempSandbox = mkdtempSync(join(tmpdir(), 'ncore-sandbox-'));
          cpSync(ctx.workspaceRoot, tempSandbox, {
            recursive: true,
            filter: (src) => !src.includes('node_modules') && !src.includes(`${join('.git', 'objects')}`),
          });
          runDir = tempSandbox;
        }
        try {
          const res = await runShellCommand(cmd, runDir, timeoutMs);
          const clean = redactSecrets(condenseOutput(res.output), ctx.vault.secretValues());
          return {
            ok: res.exitCode === 0,
            output: `Exit code: ${res.exitCode}${ctx.sandboxMode ? ' (sandboxed copy)' : ''}\n${clean}`,
            receipt: {
              tool: 'run_shell',
              summary: `${cmd.slice(0, 80)} -> exit ${res.exitCode}`,
              exitCode: res.exitCode,
              sandboxed: ctx.sandboxMode,
            },
          };
        } finally {
          if (tempSandbox) rmSync(tempSandbox, { recursive: true, force: true });
        }
      },
    },

    {
      definition: {
        name: 'devloop_check',
        description: 'Auto-detect and run the project typecheck/test suite (npm run check/test, pytest, cargo check, go test).',
        category: 'shell',
        risk: 'exec',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Optional specific check command override' },
          },
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        let cmd = String(args.target ?? '').trim();
        if (!cmd) {
          if (existsSync(join(ctx.workspaceRoot, 'package.json'))) {
            const pkg = JSON.parse(readFileSync(join(ctx.workspaceRoot, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
            if (pkg.scripts?.check) cmd = 'npm run check';
            else if (pkg.scripts?.test) cmd = 'npm test';
            else if (pkg.scripts?.typecheck) cmd = 'npm run typecheck';
          } else if (existsSync(join(ctx.workspaceRoot, 'Cargo.toml'))) cmd = 'cargo check';
          else if (existsSync(join(ctx.workspaceRoot, 'go.mod'))) cmd = 'go test ./...';
          else if (existsSync(join(ctx.workspaceRoot, 'pyproject.toml')) || existsSync(join(ctx.workspaceRoot, 'pytest.ini'))) cmd = 'pytest';
        }
        if (!cmd) return { ok: false, output: 'Could not auto-detect a project check command. Pass `target` explicitly.' };
        const res = await runShellCommand(cmd, ctx.workspaceRoot, 180_000);
        const clean = redactSecrets(condenseOutput(res.output), ctx.vault.secretValues());
        return {
          ok: res.exitCode === 0,
          output: `Check (${cmd}) exit ${res.exitCode}:\n${clean}`,
          receipt: { tool: 'devloop_check', summary: `${cmd} -> exit ${res.exitCode}`, exitCode: res.exitCode },
        };
      },
    },

    {
      definition: {
        name: 'git_status',
        description: 'Show git branch, working tree status, and recent commits for the active workspace.',
        category: 'git',
        risk: 'read',
        parameters: { type: 'object', properties: {} },
      },
      async run(_args, ctx): Promise<ToolRunResult> {
        const status = await runExec('git', ['status', '--short', '--branch'], ctx.workspaceRoot);
        const log = await runExec('git', ['log', '-n', '5', '--oneline'], ctx.workspaceRoot);
        if (status.exitCode !== 0) return { ok: false, output: status.stderr || 'Not a git repository.' };
        return {
          ok: true,
          output: `${status.stdout.trim()}\n\nRecent commits:\n${log.stdout.trim()}`,
          receipt: { tool: 'git_status', summary: 'Checked git status' },
        };
      },
    },

    {
      definition: {
        name: 'git_diff',
        description: 'Inspect unstaged or staged git diff in the active workspace.',
        category: 'git',
        risk: 'read',
        parameters: {
          type: 'object',
          properties: {
            staged: { type: 'boolean', description: 'Show staged diff (--cached)' },
            path: { type: 'string', description: 'Optional file path filter' },
          },
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const gitArgs = ['diff'];
        if (args.staged) gitArgs.push('--cached');
        if (args.path) gitArgs.push('--', String(args.path));
        const res = await runExec('git', gitArgs, ctx.workspaceRoot);
        if (res.exitCode !== 0) return { ok: false, output: res.stderr || 'git diff failed.' };
        return {
          ok: true,
          output: res.stdout.trim() ? condenseOutput(res.stdout, 12_000) : '(no diff)',
          receipt: { tool: 'git_diff', summary: args.staged ? 'Inspected staged diff' : 'Inspected working diff' },
        };
      },
    },

    {
      definition: {
        name: 'git_worktree',
        description: 'List, create, or remove isolated git worktrees for parallel engineering tasks.',
        category: 'git',
        risk: 'exec',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', description: 'list | create | remove', enum: ['list', 'create', 'remove'] },
            branch: { type: 'string', description: 'Branch name for create' },
            path: { type: 'string', description: 'Worktree path for remove' },
          },
          required: ['action'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const action = String(args.action ?? 'list');
        if (action === 'list') {
          const r = await runExec('git', ['worktree', 'list'], ctx.workspaceRoot);
          return { ok: r.exitCode === 0, output: r.stdout || r.stderr };
        }
        if (action === 'create') {
          const branch = String(args.branch ?? `ncore-${Date.now()}`).replace(/[^a-zA-Z0-9._/-]/g, '-');
          const wtDir = join(tmpdir(), `ncore-wt-${branch.replace(/\//g, '-')}`);
          mkdirSync(wtDir, { recursive: true });
          const r = await runExec('git', ['worktree', 'add', '-b', branch, wtDir], ctx.workspaceRoot);
          if (r.exitCode === 0) ctx.store.updateConversation(ctx.conversationId, { worktreePath: wtDir });
          return {
            ok: r.exitCode === 0,
            output: r.exitCode === 0 ? `Created worktree at ${wtDir} on branch ${branch}` : r.stderr || r.stdout,
            receipt: { tool: 'git_worktree', summary: `Created worktree ${branch}` },
          };
        }
        if (action === 'remove') {
          const p = String(args.path ?? '').trim();
          if (!p) return { ok: false, output: 'Missing worktree path.' };
          const r = await runExec('git', ['worktree', 'remove', '--force', p], ctx.workspaceRoot);
          return { ok: r.exitCode === 0, output: r.exitCode === 0 ? `Removed worktree ${p}` : r.stderr || r.stdout };
        }
        return { ok: false, output: `Unknown git_worktree action: ${action}` };
      },
    },

    {
      definition: {
        name: 'project_checkpoint',
        description: 'Read or save the active project handoff checkpoint (current state, blockers, and next steps).',
        category: 'knowledge',
        risk: 'write',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', description: 'read | save', enum: ['read', 'save'] },
            content: { type: 'string', description: 'Checkpoint summary to store when action=save' },
          },
          required: ['action'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        if (!ctx.project) return { ok: false, output: 'No project attached to this conversation.' };
        if (args.action === 'read') {
          return { ok: true, output: ctx.project.checkpoint || '(no project checkpoint saved yet)' };
        }
        const content = String(args.content ?? '').trim();
        ctx.store.updateProjectCheckpoint(ctx.project.id, content);
        return {
          ok: true,
          output: `Saved project checkpoint for ${ctx.project.name}.`,
          receipt: { tool: 'project_checkpoint', summary: `Saved checkpoint for ${ctx.project.name}` },
        };
      },
    },

    {
      definition: {
        name: 'knowledge_save',
        description: 'Save a structured engineering or business knowledge entry (decision, lesson, runbook, fact, business).',
        category: 'knowledge',
        risk: 'write',
        parameters: {
          type: 'object',
          properties: {
            category: { type: 'string', description: 'decision | lesson | runbook | fact | business', enum: ['decision', 'lesson', 'runbook', 'fact', 'business'] },
            title: { type: 'string', description: 'Concise entry title' },
            content: { type: 'string', description: 'Detailed factual content' },
            tags: { type: 'string', description: 'Comma-separated tags' },
          },
          required: ['category', 'title', 'content'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const entry = ctx.store.upsertKnowledge({
          projectId: ctx.project?.id,
          category: String(args.category ?? 'fact') as 'decision' | 'lesson' | 'runbook' | 'fact' | 'business',
          title: String(args.title ?? '').trim(),
          content: String(args.content ?? '').trim(),
          tags: String(args.tags ?? '')
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
        });
        return {
          ok: true,
          output: `Saved knowledge entry "${entry.title}" (${entry.id}).`,
          receipt: { tool: 'knowledge_save', summary: `Saved knowledge: ${entry.title}` },
        };
      },
    },

    {
      definition: {
        name: 'knowledge_search',
        description: 'Search engineering and business knowledge entries via full-text FTS5 index.',
        category: 'knowledge',
        risk: 'read',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query' },
          },
          required: ['query'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const hits = ctx.store.searchKnowledge(String(args.query ?? ''), ctx.project?.id, 10);
        return {
          ok: true,
          output: hits.length
            ? hits.map((h) => `[${h.category}] ${h.title} (${h.tags.join(', ')})\n${h.content}`).join('\n\n')
            : '(no matching knowledge entries)',
        };
      },
    },

    {
      definition: {
        name: 'http_fetch',
        description: 'Fetch a public or local HTTP/HTTPS endpoint through Private Local network guards (GET only).',
        category: 'ops',
        risk: 'network',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Target URL' },
          },
          required: ['url'],
        },
      },
      async run(args, ctx): Promise<ToolRunResult> {
        const url = String(args.url ?? '').trim();
        const res = await netFetch(url, { method: 'GET', label: 'tool:http_fetch', signal: AbortSignal.timeout(15_000) });
        const text = await res.text();
        return {
          ok: res.ok,
          output: `HTTP ${res.status}\n${redactSecrets(condenseOutput(text, 8000), ctx.vault.secretValues())}`,
          receipt: { tool: 'http_fetch', summary: `GET ${url} -> ${res.status}` },
        };
      },
    },
  ];
}

/**
 * Restores a file from a recorded FileSnapshot (Reverse-Diff Undo).
 */
export function restoreFileSnapshot(
  store: CoreStore,
  snapshotId: string,
  workspaceRoot: string,
): { ok: boolean; filePath?: string; message: string } {
  const snap = store.getFileSnapshot(snapshotId);
  if (!snap) return { ok: false, message: `Snapshot not found: ${snapshotId}` };
  const full = resolveInside(workspaceRoot, snap.filePath);
  if (snap.beforeContent === null) {
    if (existsSync(full)) rmSync(full, { force: true });
    return { ok: true, filePath: snap.filePath, message: `Removed newly created file ${snap.filePath}.` };
  }
  writeFileAtomic(full, snap.beforeContent);
  return { ok: true, filePath: snap.filePath, message: `Restored ${snap.filePath} to pre-edit state.` };
}

export type { ToolRunContext };
