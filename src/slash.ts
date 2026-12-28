// Native Slash Command Handler for Noetrel Core (/plan, /role, /tools, /undo, /help, /checkpoint).
import type { RoleAgentRegistry } from './agents.ts';
import type { CoreStore } from './store.ts';
import { restoreFileSnapshot } from './tools/coding.ts';
import type { ToolRegistry } from './tools/registry.ts';

export interface SlashResult {
  readonly handled: boolean;
  readonly reply?: string;
  readonly rewritePrompt?: string;
  readonly extraDirectives?: string[];
}

export function handleSlashCommand(
  rawInput: string,
  ctx: {
    conversationId: string;
    workspaceRoot: string;
    store: CoreStore;
    agents: RoleAgentRegistry;
    tools: ToolRegistry;
  },
): SlashResult {
  const input = rawInput.trim();
  if (!input.startsWith('/')) return { handled: false };

  const spaceIdx = input.indexOf(' ');
  const cmd = (spaceIdx === -1 ? input.slice(1) : input.slice(1, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? '' : input.slice(spaceIdx + 1).trim();

  if (cmd === 'help') {
    return {
      handled: true,
      reply: [
        'Noetrel Core Slash Commands:',
        '  /plan <task>         — Plan before editing (read-only analysis + concrete step plan)',
        '  /role <agent-id>     — Switch active Role Agent (engineer, architect, reviewer, qa-breaker, security-auditor, business-ops)',
        '  /tools               — List all active built-in & live MCP tools',
        '  /undo                — Restore the most recent file edit snapshot in this thread',
        '  /checkpoint <note>   — Save a project handoff checkpoint (or read current if blank)',
        '  /help                — Show this command reference',
      ].join('\n'),
    };
  }

  if (cmd === 'plan') {
    if (!arg) return { handled: true, reply: 'Usage: /plan <engineering task to plan before editing>' };
    return {
      handled: false,
      rewritePrompt: arg,
      extraDirectives: [
        'PLAN-ONLY MODE (/plan): Inspect files and dependencies first, then output a concrete, numbered engineering plan with exact files to touch and verification tests. Do NOT edit files or run destructive commands on this turn.',
      ],
    };
  }

  if (cmd === 'role') {
    const available = ctx.agents.list();
    if (!arg) {
      return {
        handled: true,
        reply: `Available Role Agents:\n${available.map((a) => `  - ${a.id}: ${a.name} (${a.title})`).join('\n')}`,
      };
    }
    const target = available.find((a) => a.id === arg.toLowerCase());
    if (!target) {
      return { handled: true, reply: `Unknown role "${arg}". Run /role to see available roles.` };
    }
    ctx.store.updateConversation(ctx.conversationId, { agentId: target.id });
    return { handled: true, reply: `Switched thread role to **${target.name}** (\`${target.id}\`).` };
  }

  if (cmd === 'tools') {
    const defs = ctx.tools.definitions();
    const lines = defs.map((d) => `  - ${d.name} [${d.category}/${d.risk}]: ${d.description}`);
    return { handled: true, reply: `Active Tools (${defs.length}):\n${lines.join('\n')}` };
  }

  if (cmd === 'undo') {
    const snaps = ctx.store.listFileSnapshots(ctx.conversationId, 1);
    if (!snaps.length) return { handled: true, reply: 'No file snapshots recorded in this thread to undo.' };
    const res = restoreFileSnapshot(ctx.store, snaps[0].id, ctx.workspaceRoot);
    return { handled: true, reply: res.message };
  }

  if (cmd === 'checkpoint') {
    const conv = ctx.store.getConversation(ctx.conversationId);
    const proj = conv?.projectId ? ctx.store.getProject(conv.projectId) : undefined;
    if (!proj) return { handled: true, reply: 'Attach a project to this thread first to use /checkpoint.' };
    if (!arg) return { handled: true, reply: proj.checkpoint ? `Project Checkpoint (${proj.name}):\n${proj.checkpoint}` : 'No project checkpoint saved yet.' };
    ctx.store.updateProjectCheckpoint(proj.id, arg);
    return { handled: true, reply: `Saved project checkpoint for ${proj.name}.` };
  }

  return { handled: false };
}
