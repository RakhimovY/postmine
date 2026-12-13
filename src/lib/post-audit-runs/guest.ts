


import { randomUUID } from 'crypto';

export const GUEST_OWNER_COOKIE = 'pm_pa_guest';
const GUEST_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/** A new opaque owner token: `pa_` + 32 hex chars. */
export function newGuestOwner(): string {
  return `pa_${randomUUID().replaceAll('-', '')}`;
}

/** Read the guest owner from the request's Cookie header, or null when absent. */
export function readGuestOwner(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === GUEST_OWNER_COOKIE) {
      const value = part.slice(eq + 1).trim();
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/**
 * Set-Cookie header value establishing the owner. `owner` must be the SAME value the
 * run was created with - callers only invoke this when the request carried no cookie.
 */
export function guestOwnerSetCookie(owner: string): string {
  const secure = process.env.VERCEL_ENV !== undefined ? '; Secure' : '';
  return `${GUEST_OWNER_COOKIE}=${owner}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${GUEST_COOKIE_MAX_AGE}${secure}`;
}

/** Append the owner cookie to a response (only when the request had none). */
export function withGuestCookie(response: Response, owner: string): Response {
  response.headers.append('set-cookie', guestOwnerSetCookie(owner));
  return response;
}
