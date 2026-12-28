// Workstation-first operator authentication + Bearer API tokens + rate limiting.
// Uses isolated `noetrel_core_session` cookies so sessions never collide with Noetrel.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { CORE_SESSION_COOKIE } from './config.ts';
import type { CoreVault } from './vault.ts';

const TOKEN_SECRET_KEY = 'auth:operator-token-hash';
const API_KEYS_SECRET_KEY = 'auth:api-keys';

export interface AuthPrincipal {
  readonly id: string;
  readonly name: string;
  readonly role: 'operator' | 'admin' | 'engineer' | 'viewer';
  readonly via: 'cookie' | 'bearer' | 'setup';
}

export interface ApiKeyMeta {
  readonly id: string;
  readonly label: string;
  readonly role: AuthPrincipal['role'];
  readonly createdAt: string;
  readonly hash: string;
}

interface SessionRecord {
  readonly token: string;
  readonly principal: AuthPrincipal;
  readonly expiresAt: number;
}

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

export function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export class CoreAuth {
  readonly #vault: CoreVault;
  readonly #sessions = new Map<string, SessionRecord>();
  readonly #attempts = new Map<string, { count: number; resetAt: number }>();
  #bootstrapToken?: string;

  constructor(vault: CoreVault) {
    this.#vault = vault;
    if (!this.#vault.has(TOKEN_SECRET_KEY)) {
      const fresh = `ncore_${randomBytes(24).toString('base64url')}`;
      this.#vault.set(TOKEN_SECRET_KEY, sha256Hex(fresh));
      this.#bootstrapToken = fresh;
    }
  }

  /** Returns the newly minted operator token on first boot (or after reset). */
  consumeBootstrapToken(): string | undefined {
    const tok = this.#bootstrapToken;
    this.#bootstrapToken = undefined;
    return tok;
  }

  peekBootstrapToken(): string | undefined {
    return this.#bootstrapToken;
  }

  resetOperatorToken(): string {
    const fresh = `ncore_${randomBytes(24).toString('base64url')}`;
    this.#vault.set(TOKEN_SECRET_KEY, sha256Hex(fresh));
    this.#sessions.clear();
    this.#bootstrapToken = fresh;
    return fresh;
  }

  #checkRateLimit(ip: string): boolean {
    const now = Date.now();
    const rec = this.#attempts.get(ip);
    if (!rec || now >= rec.resetAt) {
      this.#attempts.set(ip, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    rec.count++;
    return rec.count <= 25;
  }

  verifyToken(token: string, ip = '127.0.0.1'): AuthPrincipal | undefined {
    if (!this.#checkRateLimit(ip)) return undefined;
    const clean = token.trim();
    if (!clean) return undefined;
    const hash = sha256Hex(clean);
    const stored = this.#vault.get(TOKEN_SECRET_KEY);
    if (stored && safeEqualHex(hash, stored)) {
      return { id: 'operator', name: 'Operator', role: 'operator', via: 'bearer' };
    }
    for (const k of this.#loadApiKeys()) {
      if (safeEqualHex(hash, k.hash)) {
        return { id: `key:${k.id}`, name: k.label, role: k.role, via: 'bearer' };
      }
    }
    return undefined;
  }

  createSession(principal: AuthPrincipal, res: ServerResponse, secure = false): string {
    const token = randomBytes(32).toString('base64url');
    this.#sessions.set(token, {
      token,
      principal: { ...principal, via: 'cookie' },
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
    const cookie = `${CORE_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? '; Secure' : ''}`;
    res.setHeader('Set-Cookie', cookie);
    return token;
  }

  clearSession(req: IncomingMessage, res: ServerResponse): void {
    const cookies = parseCookies(req.headers.cookie);
    const tok = cookies[CORE_SESSION_COOKIE];
    if (tok) this.#sessions.delete(tok);
    res.setHeader('Set-Cookie', `${CORE_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  }

  authenticate(req: IncomingMessage): AuthPrincipal | undefined {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      const raw = authHeader.slice(7).trim();
      const ip = req.socket.remoteAddress ?? '127.0.0.1';
      return this.verifyToken(raw, ip);
    }
    const apiKeyHeader = req.headers['x-noetrel-core-token'];
    if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim()) {
      const ip = req.socket.remoteAddress ?? '127.0.0.1';
      return this.verifyToken(apiKeyHeader, ip);
    }
    const cookies = parseCookies(req.headers.cookie);
    const sessionTok = cookies[CORE_SESSION_COOKIE];
    if (!sessionTok) return undefined;
    const rec = this.#sessions.get(sessionTok);
    if (!rec) return undefined;
    if (Date.now() > rec.expiresAt) {
      this.#sessions.delete(sessionTok);
      return undefined;
    }
    return rec.principal;
  }

  #loadApiKeys(): ApiKeyMeta[] {
    const raw = this.#vault.get(API_KEYS_SECRET_KEY);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as ApiKeyMeta[]) : [];
    } catch {
      return [];
    }
  }

  #saveApiKeys(keys: ApiKeyMeta[]): void {
    this.#vault.set(API_KEYS_SECRET_KEY, JSON.stringify(keys));
  }

  mintApiKey(label: string, role: AuthPrincipal['role'] = 'engineer'): { id: string; token: string; label: string; role: AuthPrincipal['role']; createdAt: string } {
    const id = randomBytes(6).toString('hex');
    const token = `ncore_key_${randomBytes(24).toString('base64url')}`;
    const createdAt = new Date().toISOString();
    const keys = this.#loadApiKeys();
    keys.push({ id, label: label.trim() || 'API Token', role, createdAt, hash: sha256Hex(token) });
    this.#saveApiKeys(keys);
    return { id, token, label: label.trim() || 'API Token', role, createdAt };
  }

  listApiKeys(): Omit<ApiKeyMeta, 'hash'>[] {
    return this.#loadApiKeys().map(({ id, label, role, createdAt }) => ({ id, label, role, createdAt }));
  }

  revokeApiKey(id: string): boolean {
    const keys = this.#loadApiKeys();
    const next = keys.filter((k) => k.id !== id);
    if (next.length === keys.length) return false;
    this.#saveApiKeys(next);
    return true;
  }
}
