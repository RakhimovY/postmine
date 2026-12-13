


import 'server-only';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

// 10/8, 172.16/12, 192.168/16, 127/8, 169.254/16 (link-local + cloud metadata), 0/8.
const PRIVATE_IPV4_RE =
  /^(10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|127\.\d+\.\d+\.\d+|169\.254\.\d+\.\d+|0\.\d+\.\d+\.\d+)$/;
const ULA_IPV6_RE = /^f[cd][0-9a-f]{2}:/i; // fc00::/7 unique-local
const LINKLOCAL_IPV6_RE = /^fe[89ab][0-9a-f]:/i; // fe80::/10 link-local

const MAX_REDIRECTS = 5;

export class SsrfBlockedError extends Error {
  constructor(url: string) {
    super(`SSRF-blocked URL: ${url}`);
    this.name = 'SsrfBlockedError';
  }
}

/** True if a BARE IP literal (no brackets) is private/loopback/link-local/reserved. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return PRIVATE_IPV4_RE.test(ip);
  if (v === 6) {
    const low = ip.toLowerCase();
    if (low === '::1' || ULA_IPV6_RE.test(low) || LINKLOCAL_IPV6_RE.test(low)) return true;
    // IPv4-mapped IPv6 -> check the embedded v4. Node normalises ::ffff:127.0.0.1 to the
    // hex form ::ffff:7f00:1, so accept both the dotted and the two-hex-group spellings.
    if (low.startsWith('::ffff:')) {
      const rest = low.slice(7);
      let dotted: string | null = /^\d{1,3}(\.\d{1,3}){3}$/.test(rest) ? rest : null;
      const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
      if (!dotted && hex) {
        const hi = parseInt(hex[1], 16);
        const lo = parseInt(hex[2], 16);
        dotted = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      }
      if (dotted) return PRIVATE_IPV4_RE.test(dotted);
    }
    return false;
  }
  return false;
}

/**
 * SYNC literal guard: http(s) only, not localhost/*.local, not a literal private/
 * loopback/link-local/ULA/reserved IP. A hostname passes here (DNS handled separately).
 */
export function assertPublicUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  // URL.hostname keeps the brackets for IPv6, e.g. "[::1]" - strip them before matching.
  const bareHost = host.startsWith('[') ? host.slice(1, -1) : host;
  if (isIP(bareHost)) return !isPrivateAddress(bareHost);
  return true;
}

/**
 * The sync guard PLUS DNS-rebind hardening: resolve a hostname and reject if ANY
 * resolved address is private. A literal public IP needs no lookup; an unresolvable
 * host is treated as blocked (the real fetch would fail anyway).
 */
export async function assertPublicUrlResolved(raw: string): Promise<boolean> {
  if (!assertPublicUrl(raw)) return false;
  const host = new URL(raw).hostname.toLowerCase();
  const bareHost = host.startsWith('[') ? host.slice(1, -1) : host;
  if (isIP(bareHost)) return true; // already validated as a public literal
  try {
    const records = await lookup(bareHost, { all: true });
    return records.length > 0 && records.every((r) => !isPrivateAddress(r.address));
  } catch {
    return false;
  }
}

/**
 * Fetch a user-supplied url with SSRF protection: validate (resolved) before the first
 * request and re-validate the target of every 3xx redirect (redirect:'manual'), so a
 * redirect can never reach an internal address. Throws SsrfBlockedError on a blocked
 * URL/hop or too many redirects; the caller's try/catch turns that into a graceful
 * "unavailable", exactly like a normal fetch failure.
 */
export async function safeFetch(rawUrl: string, init: RequestInit = {}): Promise<Response> {
  let url = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!(await assertPublicUrlResolved(url))) throw new SsrfBlockedError(url);
    const res = await fetch(url, { ...init, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) return res;
      url = new URL(location, url).toString();
      continue;
    }
    return res;
  }
  throw new SsrfBlockedError(`too many redirects: ${rawUrl}`);
}
