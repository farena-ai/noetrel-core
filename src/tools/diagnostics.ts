// Structured Workspace Code Diagnostics (TypeScript, ESLint, Cargo, Go, Python)
// + Pure Unified Line-by-Line Diff Engine for Reverse-Diff Snapshots.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { condenseOutput, runShellCommand } from './coding.ts';
import type { RegisteredTool, ToolRunResult } from './registry.ts';

export interface DiagnosticItem {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

export interface DiffLine {
  readonly kind: 'ctx' | 'add' | 'del';
  readonly text: string;
}

/**
 * Computes a clean, compact line-by-line unified diff between two text versions (for Undo preview).
 */
export function computeUnifiedDiff(before: string | null, after: string): DiffLine[] {
  const a = before === null ? [] : before.replace(/\r\n/g, '\n').split('\n');
  const b = after.replace(/\r\n/g, '\n').split('\n');
  // Trim common prefix & suffix for fast, clean diff hunks
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const out: DiffLine[] = [];
  const ctxBefore = Math.max(0, start - 2);
  for (let i = ctxBefore; i < start; i++) out.push({ kind: 'ctx', text: a[i] });
  for (let i = start; i <= endA; i++) out.push({ kind: 'del', text: a[i] });
  for (let i = start; i <= endB; i++) out.push({ kind: 'add', text: b[i] });
  const ctxAfter = Math.min(a.length - 1, endA + 2);
  for (let i = endA + 1; i <= ctxAfter; i++) out.push({ kind: 'ctx', text: a[i] });
  return out.slice(0, 200);
}

export function parseDiagnostics(output: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const lines = output.split('\n');
  // TypeScript: path/file.ts(12,5): error TS2304: ...
  const tscRe = /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(.+)$/;
  // Generic compiler/linter: path/file.go:12:5: message
  const colonRe = /^([^\s:][^:]*\.(?:ts|tsx|js|jsx|mjs|py|go|rs)):(\d+):(\d+):\s*(.+)$/;
  for (const raw of lines) {
    const line = raw.trim();
    const m1 = tscRe.exec(line);
    if (m1) {
      items.push({ file: m1[1], line: Number(m1[2]), col: Number(m1[3]), severity: m1[4] as 'error' | 'warning', message: m1[5] });
      continue;
    }
    const m2 = colonRe.exec(line);
    if (m2) {
      items.push({
        file: m2[1],
        line: Number(m2[2]),
        col: Number(m2[3]),
        severity: /\bwarn/i.test(m2[4]) ? 'warning' : 'error',
        message: m2[4],
      });
    }
    if (items.length >= 60) break;
  }
  return items;
}

export async function runWorkspaceDiagnostics(workspaceRoot: string): Promise<{
  ok: boolean;
  checker: string;
  exitCode: number;
  items: DiagnosticItem[];
  rawOutput: string;
}> {
  let cmd = '';
  let checker = 'none';
  if (existsSync(join(workspaceRoot, 'tsconfig.json'))) {
    const pkgPath = join(workspaceRoot, 'package.json');
    const pkg = existsSync(pkgPath) ? (JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> }) : {};
    cmd = pkg.scripts?.typecheck ? 'npm run typecheck' : 'npx --no-install tsc --noEmit';
    checker = 'typescript';
  } else if (existsSync(join(workspaceRoot, 'Cargo.toml'))) {
    cmd = 'cargo check --message-format=short';
    checker = 'cargo';
  } else if (existsSync(join(workspaceRoot, 'go.mod'))) {
    cmd = 'go vet ./...';
    checker = 'go-vet';
  } else if (existsSync(join(workspaceRoot, 'pyproject.toml'))) {
    cmd = 'ruff check .';
    checker = 'ruff';
  }

  if (!cmd) {
    return { ok: true, checker: 'none', exitCode: 0, items: [], rawOutput: 'No tsconfig.json, Cargo.toml, go.mod, or pyproject.toml detected.' };
  }

  const res = await runShellCommand(cmd, workspaceRoot, 90_000);
  const items = parseDiagnostics(res.output);
  return {
    ok: res.exitCode === 0,
    checker,
    exitCode: res.exitCode,
    items,
    rawOutput: condenseOutput(res.output, 3500),
  };
}

export function createDiagnosticsTool(): RegisteredTool {
  return {
    definition: {
      name: 'code_diagnostics',
      description: 'Run fast workspace typecheck/lint diagnostics (TypeScript, Cargo, Go, Ruff) and return structured file:line errors.',
      category: 'coding',
      risk: 'exec',
      parameters: { type: 'object', properties: {} },
    },
    async run(_args, ctx): Promise<ToolRunResult> {
      const diag = await runWorkspaceDiagnostics(ctx.workspaceRoot);
      const summary = diag.items.length
        ? diag.items.map((d) => `${d.file}:${d.line}:${d.col} [${d.severity}] ${d.message}`).join('\n')
        : diag.ok
          ? `0 diagnostics (${diag.checker} clean).`
          : diag.rawOutput;
      return {
        ok: diag.ok,
        output: summary,
        receipt: {
          tool: 'code_diagnostics',
          summary: `${diag.checker}: ${diag.ok ? '0 errors' : `${diag.items.length || 'check'} failed`}`,
          exitCode: diag.exitCode,
        },
      };
    },
  };
}
