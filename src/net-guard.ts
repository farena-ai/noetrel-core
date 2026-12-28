// Outbound HTTP guard and Private Local kill-switch.
// When privateLocal is enabled, ONLY literal loopback hosts (127.0.0.0/8, ::1, localhost) are
// permitted — checked strictly before any DNS resolution.
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

setDefaultAutoSelectFamilyAttemptTimeout(2500);

export class PrivateLocalError extends Error {
  readonly code = 'PRIVATE_LOCAL';
  readonly target: string;
  constructor(target: string) {
    super(`Blocked by Private Local mode: "${target}" is not a local loopback host.`);
    this.name = 'PrivateLocalError';
    this.target = target;
  }
}

export interface OutboundEntry {
  readonly at: string;
  readonly target: string;
  readonly host: string;
  readonly label: string;
  readonly blocked: boolean;
}

let privateLocalEnabled = false;
let customTransport: typeof fetch | undefined;
const outboundLog: OutboundEntry[] = [];

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (/^::ffff:127(?:\.\d{1,3}){3}$/.test(h)) return true;
  return false;
}

export function setPrivateLocal(on: boolean): void {
  privateLocalEnabled = on;
}

export function isPrivateLocal(): boolean {
  return privateLocalEnabled;
}

export function setNetTransport(fn?: typeof fetch): void {
  customTransport = fn;
}

export function recentOutbound(limit = 50): OutboundEntry[] {
  return outboundLog.slice(-limit);
}

export function checkOutboundUrl(rawUrl: string | URL, label = 'http'): URL {
  const url = typeof rawUrl === 'string' ? new URL(rawUrl) : rawUrl;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported outbound protocol: ${url.protocol}`);
  }
  const blocked = privateLocalEnabled && !isLoopbackHost(url.hostname);
  outboundLog.push({
    at: new Date().toISOString(),
    target: `${url.origin}${url.pathname}`,
    host: url.hostname,
    label,
    blocked,
  });
  if (outboundLog.length > 200) outboundLog.splice(0, outboundLog.length - 200);
  if (blocked) throw new PrivateLocalError(url.hostname);
  return url;
}

export async function netFetch(
  input: string | URL,
  init?: RequestInit & { label?: string },
): Promise<Response> {
  const label = init?.label ?? 'fetch';
  const url = checkOutboundUrl(input, label);
  const fetcher = customTransport ?? globalThis.fetch;
  return fetcher(url, init);
}
