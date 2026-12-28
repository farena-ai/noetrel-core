// Noetrel Core runtime configuration & strict side-by-side isolation fence.
// Reads ONLY NOETREL_CORE_* environment variables so running alongside Noetrel (SARA_* / NOETREL_*)
// can never collide on port, data directory, master key, cookies, or runtime mode.
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeFileAtomic } from './fs-util.ts';

export const CORE_BRAND = 'Noetrel Core';
export const CORE_VERSION = '1.0.0';
export const DEFAULT_CORE_PORT = 7880;
export const DEFAULT_CORE_HOST = '127.0.0.1';
export const CORE_SESSION_COOKIE = 'noetrel_core_session';
export const CORE_ROOT_MARKER = '.noetrel-core-root';

export type CoreMode = 'workstation' | 'team';

export interface CoreConfig {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly mode: CoreMode;
  readonly origin?: string;
  readonly masterKeyEnv?: string;
  readonly privateLocal: boolean;
  readonly workspacesDir: string;
}

const FOREIGN_MARKERS = ['sara.db', 'companions', '.business-profile', 'persona.json'] as const;

export function loadCoreConfig(env: NodeJS.ProcessEnv = process.env): CoreConfig {
  const host = (env.NOETREL_CORE_HOST ?? DEFAULT_CORE_HOST).trim() || DEFAULT_CORE_HOST;
  const rawPort = env.NOETREL_CORE_PORT?.trim();
  const port = rawPort ? Number(rawPort) : DEFAULT_CORE_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid NOETREL_CORE_PORT: ${rawPort}`);
  }
  const dataDir = resolve(
    (env.NOETREL_CORE_DATA ?? '').trim() || join(homedir(), '.noetrel-core'),
  );
  const rawMode = (env.NOETREL_CORE_MODE ?? 'workstation').trim().toLowerCase();
  if (rawMode !== 'workstation' && rawMode !== 'team') {
    throw new Error(`Invalid NOETREL_CORE_MODE: ${rawMode}. Expected "workstation" or "team".`);
  }
  const origin = env.NOETREL_CORE_ORIGIN?.trim() || undefined;
  const masterKeyEnv = env.NOETREL_CORE_MASTER_KEY?.trim() || undefined;
  const privateLocal = env.NOETREL_CORE_PRIVATE_LOCAL === '1' || env.NOETREL_CORE_PRIVATE_LOCAL === 'true';
  const workspacesDir = resolve(
    (env.NOETREL_CORE_WORKSPACES ?? '').trim() || join(dataDir, 'workspaces'),
  );

  return {
    host,
    port,
    dataDir,
    mode: rawMode,
    origin,
    masterKeyEnv,
    privateLocal,
    workspacesDir,
  };
}

/**
 * Ensures the target directory is a dedicated Noetrel Core data root and refuses to open
 * any Noetrel personal or legacy business data root.
 */
export function assertCoreDataRoot(dataDir: string): void {
  const root = resolve(dataDir);
  if (existsSync(root)) {
    const st = statSync(root);
    if (!st.isDirectory()) {
      throw new Error(`Noetrel Core data path is not a directory: ${root}`);
    }
    for (const marker of FOREIGN_MARKERS) {
      if (existsSync(join(root, marker))) {
        throw new Error(
          `Refusing to open foreign Noetrel data root (${marker} detected in ${root}). ` +
            'Use a dedicated NOETREL_CORE_DATA directory so Noetrel and Noetrel Core stay isolated.',
        );
      }
    }
  } else {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  }

  const markerPath = join(root, CORE_ROOT_MARKER);
  if (existsSync(markerPath)) {
    let parsed: { product?: unknown; schema?: unknown };
    try {
      parsed = JSON.parse(readFileSync(markerPath, 'utf8')) as { product?: unknown; schema?: unknown };
    } catch {
      throw new Error(`Corrupt Noetrel Core root marker at ${markerPath}`);
    }
    if (parsed.product !== 'noetrel-core') {
      throw new Error(`Unexpected root marker product at ${markerPath}`);
    }
  } else {
    writeFileAtomic(
      markerPath,
      JSON.stringify(
        {
          product: 'noetrel-core',
          schema: 1,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + '\n',
      0o600,
    );
  }
}
