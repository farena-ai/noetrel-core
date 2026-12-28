// Noetrel Core Turn Engine: clean, deterministic coding & business execution loop.
// Zero companion hooks. Includes Context Guard, Durable SQLite Checkpoints, Mid-turn Steer/Pause/Abort,
// LoopBreaker, Model Cascade failover, Inline Approval Broker, and Verified Run Receipts.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { RoleAgentRegistry } from './agents.ts';
import type { CoreAudit } from './audit.ts';
import { buildCorePrompt } from './core-prompt.ts';
import { ModelCascade } from './providers/cascade.ts';
import { streamModel } from './providers/client.ts';
import type { ChatTurnMessage, ProviderStreamRequest, StreamChunk, ToolCallRequest } from './providers/types.ts';
import { evaluateInputSafety } from './safety.ts';
import type { CoreSettings, CoreStore, ProviderConfig } from './store.ts';
import { getGitSummary } from './tools/coding.ts';
import type { ApprovalBroker, PendingApproval, ToolRegistry, ToolRunResult } from './tools/registry.ts';
import type { CoreVault } from './vault.ts';

export type TurnEvent =
  | { readonly type: 'start'; readonly conversationId: string; readonly model: string; readonly providerId: string }
  | { readonly type: 'safety_notice'; readonly notice: string }
  | { readonly type: 'text'; readonly delta: string }
  | { readonly type: 'tool_start'; readonly call: ToolCallRequest }
  | { readonly type: 'approval_required'; readonly approval: PendingApproval }
  | { readonly type: 'tool_result'; readonly call: ToolCallRequest; readonly result: ToolRunResult }
  | { readonly type: 'checkpoint'; readonly step: number; readonly summary: string }
  | { readonly type: 'steer_applied'; readonly note: string }
  | { readonly type: 'error'; readonly message: string }
  | { readonly type: 'done'; readonly messageId: string; readonly receipts: unknown[] };

export type StreamFn = (
  provider: ProviderConfig,
  apiKey: string | undefined,
  req: ProviderStreamRequest,
) => AsyncGenerator<StreamChunk>;

export interface TurnEngineDeps {
  readonly store: CoreStore;
  readonly vault: CoreVault;
  readonly audit: CoreAudit;
  readonly agents: RoleAgentRegistry;
  readonly tools: ToolRegistry;
  readonly approvals: ApprovalBroker;
  readonly cascade: ModelCascade;
  readonly defaultWorkspacesDir: string;
  readonly streamFn?: StreamFn;
}

interface ActiveRunControl {
  readonly controller: AbortController;
  readonly steers: string[];
  paused: boolean;
}

const MAX_HISTORY_CHARS = 80_000;
const MAX_STEPS = 24;

export class CoreTurnEngine {
  readonly #deps: TurnEngineDeps;
  readonly #active = new Map<string, ActiveRunControl>();

  constructor(deps: TurnEngineDeps) {
    this.#deps = deps;
  }

  steer(conversationId: string, note: string): boolean {
    const run = this.#active.get(conversationId);
    if (!run || !note.trim()) return false;
    run.steers.push(note.trim());
    return true;
  }

  pause(conversationId: string): boolean {
    const run = this.#active.get(conversationId);
    if (!run) return false;
    run.paused = true;
    return true;
  }

  resume(conversationId: string): boolean {
    const run = this.#active.get(conversationId);
    if (!run) return false;
    run.paused = false;
    return true;
  }

  abort(conversationId: string): boolean {
    const run = this.#active.get(conversationId);
    if (!run) return false;
    run.controller.abort();
    return true;
  }

  isActive(conversationId: string): boolean {
    return this.#active.has(conversationId);
  }

  #resolveRoute(settings: CoreSettings, agentId: string, providerOverride?: string, modelOverride?: string): { provider: ProviderConfig; model: string }[] {
    const byId = new Map(settings.providers.map((p) => [p.id, p]));
    const candidates: { provider: ProviderConfig; model: string }[] = [];
    const add = (pid?: string, mdl?: string) => {
      if (!pid) return;
      const p = byId.get(pid);
      if (!p) return;
      if (settings.privateLocal && !p.local) return;
      const model = mdl?.trim() || p.defaultModel;
      if (!candidates.some((c) => c.provider.id === p.id && c.model === model)) {
        candidates.push({ provider: p, model });
      }
    };

