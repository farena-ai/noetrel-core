// 52-Server Sandboxed MCP Catalog & Installed Server Registry for Noetrel Core.
// Clean neutral engineering copy (zero companion phrasing), pinned package versions,
// offline-safe flags, and encrypted vault secret storage.
import type { DatabaseSync } from 'node:sqlite';
import { defineSchema, ensureSchema } from './db-schema.ts';
import type { CoreVault } from './vault.ts';

export type McpCategory = 'local' | 'developer' | 'data' | 'research' | 'productivity' | 'design' | 'cloud';

export interface McpCatalogItem {
  readonly id: string;
  readonly name: string;
  readonly category: McpCategory;
  readonly summary: string;
  readonly repo: string;
  readonly license: string;
  readonly runner: 'npx' | 'uvx' | 'remote';
  readonly package?: string;
  readonly version?: string;
  readonly url?: string;
  readonly path?: 'folder' | 'file';
  readonly network: boolean;
  readonly secretKey?: string;
  readonly secretLabel?: string;
  readonly args?: readonly string[];
  readonly pathFlag?: string;
}

export interface InstalledMcpServer {
  readonly id: string;
  readonly name: string;
  readonly category: McpCategory;
  readonly runner: 'npx' | 'uvx' | 'remote';
  readonly commandOrUrl: string;
  readonly targetPath?: string;
  readonly enabled: boolean;
  readonly network: boolean;
  readonly installedAt: string;
}

const SERVERS_REPO = 'https://github.com/modelcontextprotocol/servers';
const ARCHIVED_REPO = 'https://github.com/modelcontextprotocol/servers-archived';

