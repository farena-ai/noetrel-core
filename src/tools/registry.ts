// Tool registry and live Approval Broker for Noetrel Core.
// Supports `ask`, `sandbox-first`, and `trusted` policies plus per-tool persistent `always` grants.
import { randomUUID } from 'node:crypto';
import type { CoreAudit } from '../audit.ts';
import type { ToolDefinition } from '../providers/types.ts';
import type { ApprovalPolicy, CoreStore, ProjectRecord } from '../store.ts';
import type { CoreVault } from '../vault.ts';

export type ApprovalDecision = 'allow' | 'always' | 'sandbox' | 'deny';

export interface PendingApproval {
  readonly id: string;
  readonly conversationId: string;
  readonly toolName: string;
  readonly risk: ToolDefinition['risk'];
  readonly summary: string;
  readonly arguments: Record<string, unknown>;
  readonly createdAt: string;
}

export interface ToolRunContext {
  readonly conversationId: string;
  readonly project?: ProjectRecord;
  readonly workspaceRoot: string;
  readonly store: CoreStore;
  readonly vault: CoreVault;
  readonly audit: CoreAudit;
  readonly sandboxMode: boolean;
  readonly signal?: AbortSignal;
}

export interface ToolRunResult {
  readonly ok: boolean;
  readonly output: string;
  readonly receipt?: {
    readonly tool: string;
    readonly summary: string;
    readonly exitCode?: number;
    readonly filesChanged?: string[];
    readonly snapshotId?: string;
    readonly sandboxed?: boolean;
  };
}

export interface RegisteredTool {
  readonly definition: ToolDefinition;
  readonly run: (args: Record<string, unknown>, ctx: ToolRunContext) => Promise<ToolRunResult>;
}

export class ApprovalBroker {
  readonly #pending = new Map<
    string,
    { info: PendingApproval; resolve: (decision: ApprovalDecision) => void; timer: NodeJS.Timeout }
  >();
  readonly #listeners = new Set<(approval: PendingApproval) => void>();

  onRequest(fn: (approval: PendingApproval) => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  listPending(conversationId?: string): PendingApproval[] {
    const all = [...this.#pending.values()].map((x) => x.info);
    return conversationId ? all.filter((a) => a.conversationId === conversationId) : all;
  }

  request(
    input: Omit<PendingApproval, 'id' | 'createdAt'>,
    timeoutMs = 5 * 60_000,
  ): Promise<ApprovalDecision> {
    const info: PendingApproval = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      ...input,
    };
    return new Promise<ApprovalDecision>((resolveDecision) => {
      const timer = setTimeout(() => {
        this.#pending.delete(info.id);
        resolveDecision('deny');
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(info.id, { info, resolve: resolveDecision, timer });
      for (const fn of this.#listeners) {
        try {
          fn(info);
        } catch {
          /* listener errors isolated */
        }
      }
    });
  }

  decide(id: string, decision: ApprovalDecision): boolean {
    const entry = this.#pending.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.#pending.delete(id);
    entry.resolve(decision);
    return true;
  }
}

export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): void {
    this.#tools.set(tool.definition.name, tool);
  }

  registerMany(tools: readonly RegisteredTool[]): void {
    for (const t of tools) this.register(t);
  }

  unregister(name: string): boolean {
    return this.#tools.delete(name);
  }

  get(name: string): RegisteredTool | undefined {
    return this.#tools.get(name);
  }

  definitions(allowedCategories?: readonly ToolDefinition['category'][]): ToolDefinition[] {
    const all = [...this.#tools.values()].map((t) => t.definition);
    if (!allowedCategories) return all;
    const set = new Set(allowedCategories);
    return all.filter((d) => set.has(d.category));
  }

  needsApproval(
    tool: RegisteredTool,
    policy: ApprovalPolicy,
    store: CoreStore,
    scope: string,
  ): { required: boolean; defaultSandbox: boolean } {
    if (tool.definition.risk === 'read') return { required: false, defaultSandbox: false };
    if (policy === 'trusted') return { required: false, defaultSandbox: false };
    if (store.hasToolGrant(tool.definition.name, scope)) return { required: false, defaultSandbox: false };
    if (policy === 'sandbox-first' && tool.definition.risk === 'exec') {
      return { required: true, defaultSandbox: true };
    }
    return { required: true, defaultSandbox: false };
  }
}
