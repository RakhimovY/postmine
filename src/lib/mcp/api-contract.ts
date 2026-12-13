

import { createHash, randomBytes } from 'node:crypto';

export type ApiKeyScope = 'read' | 'read_write';
/** `read` is allowed by every key; `write` needs `read_write`. */
export type McpRouteScope = 'read' | 'write';

export interface McpApiRoute {
  method: 'GET' | 'POST' | 'PATCH';
  /** Literal path; a `:name` segment matches any one non-empty segment. */
  path: string;
  scope: McpRouteScope;
}

export const MCP_API_ROUTES: readonly McpApiRoute[] = [
  { method: 'GET', path: '/api/credits/snapshot', scope: 'read' },
  { method: 'GET', path: '/api/billing/snapshot', scope: 'read' },
  { method: 'GET', path: '/api/polar/history', scope: 'read' },
  // /api/context carries the products block; /api/products is not listed: its GET can refresh a product site (paid reads).
  { method: 'GET', path: '/api/context', scope: 'read' },
  { method: 'GET', path: '/api/feeds/reply/settings', scope: 'read' },
  { method: 'GET', path: '/api/composer/drafts', scope: 'read' },
  { method: 'GET', path: '/api/composer/slots/next', scope: 'read' },
  { method: 'GET', path: '/api/composer/slots/free', scope: 'read' },
  { method: 'GET', path: '/api/queue/schedule', scope: 'read' },
  { method: 'GET', path: '/api/post-studio/writers', scope: 'read' },
  { method: 'GET', path: '/api/post-studio/posts', scope: 'read' },
  { method: 'GET', path: '/api/post-studio/runs/:id', scope: 'read' },
  { method: 'GET', path: '/api/feeds', scope: 'read' },
  { method: 'GET', path: '/api/replies', scope: 'read' },
  { method: 'GET', path: '/api/x-analytics/overview', scope: 'read' },
  { method: 'GET', path: '/api/x-analytics/series', scope: 'read' },
  { method: 'GET', path: '/api/x-analytics/posts', scope: 'read' },
   
  { method: 'POST', path: '/api/post-studio/writers', scope: 'write' },
  { method: 'PATCH', path: '/api/post-studio/writers/:id', scope: 'write' },
  { method: 'POST', path: '/api/post-studio/writers/:id/run', scope: 'write' },
  { method: 'POST', path: '/api/post-studio/daily/ensure', scope: 'write' },
  { method: 'PATCH', path: '/api/post-studio/posts/:postId', scope: 'write' },
   
  // style guide read is listed for the preview's current values; products are read from the table, not this route.
  { method: 'GET', path: '/api/context/style-guide', scope: 'read' },
  { method: 'PATCH', path: '/api/context/style-guide', scope: 'write' },
  { method: 'PATCH', path: '/api/projects/profile', scope: 'write' },
  { method: 'POST', path: '/api/context/interests', scope: 'write' },
  { method: 'POST', path: '/api/context/creators', scope: 'write' },
  { method: 'POST', path: '/api/products', scope: 'write' },
  { method: 'PATCH', path: '/api/products/:id', scope: 'write' },
   
  // so they need a read-write key and count toward the same per-user limits as the website.
  { method: 'POST', path: '/api/feeds/discover', scope: 'write' },
  { method: 'POST', path: '/api/feeds/people', scope: 'write' },
  { method: 'POST', path: '/api/replies/sync', scope: 'write' },
];

/** The allowlisted route for this method and path, or null. A `pm_` key reaches only these. */
export function mcpRouteFor(method: string, pathname: string, routes: readonly McpApiRoute[] = MCP_API_ROUTES): McpApiRoute | null {
  const segments = pathname.split('/');
  for (const route of routes) {
    if (route.method !== method) continue;
    const pattern = route.path.split('/');
    if (pattern.length !== segments.length) continue;
    const matches = pattern.every((part, index) =>
      part.startsWith(':') ? segments[index] !== '' : part === segments[index]);
    if (matches) return route;
  }
  return null;
}

/** `read_write` implies `read`; `read` never grants a write. */
export function keyAllows(scopes: ApiKeyScope, required: McpRouteScope): boolean {
  return required === 'read' || scopes === 'read_write';
}

/**
 * The one access decision for an in-process MCP call: the route must be listed for this method and path, and the key's
 * scope must cover the route's scope. `routes` defaults to the real allowlist; tests pass their own to prove the
 * write-scope refusal before any write tool exists.
 */
export function mcpRouteAccess(input: {
  method: string;
  pathname: string;
  scopes: ApiKeyScope;
  routes?: readonly McpApiRoute[];
}): { route: McpApiRoute } | { refusal: 'not_listed' | 'insufficient_scope' } {
  const route = mcpRouteFor(input.method, input.pathname, input.routes);
  if (!route) return { refusal: 'not_listed' };
  if (!keyAllows(input.scopes, route.scope)) return { refusal: 'insufficient_scope' };
  return { route };
}

export const API_KEY_PATTERN = /^pm_[A-Za-z0-9_-]{32,}$/;

/** A plaintext key is `pm_` plus 43 base64url characters (32 random bytes). It is returned once and never stored. */
export function generateApiKey(): string {
  return `pm_${randomBytes(32).toString('base64url')}`;
}

/** sha256 hex: the only form stored. */
export function hashApiKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The non-secret display form: `pm_` plus 8 characters. */
export function apiKeyPrefix(token: string): string {
  return token.slice(0, 11);
}
