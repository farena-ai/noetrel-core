// AES-256-GCM encrypted secrets vault (API keys, tokens, channel credentials).
// Uses a per-install 32-byte master key stored at <dataDir>/master.key (mode 0600)
// or supplied via NOETREL_CORE_MASTER_KEY (base64). Never writes plaintext secrets to disk.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './fs-util.ts';

const VAULT_FILE = 'secrets.enc';
const KEY_FILE = 'master.key';
const HEADER = Buffer.from('NCOREVLT1');

export class CoreVault {
  readonly #dir: string;
  readonly #key: Buffer;
  #data: Record<string, string>;

  constructor(dataDir: string, masterKeyEnv?: string) {
    this.#dir = dataDir;
    this.#key = CoreVault.#loadKey(dataDir, masterKeyEnv);
    this.#data = this.#read();
  }

  static #loadKey(dir: string, env?: string): Buffer {
    if (env) {
      const k = Buffer.from(env, 'base64');
      if (k.length !== 32) throw new Error('NOETREL_CORE_MASTER_KEY must be 32 bytes, base64-encoded.');
      return k;
    }
    const keyPath = join(dir, KEY_FILE);
    if (existsSync(keyPath)) {
      const k = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64');
      if (k.length !== 32) throw new Error(`Invalid 32-byte base64 key in ${keyPath}`);
      return k;
    }
    const k = randomBytes(32);
    writeFileAtomic(keyPath, k.toString('base64') + '\n', 0o600);
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      /* Windows ACL fallback */
    }
    return k;
  }

  #read(): Record<string, string> {
    const filePath = join(this.#dir, VAULT_FILE);
    if (!existsSync(filePath)) return {};
    const buf = readFileSync(filePath);
    if (buf.length < HEADER.length + 28 || !buf.subarray(0, HEADER.length).equals(HEADER)) {
      throw new Error('Corrupt or unrecognized Noetrel Core vault file.');
    }
    const body = buf.subarray(HEADER.length);
    const iv = body.subarray(0, 12);
    const tag = body.subarray(12, 28);
    const enc = body.subarray(28);
    const decipher = createDecipheriv('aes-256-gcm', this.#key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, string>;
  }

  #write(): void {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(this.#data), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    writeFileAtomic(join(this.#dir, VAULT_FILE), Buffer.concat([HEADER, iv, tag, enc]), 0o600);
  }

  get(name: string): string | undefined {
    return this.#data[name];
  }

  has(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.#data, name);
  }

  set(name: string, value: string): void {
    const clean = name.trim();
    if (!clean || clean.length > 160) throw new Error('Invalid secret name.');
    this.#data[clean] = value;
    this.#write();
  }

  delete(name: string): boolean {
    if (!this.has(name)) return false;
    delete this.#data[name];
    this.#write();
    return true;
  }

  listNames(): string[] {
    return Object.keys(this.#data).sort();
  }

  secretValues(): string[] {
    return Object.values(this.#data).filter((v) => v.length >= 6);
  }
}

/**
 * Redacts known secret values and standard API-key patterns before text enters logs or model context.
 */
export function redactSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  for (const s of knownSecrets) {
    if (s.length >= 6 && out.includes(s)) out = out.split(s).join('[REDACTED]');
  }
  out = out
    .replace(/\b(sk-(?:proj-|ant-oat01-)?[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_KEY]')
    .replace(/\b(xai-[A-Za-z0-9]{16,})\b/g, '[REDACTED_KEY]')
    .replace(/\b((?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{16,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\b(AIza[0-9A-Za-z_-]{30,})\b/g, '[REDACTED_KEY]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  return out;
}
