# Noetrel Core — Architecture

Noetrel Core is built on Node 24+ native erasable TypeScript with **zero runtime npm dependencies** (`node:sqlite`, `node:http`, `node:crypto`, `node:fs`, `node:child_process`).

## Core Subsystems

1. **Isolation & Configuration (`src/config.ts`)**: Reads only `NOETREL_CORE_*` environment variables, defaults to port `7880` and `~/.noetrel-core`, writes `.noetrel-core-root`, and fails closed if pointed at a foreign Noetrel (`sara.db`, `companions/`, `.business-profile`, `persona.json`) data root.
2. **Security & Governance (`src/vault.ts`, `src/auth.ts`, `src/net-guard.ts`, `src/safety.ts`, `src/audit.ts`)**:
   - AES-256-GCM encrypted secrets vault (`secrets.enc` + `master.key`) with automatic secret redaction (`redactSecrets`).
   - Workstation operator token + Bearer API keys + `noetrel_core_session` HTTP-only cookies with rate limiting.
   - `netFetch` + Private Local kill-switch blocking all non-loopback hosts before DNS resolution.
   - Always-on, neutral legal safety checks (AI disclosure, crisis resources, hard minors block).
   - Append-only SQLite audit log (`audit_events`).
3. **Persistence (`src/store.ts`, `src/db-schema.ts`)**: Versioned SQLite WAL store (`core.db`) holding settings, projects, conversations, messages, durable turn checkpoints, reverse-diff file snapshots, FTS5 engineering/business knowledge, persistent tool grants, and usage/spend telemetry.
4. **Providers & Mesh (`src/providers/client.ts`, `src/providers/cascade.ts`)**: Streaming adapters for Ollama, OpenAI-compatible endpoints (OpenAI, LM Studio, vLLM, xAI, Gemini, OpenRouter), Anthropic Messages API (with ephemeral prompt-cache blocks), and CLI subscription agents, backed by per-model circuit breakers and Multi-Node Compute Mesh selection.
5. **Role Agents & Prompt (`src/agents.ts`, `src/core-prompt.ts`)**: Built-in technical/business roles (`engineer`, `architect`, `reviewer`, `qa-breaker`, `security-auditor`, `business-ops`) + custom roles. Static/dynamic prompt split keeps provider caches warm.
6. **Turn Engine & Coding Tools (`src/turn-engine.ts`, `src/tools/registry.ts`, `src/tools/coding.ts`)**: Context Guard compaction, live Approval Broker (`allow | always | sandbox | deny`), throwaway sandbox copy execution, reverse-diff snapshot undo, mid-turn Steer/Pause/Abort, LoopBreaker, and verified run receipts.
7. **Multi-Agent Orchestration (`src/swarm.ts`, `src/war-room.ts`, `src/two-tier-factory.ts`, `src/goals.ts`)**: Parallel Swarm workers, Adversarial War Room, Frontier → Local GPU Factory, and host-verified Goals & Loops.
8. **Ecosystem, Business Ops, Infra & Team RBAC (`src/mcp-catalog.ts`, `src/ecosystem.ts`, `src/business-ops.ts`, `src/channels/work-channels.ts`, `src/enterprise/team.ts`)**: 52 MCP catalog servers, 29 curated skills + static risk scanner, 54 default-off MIT plugins, Business Ops (Tables, TaskFlow, Invoices, Expenses, Forms), Work Channels/SSH/Pilot, and optional Team RBAC + SSO/SCIM.
9. **Surfaces (`src/server.ts`, `web/`, `clients/`)**: 7-view Core Web Workbench, OpenAI-compatible `/v1/*` API, MCP JSON-RPC `/mcp` endpoint, `noetrel-core` CLI, stdio MCP bridge, and VS Code extension.
