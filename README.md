# Noetrel Core

**Self-hosted coding, software engineering, and business agent harness — zero companion or personality overhead.**

Noetrel Core is the standalone developer and business sibling to [Noetrel](https://github.com/farena-ai/noetrel). It is built to run **side-by-side** with Noetrel on the same machine or server with complete port, environment, cookie, and data-root isolation.

---

## Why Noetrel Core?

- **Zero Companion, Zero Personality:** No character sheets, pronouns, relationship dials, mood tracking, avatars, video calls, or social community modules exist anywhere on disk.
- **Workstation-First, Enterprise-Ready:** Connect a model and attach a repo in under 60 seconds (Hermes/OpenClaw-class speed), or toggle on **Team / Enterprise Mode** for multi-user workspaces, RBAC, SSO/OIDC, SCIM, and per-workspace budgets.
- **Any Model, Local or Cloud:** Ollama, LM Studio, vLLM, OpenAI, Anthropic, xAI, Google AI Studio (Gemini), OpenRouter, and CLI subscription runners — with circuit-breaker failover (`ModelCascade`) and Multi-Node Compute Mesh routing.
- **Verified Engineering Execution:** Sandboxed shell execution, inline `Allow / Always / Sandbox Copy / Deny` approvals, reverse-diff file snapshots (`1-click Undo`), Git worktrees, CodeMap, DevLoop checks, durable SQLite checkpoints, mid-turn Steer/Pause/Abort, and LoopBreaker.
- **Multi-Agent Engineering:** Built-in Role Agents (`engineer`, `architect`, `reviewer`, `qa-breaker`, `security-auditor`, `business-ops`), parallel Swarm Workers, Adversarial War Room (`Architect → Builder → QA Breaker → Fix`), Two-Tier Frontier → Local GPU Factory, and host-verified Autonomous Goals (`/goal`) & Loops.
- **Rich Ecosystem & Business Ops:** 52-server Sandboxed MCP Catalog, 29 curated MIT AgentSkills + static `SKILL.md` risk scanner, 54 default-off MIT Dev/Ops Power Plugins, Business Ops Tables, Durable TaskFlow pipelines, Invoices/Expenses/Forms, Work Channels (Slack, Teams, GitHub, GitLab, Email, Google Workspace/M365), SSH Fleet Ops, Live Pilot mode, OpenAI-compatible `/v1/*` API, MCP server endpoint `/mcp`, CLI (`noetrel-core` / `ncore`), and VS Code extension (`farena-ai.noetrel-core`).

---

## Quick Start (Node 24+, Zero Runtime Dependencies)

```sh
npm start
# Opens Workbench at http://127.0.0.1:7880
# First-run operator token is printed to stdout.
```

### Docker (Runs Cleanly Beside Noetrel)

```sh
docker compose up -d
# Noetrel stays on :7860, Noetrel Core runs on :7880
```

### CLI & Clients

```sh
# Terminal CLI
set NOETREL_CORE_TOKEN=ncore_...
node clients/cli/core-cli.ts health
node clients/cli/core-cli.ts run "Audit src/auth.ts for timing leaks"

# Diagnostics & Token Reset
node src/main.ts --doctor
node src/main.ts --reset-token
```

---

## Side-by-Side Isolation from Noetrel

| Boundary | Noetrel | Noetrel Core |
|---|---|---|
| Port | `7860` (demo `7861`) | `7880` |
| Env Prefix | `SARA_*` / `NOETREL_*` | `NOETREL_CORE_*` *(ignores `SARA_*`)* |
| Data Root | `~/.sara` | `~/.noetrel-core` (`.noetrel-core-root` fence) |
| Cookie | `sara_session` | `noetrel_core_session` |
| CLI | `sara` / `noetrel` | `noetrel-core` / `ncore` |
| Docker Image | `ghcr.io/farena-ai/noetrel` | `ghcr.io/farena-ai/noetrel-core` |

---

## Development & Verification

```sh
npm run check     # Strict TypeScript typecheck + full Node test suite + zero-companion gate
```

## License

MIT — see [LICENSE](LICENSE).
