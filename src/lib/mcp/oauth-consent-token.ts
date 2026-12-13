

import { createHmac, timingSafeEqual } from 'node:crypto';
import { OAUTH_SCOPES } from './oauth-contract';

export const CONSENT_TOKEN_TTL_MS = 10 * 60_000;
const SUBKEY_LABEL = 'postmine-oauth-consent-csrf-v1';

/**
 * The authorization fields the consent form posts back. The scope is not bound: the user picks it on the page, and the
 * token binds the scope options instead, so a posted scope outside them is refused by the route.
 */
const BOUND_FIELDS = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'resource', 'state'] as const;

/** The signing subkey: a labelled HMAC of the server key, so the encryption key itself never signs. */
const subkey = (key: Buffer): Buffer => createHmac('sha256', key).update(SUBKEY_LABEL).digest();

function mac(key: Buffer, userId: string, fields: Record<string, unknown>, exp: number): string {
  const values = BOUND_FIELDS.map((name) => (typeof fields[name] === 'string' ? fields[name] : null));
  return createHmac('sha256', subkey(key)).update(JSON.stringify([userId, exp, values, OAUTH_SCOPES])).digest('base64url');
}

/** Seals the token the consent page renders: `<exp epoch ms>.<mac>`. */
export function sealConsentToken(userId: string, fields: Record<string, unknown>, key: Buffer, now: number): string {
  const exp = now + CONSENT_TOKEN_TTL_MS;
  return `${exp}.${mac(key, userId, fields, exp)}`;
}

/** True only for an unexpired token sealed for this user over exactly these posted fields. */
export function consentTokenValid(token: unknown, userId: string, fields: Record<string, unknown>, key: Buffer, now: number): boolean {
  if (typeof token !== 'string') return false;
  const [expText, signature, extra] = token.split('.');
  if (extra !== undefined || !expText || !signature || !/^\d+$/.test(expText)) return false;
  const exp = Number(expText);
  if (exp <= now) return false;
  const expected = Buffer.from(mac(key, userId, fields, exp));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
