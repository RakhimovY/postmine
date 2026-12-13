/** Shared by the client store and the server routes: limits, the wire shape and the site URL rules. */

export const PRODUCT_LIMIT = 5;
export const TEXT_LIMITS = { description: 1000, audience: 600, problem: 600 } as const;
/** Recent updates, counted in characters: the 7-day window or the 3 latest (read-site formatUpdates). */
export const UPDATES_CHAR_LIMIT = 5000;
/** Visible rows of the updates textarea (not a server cap). */
export const UPDATE_LIMIT = 5;

export type ReadStatus = 'reading' | 'ready' | 'failed';

/** One product as the API returns it (camelCase of the `products` row). */
export interface Product {
  id: string;
  url: string;
  host: string;
  main: boolean;
  name: string | null;
  subtitle: string | null;
  logoUrl: string | null;
  description: string | null;
  audience: string | null;
  problem: string | null;
   
  feedKeywords: string[];
  /** Lines "Mon D - text", newest first. */
  updates: string | null;
  alwaysLink: boolean;
  readStatus: ReadStatus;
}

export interface ProductSite { url: string; host: string; }

const SITE = /^(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(\/\S*)?$/i;

/** `example.com`, `www.example.com`, `http(s)://` forms, a path, trailing slashes: normalized to `https://host/path`. Anything else is null. */
export function normalizeProductUrl(raw: string): ProductSite | null {
  const match = SITE.exec(raw.trim());
  if (!match) return null;
  const host = match[1].toLowerCase();
  const path = (match[2] ?? '').replace(/\/+$/, '');
  return { url: `https://${host}${path}`, host: host.replace(/^www\./, '') };
}
