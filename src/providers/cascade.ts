// Per-provider/model circuit breaker cascade & Multi-Node Compute Mesh telemetry.
import type { ProviderHealthState } from './types.ts';

interface CircuitEntry {
  providerId: string;
  model: string;
  failures: number;
  openUntilMs: number;
  lastError?: string;
  ewmaLatencyMs: number;
}

export interface ComputeNode {
  readonly id: string;
  readonly label: string;
  readonly baseUrl: string;
  readonly kind: 'ollama' | 'openai-compatible';
  readonly local: boolean;
  readonly models: string[];
  readonly warmModels: string[];
  readonly healthy: boolean;
  readonly inFlight: number;
  readonly avgTokPerSec: number;
  readonly lastCheckedAt?: string;
}

const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 60_000;

export class ModelCascade {
  readonly #circuits = new Map<string, CircuitEntry>();
  readonly #meshNodes = new Map<string, ComputeNode>();

  #key(providerId: string, model: string): string {
    return `${providerId}::${model}`;
  }

  isAvailable(providerId: string, model: string, now = Date.now()): boolean {
    const entry = this.#circuits.get(this.#key(providerId, model));
    if (!entry) return true;
    return now >= entry.openUntilMs;
  }

  recordSuccess(providerId: string, model: string, latencyMs: number): void {
    const key = this.#key(providerId, model);
    const prev = this.#circuits.get(key);
    const ewma = prev && prev.ewmaLatencyMs > 0 ? prev.ewmaLatencyMs * 0.7 + latencyMs * 0.3 : latencyMs;
    this.#circuits.set(key, {
      providerId,
      model,
      failures: 0,
      openUntilMs: 0,
      ewmaLatencyMs: Math.round(ewma),
    });
  }

  recordFailure(providerId: string, model: string, errMessage: string, now = Date.now()): void {
    const key = this.#key(providerId, model);
    const prev = this.#circuits.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    const openUntilMs = failures >= FAILURE_THRESHOLD ? now + COOLDOWN_MS : 0;
    this.#circuits.set(key, {
      providerId,
      model,
      failures,
      openUntilMs,
      lastError: errMessage.slice(0, 240),
      ewmaLatencyMs: prev?.ewmaLatencyMs ?? 0,
    });
  }

  reset(providerId?: string, model?: string): void {
    if (!providerId) {
      this.#circuits.clear();
      return;
    }
    if (model) {
      this.#circuits.delete(this.#key(providerId, model));
      return;
    }
    for (const [k, v] of this.#circuits) {
      if (v.providerId === providerId) this.#circuits.delete(k);
    }
  }

  healthReport(now = Date.now()): ProviderHealthState[] {
    return [...this.#circuits.entries()].map(([key, c]) => ({
      key,
      providerId: c.providerId,
      model: c.model,
      state: now < c.openUntilMs ? 'open' : 'closed',
      consecutiveFailures: c.failures,
      ...(c.lastError ? { lastError: c.lastError } : {}),
      ...(now < c.openUntilMs ? { openUntil: new Date(c.openUntilMs).toISOString() } : {}),
      avgLatencyMs: c.ewmaLatencyMs,
    }));
  }

  // --- Multi-Node Compute Mesh ---
  upsertMeshNode(node: Omit<ComputeNode, 'inFlight' | 'avgTokPerSec'> & { inFlight?: number; avgTokPerSec?: number }): ComputeNode {
    const existing = this.#meshNodes.get(node.id);
    const merged: ComputeNode = {
      ...node,
      inFlight: node.inFlight ?? existing?.inFlight ?? 0,
      avgTokPerSec: node.avgTokPerSec ?? existing?.avgTokPerSec ?? 0,
    };
    this.#meshNodes.set(node.id, merged);
    return merged;
  }

  removeMeshNode(id: string): boolean {
    return this.#meshNodes.delete(id);
  }

  listMeshNodes(): ComputeNode[] {
    return [...this.#meshNodes.values()];
  }

  pickBestMeshNode(model: string): ComputeNode | undefined {
    const healthy = [...this.#meshNodes.values()].filter((n) => n.healthy && (n.models.includes(model) || n.warmModels.includes(model)));
    if (!healthy.length) return undefined;
    return healthy.sort((a, b) => {
      const warmDiff = Number(b.warmModels.includes(model)) - Number(a.warmModels.includes(model));
      if (warmDiff !== 0) return warmDiff;
      if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;
      return b.avgTokPerSec - a.avgTokPerSec;
    })[0];
  }
}