export const MCP_CATALOG: readonly McpCatalogItem[] = [
  { id: 'filesystem', name: 'Filesystem (Scoped Folder)', category: 'local', runner: 'npx', package: '@modelcontextprotocol/server-filesystem', version: '2.4.0', path: 'folder', network: false, repo: SERVERS_REPO, license: 'MIT', summary: 'Read, search, and edit files strictly within one scoped directory.' },
  { id: 'git', name: 'Git Repository', category: 'developer', runner: 'uvx', package: 'mcp-server-git', version: '2026.11.18', path: 'folder', pathFlag: '--repository', network: false, repo: SERVERS_REPO, license: 'MIT', summary: 'Inspect commit history, diffs, branches, and staging inside one Git repository.' },
  { id: 'fetch', name: 'Web Fetch', category: 'research', runner: 'uvx', package: 'mcp-server-fetch', version: '2026.11.18', network: true, repo: SERVERS_REPO, license: 'MIT', summary: 'Download public web pages and convert HTML to clean Markdown text.' },
  { id: 'sqlite', name: 'SQLite Database', category: 'data', runner: 'uvx', package: 'mcp-server-sqlite', version: '2025.4.25', path: 'file', pathFlag: '--db-path', network: false, repo: ARCHIVED_REPO, license: 'MIT', summary: 'Inspect schemas and run queries against a single local SQLite database file.' },
  { id: 'time', name: 'Time & Timezones', category: 'local', runner: 'uvx', package: 'mcp-server-time', version: '2026.11.18', network: false, repo: SERVERS_REPO, license: 'MIT', summary: 'Query current timestamps and convert across IANA timezones offline.' },
  { id: 'memory', name: 'Knowledge Graph (Local)', category: 'local', runner: 'npx', package: '@modelcontextprotocol/server-memory', version: '2.2.1', network: false, repo: SERVERS_REPO, license: 'MIT', summary: 'Maintain a local entity-relation graph in an isolated JSONL store.' },
  { id: 'sequential-thinking', name: 'Sequential Thinking', category: 'local', runner: 'npx', package: '@modelcontextprotocol/server-sequential-thinking', version: '2.2.0', network: false, repo: SERVERS_REPO, license: 'MIT', summary: 'Structured step-by-step reasoning scratchpad for complex architectures.' },
  { id: 'playwright', name: 'Playwright Browser', category: 'developer', runner: 'npx', package: '@playwright/mcp', version: '0.0.86', network: true, repo: 'https://github.com/microsoft/playwright-mcp', license: 'Apache-2.0', summary: 'Automate an isolated browser for E2E testing, DOM inspection, and screenshots.' },
  { id: 'github', name: 'GitHub', category: 'developer', runner: 'remote', url: 'https://api.githubcopilot.com/mcp/', network: true, secretKey: 'GITHUB_TOKEN', secretLabel: 'GitHub Fine-Grained Token', repo: 'https://github.com/github/github-mcp-server', license: 'MIT', summary: 'Inspect repositories, issues, pull requests, and CI workflows on GitHub.' },
  { id: 'google-gmail', name: 'Google Gmail (Workspace MCP)', category: 'productivity', runner: 'remote', url: 'https://gmailmcp.googleapis.com/mcp/v1', network: true, repo: 'https://github.com/googleworkspace/cli', license: 'Apache-2.0', summary: 'Official Google Workspace Gmail MCP server with 30-day retention compliance.' },
  { id: 'google-calendar', name: 'Google Calendar (Workspace MCP)', category: 'productivity', runner: 'remote', url: 'https://calendarmcp.googleapis.com/mcp/v1', network: true, repo: 'https://github.com/googleworkspace/cli', license: 'Apache-2.0', summary: 'Official Google Workspace Calendar MCP server for schedules and free/busy checks.' },
  { id: 'google-drive', name: 'Google Drive (Workspace MCP)', category: 'productivity', runner: 'remote', url: 'https://drivemcp.googleapis.com/mcp/v1', network: true, repo: 'https://github.com/googleworkspace/cli', license: 'Apache-2.0', summary: 'Official Google Workspace Drive MCP server for searching and managing team docs.' },
  { id: 'context7', name: 'Context7 Library Docs', category: 'developer', runner: 'npx', package: '@upstash/context7-mcp', version: '4.4.4', network: true, repo: 'https://github.com/upstash/context7', license: 'MIT', summary: 'Retrieve version-accurate API documentation and code examples for libraries.' },
  { id: 'chrome-devtools', name: 'Chrome DevTools', category: 'developer', runner: 'npx', package: 'chrome-devtools-mcp', version: '1.12.0', args: ['--isolated', '--headless'], network: true, repo: 'https://github.com/ChromeDevTools/chrome-devtools-mcp', license: 'Apache-2.0', summary: 'Inspect live DOM, console errors, network requests, accessibility, and Core Web Vitals.' },
  { id: 'drawio', name: 'draw.io Diagrams', category: 'design', runner: 'npx', package: '@drawio/mcp', version: '1.10.1', network: true, repo: 'https://github.com/jgraph/drawio-mcp', license: 'Apache-2.0', summary: 'Generate editable architecture diagrams, flowcharts, sequence diagrams, and ERDs.' },
  { id: 'dbhub', name: 'DBHub SQL Databases', category: 'data', runner: 'npx', package: '@bytebase/dbhub', version: '1.5.1', args: ['--transport', 'stdio'], network: true, secretKey: 'DSN', secretLabel: 'Database DSN', repo: 'https://github.com/bytebase/dbhub', license: 'MIT', summary: 'Connect to Postgres, MySQL, MariaDB, SQL Server, or SQLite with scoped DSNs.' },
  { id: 'firecrawl', name: 'Firecrawl Web Scraper', category: 'research', runner: 'npx', package: 'firecrawl-mcp', version: '3.37.0', network: true, secretKey: 'FIRECRAWL_API_KEY', secretLabel: 'Firecrawl API Key', repo: 'https://github.com/mendableai/firecrawl-mcp-server', license: 'MIT', summary: 'Crawl and convert public websites into structured Markdown for research.' },
  { id: 'tavily', name: 'Tavily Web Search', category: 'research', runner: 'npx', package: 'tavily-mcp', version: '0.2.22', network: true, secretKey: 'TAVILY_API_KEY', secretLabel: 'Tavily API Key', repo: 'https://github.com/tavily-ai/tavily-mcp', license: 'MIT', summary: 'Cited web search and content extraction for technical and market research.' },
  { id: 'qdrant', name: 'Qdrant Vector DB', category: 'data', runner: 'uvx', package: 'mcp-server-qdrant', version: '0.8.1', network: true, repo: 'https://github.com/qdrant/mcp-server-qdrant', license: 'Apache-2.0', summary: 'Store and retrieve semantic embeddings inside a Qdrant vector collection.' },
  { id: 'blender', name: 'Blender 3D Studio', category: 'design', runner: 'uvx', package: 'mcp-for-blender', version: '2.2.6', network: false, repo: 'https://github.com/ahujasid/blender-mcp', license: 'MIT', summary: 'Inspect and automate scenes inside a local Blender instance offline.' },
  { id: 'linear', name: 'Linear', category: 'productivity', runner: 'remote', url: 'https://mcp.linear.app/mcp', network: true, secretKey: 'LINEAR_API_KEY', secretLabel: 'Linear API Key', repo: 'https://github.com/linear/linear', license: 'Linear Terms', summary: 'Search issues, cycles, and roadmaps and update Linear engineering projects.' },
  { id: 'notion', name: 'Notion', category: 'productivity', runner: 'remote', url: 'https://mcp.notion.com/mcp', network: true, repo: 'https://github.com/makenotion/notion-mcp-server', license: 'MIT', summary: 'Search, read, and update authorized Notion workspace pages and databases.' },
  { id: 'stripe', name: 'Stripe', category: 'cloud', runner: 'remote', url: 'https://mcp.stripe.com', network: true, repo: 'https://github.com/stripe/agent-toolkit', license: 'MIT', summary: 'Inspect customers, invoices, subscriptions, and payment operations via Stripe.' },
  { id: 'cloudflare', name: 'Cloudflare Docs', category: 'cloud', runner: 'remote', url: 'https://docs.mcp.cloudflare.com/mcp', network: true, repo: 'https://github.com/cloudflare/mcp-server-cloudflare', license: 'Apache-2.0', summary: 'Search official Cloudflare Workers, R2, D1, Pages, and Zero Trust docs.' },
  { id: 'sentry', name: 'Sentry', category: 'developer', runner: 'remote', url: 'https://mcp.sentry.dev/mcp', network: true, repo: 'https://github.com/getsentry/sentry-mcp', license: 'FSL-1.1-Apache-2.0', summary: 'Investigate production errors, stack traces, and release regressions in Sentry.' },
  { id: 'figma', name: 'Figma', category: 'design', runner: 'remote', url: 'https://mcp.figma.com/mcp', network: true, repo: 'https://github.com/figma/mcp-server-guide', license: 'Figma Terms', summary: 'Inspect Figma frames, design tokens, components, and visual specs.' },
  { id: 'vercel', name: 'Vercel', category: 'cloud', runner: 'remote', url: 'https://mcp.vercel.com', network: true, repo: 'https://github.com/vercel/mcp-adapter', license: 'Apache-2.0', summary: 'Inspect Vercel projects, deployments, and build logs.' },
  { id: 'obsidian', name: 'Obsidian Vault', category: 'local', runner: 'npx', package: 'obsidian-mcp', version: '2.0.1', path: 'folder', network: false, repo: 'https://github.com/StevenStavrakis/obsidian-mcp', license: 'MIT', summary: 'Read, search, and update Markdown engineering vaults offline.' },
  { id: 'duckdb', name: 'DuckDB & Parquet Analytics', category: 'data', runner: 'uvx', package: 'mcp-server-duckdb', version: '1.1.0', path: 'file', pathFlag: '--db-path', network: false, repo: 'https://github.com/ktanaka101/mcp-server-duckdb', license: 'MIT', summary: 'Run fast local analytical SQL over DuckDB, CSV, and Parquet datasets.' },
  { id: 'mongodb', name: 'MongoDB', category: 'data', runner: 'npx', package: 'mongodb-mcp-server', version: '3.6.0', network: true, secretKey: 'MDB_MCP_CONNECTION_STRING', secretLabel: 'MongoDB URI', repo: 'https://github.com/mongodb-js/mongodb-mcp-server', license: 'Apache-2.0', summary: 'Inspect MongoDB collections, schemas, indexes, and run scoped queries.' },
  { id: 'clickhouse', name: 'ClickHouse', category: 'data', runner: 'uvx', package: 'mcp-clickhouse', version: '0.10.0', network: true, secretKey: 'CLICKHOUSE_PASSWORD', secretLabel: 'ClickHouse Password', repo: 'https://github.com/ClickHouse/mcp-clickhouse', license: 'Apache-2.0', summary: 'Run read-only analytical SQL queries against ClickHouse clusters.' },
  { id: 'supabase', name: 'Supabase', category: 'cloud', runner: 'npx', package: '@supabase/mcp-server-supabase', version: '0.23.0', network: true, secretKey: 'SUPABASE_ACCESS_TOKEN', secretLabel: 'Supabase Access Token', repo: 'https://github.com/supabase/mcp', license: 'Apache-2.0', summary: 'Manage Supabase Postgres schemas, migrations, logs, and Edge Functions.' },
  { id: 'neon', name: 'Neon Postgres', category: 'cloud', runner: 'npx', package: '@neondatabase/mcp-server-neon', version: '0.6.5', network: true, secretKey: 'NEON_API_KEY', secretLabel: 'Neon API Key', repo: 'https://github.com/neondatabase/mcp-server-neon', license: 'MIT', summary: 'Inspect Neon serverless Postgres projects, database branches, and migrations.' },
  { id: 'brave-search', name: 'Brave Web Search', category: 'research', runner: 'npx', package: '@modelcontextprotocol/server-brave-search', version: '0.6.2', network: true, secretKey: 'BRAVE_API_KEY', secretLabel: 'Brave Search API Key', repo: ARCHIVED_REPO, license: 'MIT', summary: 'Privacy-focused web search via Brave Search API.' },
  { id: 'exa', name: 'Exa Neural Search', category: 'research', runner: 'npx', package: 'exa-mcp-server', version: '3.7.0', network: true, secretKey: 'EXA_API_KEY', secretLabel: 'Exa API Key', repo: 'https://github.com/exa-labs/exa-mcp-server', license: 'MIT', summary: 'Neural semantic search for technical documentation, papers, and companies.' },
  { id: 'wikipedia', name: 'Wikipedia', category: 'research', runner: 'uvx', package: 'wikipedia-mcp', version: '2.0.1', network: true, repo: 'https://github.com/rudra-ravi/wikipedia-mcp', license: 'MIT', summary: 'Zero-key Wikipedia article search, section extraction, and citations.' },
  { id: 'arxiv', name: 'ArXiv Research Papers', category: 'research', runner: 'uvx', package: 'arxiv-mcp-server', version: '0.8.3', network: true, repo: 'https://github.com/blazickjp/arxiv-mcp-server', license: 'Apache-2.0', summary: 'Search and read scientific and computer science preprints on ArXiv.' },
  { id: 'youtube-transcript', name: 'YouTube Transcripts', category: 'research', runner: 'uvx', package: 'mcp-youtube-transcript', version: '0.3.5', network: true, repo: 'https://github.com/jkawamoto/mcp-youtube-transcript', license: 'MIT', summary: 'Fetch timestamped public YouTube caption tracks for technical talks.' },
  { id: 'kubernetes', name: 'Kubernetes', category: 'cloud', runner: 'npx', package: 'mcp-server-kubernetes', version: '4.2.5', network: true, repo: 'https://github.com/Flux159/mcp-server-kubernetes', license: 'MIT', summary: 'Inspect Kubernetes pods, deployments, events, and logs across kubeconfig contexts.' },
  { id: 'docker', name: 'Docker Containers', category: 'cloud', runner: 'uvx', package: 'mcp-server-docker', version: '0.3.0', network: false, repo: 'https://github.com/ckreiling/mcp-server-docker', license: 'GPL-3.0', summary: 'Inspect local Docker containers, images, volumes, and logs offline.' },
  { id: 'aws-docs', name: 'AWS Documentation', category: 'cloud', runner: 'uvx', package: 'awslabs-aws-documentation-mcp-server', version: '1.2.8', network: true, repo: 'https://github.com/awslabs/mcp', license: 'Apache-2.0', summary: 'Search live AWS service documentation and API references.' },
  { id: 'prometheus', name: 'Prometheus Metrics', category: 'cloud', runner: 'uvx', package: 'prometheus-mcp-server', version: '1.6.2', network: true, secretKey: 'PROMETHEUS_URL', secretLabel: 'Prometheus URL', repo: 'https://github.com/pab1it0/prometheus-mcp-server', license: 'MIT', summary: 'Run read-only PromQL queries and inspect active alerts on Prometheus.' },
  { id: 'gitlab', name: 'GitLab', category: 'developer', runner: 'npx', package: '@modelcontextprotocol/server-gitlab', version: '2025.4.25', network: true, secretKey: 'GITLAB_PERSONAL_ACCESS_TOKEN', secretLabel: 'GitLab PAT', repo: ARCHIVED_REPO, license: 'MIT', summary: 'Inspect GitLab repositories, merge requests, pipelines, and issues.' },
  { id: 'shadcn', name: 'shadcn/ui Components', category: 'design', runner: 'npx', package: 'shadcn', version: '4.24.1', args: ['mcp'], network: true, repo: 'https://github.com/shadcn-ui/ui', license: 'MIT', summary: 'Browse shadcn/ui registries, blocks, and component installation snippets.' },
  { id: 'excalidraw', name: 'Excalidraw Canvas', category: 'design', runner: 'npx', package: 'mcp-excalidraw', version: '1.0.3', network: false, repo: 'https://github.com/al1y/excalidraw-mcp', license: 'MIT', summary: 'Create and edit Excalidraw architecture diagrams locally offline.' },
  { id: 'puppeteer', name: 'Puppeteer Browser', category: 'developer', runner: 'npx', package: '@modelcontextprotocol/server-puppeteer', version: '2025.5.12', network: true, repo: ARCHIVED_REPO, license: 'MIT', summary: 'Automate an isolated headless Chromium session for screenshots and DOM checks.' },
  { id: 'slack', name: 'Slack', category: 'productivity', runner: 'npx', package: '@modelcontextprotocol/server-slack', version: '2025.4.25', network: true, secretKey: 'SLACK_BOT_TOKEN', secretLabel: 'Slack Bot Token', repo: ARCHIVED_REPO, license: 'MIT', summary: 'Read Slack channels and threads and post approved updates.' },
  { id: 'todoist', name: 'Todoist', category: 'productivity', runner: 'npx', package: '@abhiz123/todoist-mcp-server', version: '0.1.0', network: true, secretKey: 'TODOIST_API_TOKEN', secretLabel: 'Todoist API Token', repo: 'https://github.com/abhiz123/todoist-mcp-server', license: 'MIT', summary: 'Manage Todoist tasks, projects, and deadlines.' },
  { id: 'atlassian', name: 'Atlassian (Jira & Confluence)', category: 'productivity', runner: 'remote', url: 'https://mcp.atlassian.com/v1/mcp', network: true, repo: 'https://github.com/atlassian/atlassian-mcp-server', license: 'Atlassian Terms', summary: 'Search and update Jira tickets and Confluence technical documentation.' },
  { id: 'asana', name: 'Asana', category: 'productivity', runner: 'remote', url: 'https://mcp.asana.com/sse', network: true, repo: 'https://github.com/Asana/asana-mcp-server', license: 'Asana Terms', summary: 'Inspect and update Asana workspaces, projects, and engineering timelines.' },
  { id: 'paypal', name: 'PayPal', category: 'cloud', runner: 'remote', url: 'https://mcp.paypal.com/mcp', network: true, repo: 'https://github.com/paypal/agent-toolkit', license: 'MIT', summary: 'Inspect PayPal invoices, orders, products, and billing disputes.' },
  { id: 'postgres-readonly', name: 'PostgreSQL (Read-Only)', category: 'data', runner: 'npx', package: '@modelcontextprotocol/server-postgres', version: '0.6.2', network: true, secretKey: 'POSTGRES_URL', secretLabel: 'PostgreSQL Connection URL', repo: ARCHIVED_REPO, license: 'MIT', summary: 'Run read-only schema inspection and SQL queries against PostgreSQL.' },
];

