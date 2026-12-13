

import { createHmac, timingSafeEqual } from 'node:crypto';

export const CONFIRM_TOKEN_TTL_MS = 10 * 60_000;
/**
 * The longest token a confirm tool accepts. A 50-post schedule token is about 12.5k characters at its largest valid
 * field sizes (see the worst-case test), so this bound admits every token the preview can issue.
 */
export const CONFIRM_TOKEN_MAX_LENGTH = 16_384;
const PREFIX = 'pmq1';
const CONFIRM_KINDS: readonly ConfirmClaims['kind'][] = ['schedule', 'queue_slots', 'context', 'draft', 'unschedule', 'action'];
const SUBKEY_LABEL = 'postmine-mcp-queue-confirm-v1';

/** What the token binds. `kind` keeps a schedule token from confirming a queue-slots change, and the reverse. */
export interface ConfirmClaims {
  kind: 'schedule' | 'queue_slots' | 'context' | 'draft' | 'unschedule' | 'action';
  userId: string;
   
  keyId: string | null;
  /** Epoch milliseconds. */
  exp: number;
  body: Record<string, unknown>;
}

export type OpenedToken = { ok: true; claims: ConfirmClaims } | { ok: false; reason: 'invalid' | 'expired' };

/** The signing subkey: a labelled HMAC of the server key, so the encryption key itself never signs. */
function subkey(key: Buffer): Buffer {
  return createHmac('sha256', key).update(SUBKEY_LABEL).digest();
}

function sign(body: string, key: Buffer): string {
  return createHmac('sha256', subkey(key)).update(body).digest('base64url');
}

export function sealConfirmToken(claims: ConfirmClaims, key: Buffer): string {
  const body = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  return `${PREFIX}.${body}.${sign(body, key)}`;
}

function isClaims(value: unknown): value is ConfirmClaims {
  if (typeof value !== 'object' || value === null) return false;
  const claims = value as Record<string, unknown>;
  return CONFIRM_KINDS.includes(claims.kind as ConfirmClaims['kind'])
    && typeof claims.userId === 'string' && (typeof claims.keyId === 'string' || claims.keyId === null)
    && typeof claims.exp === 'number' && Number.isFinite(claims.exp)
    && typeof claims.body === 'object' && claims.body !== null;
}

/** Signature first, then the claims, then the expiry. A wrong key, a changed byte or a malformed token is `invalid`. */
export function openConfirmToken(token: string, key: Buffer, now: number): OpenedToken {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { ok: false, reason: 'invalid' };
  const [, body, signature] = parts as [string, string, string];
  const expected = Buffer.from(sign(body, key));
  const given = Buffer.from(signature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' };
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!isClaims(claims)) return { ok: false, reason: 'invalid' };
  if (claims.exp <= now) return { ok: false, reason: 'expired' };
  return { ok: true, claims };
}
