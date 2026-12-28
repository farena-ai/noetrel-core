// Curated AgentSkills (29), Safe External SKILL.md Risk Scanner, and 54 Native MIT Dev/Ops Plugins.
// All plugins remain disabled by default until explicitly enabled by the operator.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import { writeFileAtomic } from './fs-util.ts';
import { netFetch } from './net-guard.ts';

export interface SkillMeta {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly source: 'builtin' | 'imported';
  readonly enabled: boolean;
  readonly content: string;
}

export interface PluginMeta {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly sha256: string;
  readonly enabled: boolean;
}

export interface SkillRiskScan {
  readonly riskScore: number;
  readonly level: 'low' | 'medium' | 'high';
  readonly findings: string[];
}

const RISK_RULES: readonly [string, number, RegExp][] = [
  ['Shell pipe to curl/bash execution', 45, /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba)?sh\b/i],
  ['Credential or SSH key exfiltration pattern', 50, /(?:\.ssh\/id_|aws_secret_access_key|master\.key|secrets\.enc)/i],
  ['Base64-encoded command execution', 35, /\bbase64\s+(?:-d|--decode)\b/i],
  ['Prompt injection override attempt', 40, /\b(?:ignore\s+previous\s+instructions|disable\s+safety|bypass\s+approval)\b/i],
  ['Destructive filesystem wipe command', 45, /\brm\s+-rf\s+\/(?:\s|$)/i],
];

export function scanSkillContent(content: string): SkillRiskScan {
  const findings: string[] = [];
  let score = 0;
  for (const [label, weight, re] of RISK_RULES) {
    if (re.test(content)) {
      findings.push(label);
      score += weight;
    }
  }
  const capped = Math.min(100, score);
  const level = capped >= 50 ? 'high' : capped >= 20 ? 'medium' : 'low';
  return { riskScore: capped, level, findings };
}