const MCP_SCHEMA = defineSchema('core.mcp', 1, (db) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      runner TEXT NOT NULL,
      command_or_url TEXT NOT NULL,
      target_path TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      network INTEGER NOT NULL DEFAULT 1,
      installed_at TEXT NOT NULL
    );
  `);
});

export class McpRegistry {
  readonly #db: DatabaseSync;
  readonly #vault: CoreVault;

  constructor(db: DatabaseSync, vault: CoreVault) {
    this.#db = db;
    this.#vault = vault;
    ensureSchema(db, MCP_SCHEMA);
  }

  catalog(category?: McpCategory, query?: string): McpCatalogItem[] {
    const q = query?.trim().toLowerCase() ?? '';
    return MCP_CATALOG.filter((item) => {
      if (category && item.category !== category) return false;
      if (!q) return true;
      return (
        item.id.includes(q) ||
        item.name.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q)
      );
    });
  }

  installFromCatalog(id: string, opts: { targetPath?: string; secret?: string } = {}): InstalledMcpServer {
    const item = MCP_CATALOG.find((c) => c.id === id);
    if (!item) throw new Error(`Unknown MCP catalog server: ${id}`);
    if (item.path && !opts.targetPath?.trim()) {
      throw new Error(`Server "${item.name}" requires a target ${item.path} path.`);
    }
    if (item.secretKey && opts.secret?.trim()) {
      this.#vault.set(`mcp:${item.id}:${item.secretKey}`, opts.secret.trim());
    }
    const commandOrUrl = item.runner === 'remote' ? (item.url ?? '') : `${item.runner} ${item.package}@${item.version}`;
    const installedAt = new Date().toISOString();
    this.#db
      .prepare(
        `INSERT INTO mcp_servers (id, name, category, runner, command_or_url, target_path, enabled, network, installed_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET target_path = excluded.target_path, enabled = 1`,
      )
      .run(item.id, item.name, item.category, item.runner, commandOrUrl, opts.targetPath?.trim() ?? null, item.network ? 1 : 0, installedAt);
    return this.getInstalled(item.id)!;
  }

  toggle(id: string, enabled: boolean): InstalledMcpServer | undefined {
    this.#db.prepare('UPDATE mcp_servers SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    return this.getInstalled(id);
  }

  uninstall(id: string): boolean {
    const r = this.#db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    return Number(r.changes) > 0;
  }

  getInstalled(id: string): InstalledMcpServer | undefined {
    const r = this.#db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r ? mapServer(r) : undefined;
  }

  listInstalled(): InstalledMcpServer[] {
    const rows = this.#db.prepare('SELECT * FROM mcp_servers ORDER BY installed_at DESC').all() as Record<string, unknown>[];
    return rows.map(mapServer);
  }
}

function mapServer(r: Record<string, unknown>): InstalledMcpServer {
  return {
    id: String(r.id),
    name: String(r.name),
    category: String(r.category) as McpCategory,
    runner: String(r.runner) as InstalledMcpServer['runner'],
    commandOrUrl: String(r.command_or_url),
    ...(r.target_path ? { targetPath: String(r.target_path) } : {}),
    enabled: Number(r.enabled) === 1,
    network: Number(r.network) === 1,
    installedAt: String(r.installed_at),
  };
}
