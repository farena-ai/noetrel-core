# Noetrel Core — Security & Isolation Model

- **Zero Bundled Credentials:** All provider keys, MCP tokens, channel tokens, and operator hashes live inside the AES-256-GCM encrypted vault (`secrets.enc`) keyed by a 32-byte master key (`master.key`, mode `0600`, or `NOETREL_CORE_MASTER_KEY`).
- **Automated Zero-Companion & Isolation Gate:** `test/core-isolation.test.ts` scans `src/` and `web/` on every `npm run check` to verify zero companion/personality modules, zero `SARA_*` environment reads, and fail-closed refusal of foreign Noetrel data roots.
- **Workspace Confinement & Sandboxed Execution:** All file tools validate path containment via `resolveInside()`. Shell commands can run inside a throwaway sandbox copy (`sandbox-first` policy or per-turn `Sandbox Copy` approval).
- **Private Local Kill-Switch:** Enabling Private Local mode blocks all non-loopback HTTP requests inside `src/net-guard.ts` prior to DNS resolution.
- **Default-Off Plugins & Skill Risk Scanning:** All 54 bundled MIT plugins ship disabled until reviewed; imported external `SKILL.md` URLs pass through `scanSkillContent()` before saving.
- **Always-On Legal Safety Layer:** `src/safety.ts` enforces neutral AI disclosure, crisis help resources, and a hard block on sexual content involving minors without any disable switch.