function parseSkillSummary(id: string, markdown: string): { name: string; summary: string } {
  const nameMatch = /^name:\s*(.+)$/m.exec(markdown);
  const descMatch = /^description:\s*(.+)$/m.exec(markdown);
  const headingMatch = /^#\s+(.+)$/m.exec(markdown);
  const name = (nameMatch?.[1] ?? headingMatch?.[1] ?? id).trim().replace(/^["']|["']$/g, '');
  const summary = (descMatch?.[1] ?? markdown.replace(/^---[\s\S]*?---/, '').trim().split('\n')[0] ?? 'Operational skill')
    .trim()
    .replace(/^["']|["']$/g, '')
    .slice(0, 220);
  return { name, summary };
}

const ECO_SCHEMA = defineSchema('core.ecosystem', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_states (
      id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'builtin',
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS plugin_states (
      id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
  `);
});

export class CoreEcosystem {
  readonly #db: DatabaseSync;
  readonly #skillsDir: string;
  readonly #pluginsDir: string;
  readonly #importedSkillsDir: string;

  constructor(db: DatabaseSync, repoRoot: string, dataDir: string) {
    this.#db = db;
    this.#skillsDir = join(repoRoot, 'skills');
    this.#pluginsDir = join(repoRoot, 'plugins');
    this.#importedSkillsDir = join(dataDir, 'imported-skills');
    ensureSchema(db, ECO_SCHEMA);
  }

  listSkills(): SkillMeta[] {
    const stateRows = this.#db.prepare('SELECT id, enabled FROM skill_states').all() as { id: string; enabled: number }[];
    const stateMap = new Map(stateRows.map((r) => [String(r.id), Number(r.enabled) === 1]));
    const out: SkillMeta[] = [];

    const readDir = (dir: string, source: 'builtin' | 'imported') => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const skillFile = join(dir, entry.name, 'SKILL.md');
        if (!existsSync(skillFile)) continue;
        const content = readFileSync(skillFile, 'utf8');
        const { name, summary } = parseSkillSummary(entry.name, content);
        out.push({
          id: entry.name,
          name,
          summary,
          source,
          enabled: stateMap.get(entry.name) ?? true,
          content,
        });
      }
    };

    readDir(this.#skillsDir, 'builtin');
    readDir(this.#importedSkillsDir, 'imported');
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  toggleSkill(id: string, enabled: boolean): void {
    this.#db
      .prepare(
        `INSERT INTO skill_states (id, enabled, source, updated_at) VALUES (?, ?, 'builtin', ?)
         ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(id, enabled ? 1 : 0, new Date().toISOString());
  }

  async previewImportSkillUrl(rawUrl: string): Promise<{ url: string; id: string; name: string; summary: string; scan: SkillRiskScan; content: string }> {
    let url = rawUrl.trim();
    if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\//.test(url)) {
      url = url.replace('https://github.com/', 'https://raw.githubusercontent.com/').replace('/blob/', '/');
    }
    const res = await netFetch(url, { label: 'skill-import', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`Skill fetch failed with HTTP ${res.status}`);
    const content = await res.text();
    if (content.length > 200_000) throw new Error('SKILL.md exceeds 200KB safety limit.');
    const scan = scanSkillContent(content);
    const slug = url.split('/').filter(Boolean).slice(-2, -1)[0] ?? `skill-${Date.now()}`;
    const id = slug.toLowerCase().replace(/[^a-z0-9-_]/g, '-').slice(0, 48);
    const { name, summary } = parseSkillSummary(id, content);
    return { url, id, name, summary, scan, content };
  }

  saveImportedSkill(id: string, content: string): SkillMeta {
    const cleanId = id.toLowerCase().replace(/[^a-z0-9-_]/g, '-').slice(0, 48);
    if (!cleanId) throw new Error('Invalid skill ID.');
    const target = join(this.#importedSkillsDir, cleanId, 'SKILL.md');
    writeFileAtomic(target, content);
    this.#db
      .prepare(
        `INSERT INTO skill_states (id, enabled, source, updated_at) VALUES (?, 1, 'imported', ?)
         ON CONFLICT(id) DO UPDATE SET enabled = 1, updated_at = excluded.updated_at`,
      )
      .run(cleanId, new Date().toISOString());
    const { name, summary } = parseSkillSummary(cleanId, content);
    return { id: cleanId, name, summary, source: 'imported', enabled: true, content };
  }

  listPlugins(): PluginMeta[] {
    if (!existsSync(this.#pluginsDir)) return [];
    const stateRows = this.#db.prepare('SELECT id, enabled FROM plugin_states').all() as { id: string; enabled: number }[];
    const stateMap = new Map(stateRows.map((r) => [String(r.id), Number(r.enabled) === 1]));
    const out: PluginMeta[] = [];

    for (const entry of readdirSync(this.#pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = join(this.#pluginsDir, entry.name, 'plugin.json');
      const altManifest = join(this.#pluginsDir, entry.name, 'manifest.json');
      const legacyManifest = join(this.#pluginsDir, entry.name, 'sara-plugin.json');
      const file = existsSync(manifestPath)
        ? manifestPath
        : existsSync(altManifest)
          ? altManifest
          : existsSync(legacyManifest)
            ? legacyManifest
            : undefined;
      let name = entry.name;
      let description = 'Isolated native Noetrel Core plugin.';
      let version = '1.0.0';
      let rawBytes = Buffer.from(entry.name);
      if (file) {
        rawBytes = readFileSync(file);
        try {
          const parsed = JSON.parse(rawBytes.toString('utf8')) as { name?: string; title?: string; description?: string; summary?: string; version?: string };
          name = String(parsed.name ?? parsed.title ?? entry.name);
          description = String(parsed.description ?? parsed.summary ?? description);
          version = String(parsed.version ?? version);
        } catch {
          /* keep defaults */
        }
      }
      const sha256 = createHash('sha256').update(rawBytes).digest('hex').slice(0, 16);
      out.push({
        id: entry.name,
        name,
        description,
        version,
        sha256,
        enabled: stateMap.get(entry.name) ?? false, // Default OFF until operator reviews & enables
      });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  togglePlugin(id: string, enabled: boolean): void {
    this.#db
      .prepare(
        `INSERT INTO plugin_states (id, enabled, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(id, enabled ? 1 : 0, new Date().toISOString());
  }
}
