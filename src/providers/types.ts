// Unified provider streaming, tool-call, and health types for Noetrel Core.

export interface ToolParameterSchema {
  readonly type: 'object';
  readonly properties: Record<string, { type: string; description: string; enum?: string[]; items?: unknown }>;
  readonly required?: string[];
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly category: 'coding' | 'git' | 'shell' | 'knowledge' | 'multi-agent' | 'mcp' | 'business' | 'ops' | 'pilot' | 'plugin';
  readonly risk: 'read' | 'write' | 'exec' | 'network';
  readonly parameters: ToolParameterSchema;
}

export interface ToolCallRequest {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface ChatTurnMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCalls?: ToolCallRequest[];
  readonly toolCallId?: string;
  readonly toolName?: string;
}

export interface ProviderUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
}

export type StreamChunk =
  | { readonly type: 'text'; readonly delta: string }
  | { readonly type: 'tool_call'; readonly call: ToolCallRequest }
  | { readonly type: 'usage'; readonly usage: ProviderUsage }
  | { readonly type: 'done'; readonly stopReason: string };

export interface ProviderStreamRequest {
  readonly systemStatic: string;
  readonly systemDynamic?: string;
  readonly messages: ChatTurnMessage[];
  readonly tools?: ToolDefinition[];
  readonly model: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
}

export interface ProviderHealthState {
  readonly key: string;
  readonly providerId: string;
  readonly model: string;
  readonly state: 'closed' | 'open';
  readonly consecutiveFailures: number;
  readonly lastError?: string;
  readonly openUntil?: string;
  readonly avgLatencyMs: number;
}
