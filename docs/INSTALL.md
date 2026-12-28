# Installing & Running Noetrel Core

## Prerequisites
- **Node.js 24+** (`node --version`)
- **Git** (optional, required for Git/worktree tools)

## Local Workstation Install (Windows / macOS / Linux)

```sh
cd "F:\Build Files\Noetrel-Core"
npm install        # devDependencies only (TypeScript + @types/node)
npm run check      # verify typecheck + all tests + isolation gate
npm start          # starts on http://127.0.0.1:7880
```

Save the first-run operator token printed in your terminal and sign in at `http://127.0.0.1:7880`.

## Running Side-by-Side with Noetrel

Noetrel Core never reads `SARA_*` or `NOETREL_*` environment variables. To customize its runtime:

| Environment Variable | Default | Description |
|---|---|---|
| `NOETREL_CORE_HOST` | `127.0.0.1` | Bind address (`0.0.0.0` in Docker/LAN) |
| `NOETREL_CORE_PORT` | `7880` | HTTP port (distinct from Noetrel's `7860`) |
| `NOETREL_CORE_DATA` | `~/.noetrel-core` | Dedicated Core data directory |
| `NOETREL_CORE_MODE` | `workstation` | `workstation` or `team` |
| `NOETREL_CORE_PRIVATE_LOCAL` | `0` | Set `1` to enforce loopback-only networking |
| `NOETREL_CORE_MASTER_KEY` | *(auto-generated)* | Optional 32-byte base64 vault encryption key |
| `NOETREL_CORE_ORIGIN` | *(none)* | External HTTPS origin behind a reverse proxy |

## Docker Deployment

```sh
docker compose up -d
docker compose logs -f noetrel-core
```
