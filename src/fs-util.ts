// Atomic file writes and workspace path confinement helpers.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export function writeFileAtomic(filePath: string, data: string | Buffer, mode?: number): void {
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmp, data, mode !== undefined ? { mode } : undefined);
    if (mode !== undefined) {
      try {
        chmodSync(tmp, mode);
      } catch {
        /* best effort on Windows */
      }
    }
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Resolves a candidate path inside a root directory and refuses path traversal or escape.
 */
export function resolveInside(rootDir: string, candidate: string): string {
  const root = resolve(rootDir);
  const full = resolve(root, candidate);
  const rel = relative(root, full);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes workspace root: ${candidate}`);
  }
  return full;
}

/**
 * Verifies realpath containment when the target exists (protects against symlink escapes).
 */
export function assertRealInside(rootDir: string, targetPath: string): string {
  const realRoot = realpathSync(resolve(rootDir));
  const realTarget = realpathSync(resolve(targetPath));
  const rel = relative(realRoot, realTarget);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Resolved symlink escapes workspace root: ${targetPath}`);
  }
  return realTarget;
}