    if (providerOverride) add(providerOverride, modelOverride);
    const agent = this.#deps.agents.get(agentId);
    if (agent.preferredProviderId) add(agent.preferredProviderId, agent.preferredModel);
    const roleRoute = settings.roleRoutes[agentId];
    if (roleRoute) add(roleRoute.providerId, roleRoute.model);
    if (settings.defaultProviderId) add(settings.defaultProviderId, settings.defaultModel);
    for (const fb of settings.fallbackChain) add(fb.providerId, fb.model);
    for (const p of settings.providers) {
      if (p.enabled) add(p.id, p.defaultModel);
    }
    return candidates;
  }

  #compactHistory(messages: ChatTurnMessage[]): ChatTurnMessage[] {
    let total = messages.reduce((acc, m) => acc + m.content.length, 0);
    if (total <= MAX_HISTORY_CHARS || messages.length <= 8) return messages;
    const head = messages.slice(0, 2);
    const tail = messages.slice(-6);
    const middle = messages.slice(2, -6);
    const digest = middle
      .map((m) => `[${m.role}${m.toolName ? `:${m.toolName}` : ''}] ${m.content.slice(0, 180)}`)
      .join('\n')
      .slice(0, 3000);
    return [
      ...head,
      { role: 'user', content: `[Context Guard — compressed ${middle.length} earlier messages]\n${digest}` },
      ...tail,
    ];
  }

  async runTurn(
    conversationId: string,
    userText: string,
    emit: (event: TurnEvent) => void,
    opts?: { maxSteps?: number; extraDirectives?: string[]; activeSkills?: { name: string; summary: string }[] },
  ): Promise<{ messageId: string; text: string; receipts: unknown[] }> {
    const conv = this.#deps.store.getConversation(conversationId);
    if (!conv) throw new Error(`Conversation not found: ${conversationId}`);

    const safety = evaluateInputSafety(userText);
    this.#deps.store.addMessage({ conversationId, role: 'user', content: userText });

    if (safety.blocked) {
      this.#deps.audit.record({
        actor: 'operator',
        role: conv.agentId,
        action: 'safety.block',
        target: conversationId,
        outcome: 'blocked',
        detail: safety.reason,
      });
      const reply = safety.reply ?? 'Request blocked by safety policy.';
      const saved = this.#deps.store.addMessage({ conversationId, role: 'assistant', content: reply });
      emit({ type: 'text', delta: reply });
      emit({ type: 'done', messageId: saved.id, receipts: [] });
      return { messageId: saved.id, text: reply, receipts: [] };
    }
    if (safety.crisis && safety.notice) {
      emit({ type: 'safety_notice', notice: safety.notice });
    }

    const settings = this.#deps.store.getSettings();
    if (settings.dailyBudgetUsd > 0) {
      const summary = this.#deps.store.usageSummary();
      if (summary.todayUsd >= settings.dailyBudgetUsd) {
        const msg = `Daily spend budget reached ($${summary.todayUsd.toFixed(2)} / $${settings.dailyBudgetUsd.toFixed(2)}). Increase or clear dailyBudgetUsd in Settings to continue.`;
        emit({ type: 'error', message: msg });
        const saved = this.#deps.store.addMessage({ conversationId, role: 'assistant', content: msg });
        emit({ type: 'done', messageId: saved.id, receipts: [] });
        return { messageId: saved.id, text: msg, receipts: [] };
      }
    }

    const routeChain = this.#resolveRoute(settings, conv.agentId, conv.providerOverride, conv.modelOverride);
    if (!routeChain.length) {
      const msg = 'No enabled model provider matches current settings (check Private Local mode or enable a provider in Models & Mesh).';
      emit({ type: 'error', message: msg });
      const saved = this.#deps.store.addMessage({ conversationId, role: 'assistant', content: msg });
      emit({ type: 'done', messageId: saved.id, receipts: [] });
      return { messageId: saved.id, text: msg, receipts: [] };
    }

    const project = conv.projectId ? this.#deps.store.getProject(conv.projectId) : undefined;
    const workspaceRoot = conv.worktreePath && existsSync(conv.worktreePath)
      ? conv.worktreePath
      : project?.path && existsSync(project.path)
        ? project.path
        : join(this.#deps.defaultWorkspacesDir, 'default');
    mkdirSync(workspaceRoot, { recursive: true });

    const agent = this.#deps.agents.get(conv.agentId);
    const gitSummary = await getGitSummary(workspaceRoot);
    const knowledge = this.#deps.store.searchKnowledge(userText, project?.id, 6);
    const toolDefs = this.#deps.tools.definitions(agent.allowedCategories);

    const history: ChatTurnMessage[] = this.#deps.store
      .listMessages(conversationId, 80)
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role, content: m.content }));

    const workingSet = new Set<string>();
    const receipts: unknown[] = [];
    const failureCounts = new Map<string, number>();
    const runControl: ActiveRunControl = { controller: new AbortController(), steers: [], paused: false };
    this.#active.set(conversationId, runControl);

    let fullText = '';
    let finalModel = routeChain[0].model;
    const maxSteps = opts?.maxSteps ?? MAX_STEPS;
    const streamer = this.#deps.streamFn ?? streamModel;

    try {
      for (let step = 1; step <= maxSteps; step++) {
        while (runControl.paused && !runControl.controller.signal.aborted) {
          await new Promise((r) => setTimeout(r, 200));
        }
        if (runControl.controller.signal.aborted) {
          fullText += '\n\n[Run aborted by operator]';
          break;
        }

        while (runControl.steers.length) {
          const note = runControl.steers.shift()!;
          history.push({ role: 'user', content: `[Operator mid-turn steer]: ${note}` });
          emit({ type: 'steer_applied', note });
        }

        const prompt = buildCorePrompt({
          agent,
          outputFormat: settings.outputFormat,
          project,
          gitSummary,
          workingSet: [...workingSet],
          knowledge,
          activeSkills: opts?.activeSkills,
          extraDirectives: opts?.extraDirectives,
        });

        const compacted = this.#compactHistory(history);
        let stepText = '';
        const stepCalls: ToolCallRequest[] = [];
        let succeeded = false;
        let lastErr = '';

        for (const cand of routeChain) {
          if (!this.#deps.cascade.isAvailable(cand.provider.id, cand.model)) continue;
          const startedAt = Date.now();
          let inTok = 0;
          let outTok = 0;
          let cachedTok = 0;
          try {
            if (step === 1) emit({ type: 'start', conversationId, model: cand.model, providerId: cand.provider.id });
            const apiKey = cand.provider.needsKey ? this.#deps.vault.get(`provider:${cand.provider.id}`) : undefined;
            for await (const chunk of streamer(cand.provider, apiKey, {
              systemStatic: prompt.systemStatic,
              systemDynamic: prompt.systemDynamic,
              messages: compacted,
              tools: toolDefs,
              model: cand.model,
              temperature: agent.temperature,
              signal: runControl.controller.signal,
            })) {
              if (chunk.type === 'text') {
                stepText += chunk.delta;
                fullText += chunk.delta;
                emit({ type: 'text', delta: chunk.delta });
              } else if (chunk.type === 'tool_call') {
                stepCalls.push(chunk.call);
              } else if (chunk.type === 'usage') {
                inTok = chunk.usage.inputTokens;
                outTok = chunk.usage.outputTokens;
                cachedTok = chunk.usage.cachedTokens;
              }
            }
            const latencyMs = Date.now() - startedAt;
            this.#deps.cascade.recordSuccess(cand.provider.id, cand.model, latencyMs);
            this.#deps.store.recordUsage({
              providerId: cand.provider.id,
              model: cand.model,
              role: agent.id,
              inputTokens: inTok,
              outputTokens: outTok,
              cachedTokens: cachedTok,
              costUsd: 0,
              latencyMs,
              ok: true,
            });
            finalModel = cand.model;
            succeeded = true;
            break;
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
            this.#deps.cascade.recordFailure(cand.provider.id, cand.model, lastErr);
            this.#deps.store.recordUsage({
              providerId: cand.provider.id,
              model: cand.model,
              role: agent.id,
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              costUsd: 0,
              latencyMs: Date.now() - startedAt,
              ok: false,
            });
          }
        }

        if (!succeeded) {
          const errMsg = `All candidate models failed. Last error: ${lastErr || 'circuits open'}`;
          emit({ type: 'error', message: errMsg });
          fullText += (fullText ? '\n\n' : '') + errMsg;
          break;
        }

        history.push({ role: 'assistant', content: stepText, ...(stepCalls.length ? { toolCalls: stepCalls } : {}) });
        if (!stepCalls.length) break;

        for (const call of stepCalls) {
          emit({ type: 'tool_start', call });
          const registered = this.#deps.tools.get(call.name);
          if (!registered) {
            const miss: ToolRunResult = { ok: false, output: `Unknown tool: ${call.name}` };
            emit({ type: 'tool_result', call, result: miss });
            history.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: miss.output });
            continue;
          }

          const scope = project?.id ?? 'global';
          const gate = this.#deps.tools.needsApproval(registered, settings.approvalPolicy, this.#deps.store, scope);
          let sandboxMode = gate.defaultSandbox;
          if (gate.required) {
            const summary = `${call.name}(${JSON.stringify(call.arguments).slice(0, 160)})`;
            const pendingPromise = this.#deps.approvals.request({
              conversationId,
              toolName: call.name,
              risk: registered.definition.risk,
              summary,
              arguments: call.arguments,
            });
            const latest = this.#deps.approvals.listPending(conversationId).at(-1);
            if (latest) emit({ type: 'approval_required', approval: latest });
            const decision = await pendingPromise;
            if (decision === 'deny') {
              this.#deps.audit.record({
                actor: 'operator',
                role: agent.id,
                action: `tool.${call.name}`,
                target: summary,
                outcome: 'denied',
              });
              const denied: ToolRunResult = { ok: false, output: 'Operator denied this tool execution.' };
              emit({ type: 'tool_result', call, result: denied });
              history.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: denied.output });
              continue;
            }
            if (decision === 'always') this.#deps.store.grantTool(call.name, scope);
            if (decision === 'sandbox') sandboxMode = true;
          }

          let result: ToolRunResult;
          try {
            result = await registered.run(call.arguments, {
              conversationId,
              project,
              workspaceRoot,
              store: this.#deps.store,
              vault: this.#deps.vault,
              audit: this.#deps.audit,
              sandboxMode,
              signal: runControl.controller.signal,
            });
          } catch (err) {
            result = { ok: false, output: err instanceof Error ? err.message : String(err) };
          }

          this.#deps.audit.record({
            actor: 'operator',
            role: agent.id,
            action: `tool.${call.name}`,
            target: JSON.stringify(call.arguments).slice(0, 160),
            outcome: result.ok ? 'ok' : 'failed',
            detail: result.receipt?.summary,
          });

          if (result.receipt) {
            receipts.push(result.receipt);
            for (const f of result.receipt.filesChanged ?? []) workingSet.add(f);
          }
          if (typeof call.arguments.path === 'string') workingSet.add(call.arguments.path);

          emit({ type: 'tool_result', call, result });
          history.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: result.output });

          // LoopBreaker: detect repeated identical tool failures and inject reflection guidance
          if (!result.ok) {
            const sig = `${call.name}:${result.output.slice(0, 120)}`;
            const count = (failureCounts.get(sig) ?? 0) + 1;
            failureCounts.set(sig, count);
            if (count >= 2) {
              history.push({
                role: 'user',
                content:
                  '[LoopBreaker]: The same tool failure occurred twice in a row. Stop retrying identically — analyze the root cause, inspect related files/state, and try a different approach.',
              });
            }
          }
        }

        const cpSummary = `Step ${step}: executed ${stepCalls.map((c) => c.name).join(', ')}`;
        this.#deps.store.saveTurnCheckpoint({
          conversationId,
          step,
          summary: cpSummary,
          pendingGoal: userText.slice(0, 300),
          stateJson: JSON.stringify({ workingSet: [...workingSet], receiptCount: receipts.length }),
        });
        emit({ type: 'checkpoint', step, summary: cpSummary });
      }

      this.#deps.store.clearTurnCheckpoint(conversationId);
      const saved = this.#deps.store.addMessage({
        conversationId,
        role: 'assistant',
        content: fullText.trim() || '(no output)',
        receipts,
        model: finalModel,
      });
      emit({ type: 'done', messageId: saved.id, receipts });
      return { messageId: saved.id, text: saved.content, receipts };
    } finally {
      this.#active.delete(conversationId);
    }
  }
}
