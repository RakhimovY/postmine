/** Public wire policy shared by the server and the extension custodian: routes only. The extension identity is a build input (extension/build-config.mjs); the server keeps no extension-id pin. Never an arbitrary proxy. */

export const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const routes: Readonly<Record<string, readonly string[]>> = {
  '/api/composer': ['GET'],
  '/api/composer/drafts': ['GET', 'POST'],
  '/api/composer/drafts/reschedule': ['POST'],
  '/api/composer/slots/next': ['GET'],
  '/api/composer/slots/free': ['GET'],
  '/api/queue/slots': ['GET'],
  '/api/credits/snapshot': ['GET'],
  '/api/credits/notices': ['GET'],
  '/api/home': ['GET'],
  '/api/home/enter': ['POST'],
  '/api/home/prepare': ['POST'],
  '/api/queue/schedule': ['GET', 'PUT'],
  '/api/queue/activity': ['GET'],
  '/api/onboarding': ['GET'],
  '/api/products': ['GET', 'POST'],
  '/api/feeds/reply/generate': ['POST'],
  '/api/feeds/reply/improve': ['POST'],
  '/api/composer/rewrite': ['POST'],
  '/api/dictation/session': ['POST'],
  '/api/dictation/complete': ['POST'],
  '/api/composer/ai-detection': ['POST'],
  '/api/composer/images': ['POST'],
  '/api/composer/link': ['POST'],
  '/api/composer/post/manual-save': ['POST'],
  '/api/composer/publish/preview': ['POST'],
  '/api/composer/publish': ['POST'],
  '/api/composer/conversations': ['POST', 'PATCH'],
  '/api/engage/consent': ['GET', 'POST'],
  '/api/post-studio/posts': ['GET'],
  '/api/post-studio/daily/ensure': ['POST'],
  '/api/post-studio/runs': ['GET'],
  '/api/post-studio/writers': ['GET', 'POST'],
  '/api/post-studio/keywords': ['GET'],
  '/api/post-studio/keywords/suggest': ['POST'],
  '/api/x-analytics/state': ['GET'],
  '/api/x-analytics/overview': ['GET'],
  '/api/x-analytics/series': ['GET'],
  '/api/x-analytics/posts': ['GET'],
  '/api/x-analytics/home': ['GET'],
  '/api/x-analytics/export': ['GET'],
  '/api/x-analytics/csv/import': ['POST'],
  '/api/x-analytics/csv/undo': ['POST'],
  '/api/context': ['GET'],
  '/api/context/interests': ['POST'],
  '/api/context/creators': ['POST'],
  '/api/context/about-me': ['POST'],
  '/api/context/style-guide': ['GET', 'POST', 'PATCH'],
  '/api/projects': ['GET'],
  '/api/projects/profile': ['PATCH'],
  '/api/feeds/reply/settings': ['GET', 'PATCH'],
  '/api/feeds': ['GET', 'POST'],
  '/api/feeds/discover': ['POST'],
  '/api/feeds/people': ['POST'],
  '/api/feeds/post': ['POST'],
  '/api/credits/missions': ['GET'],
  '/api/billing/snapshot': ['GET'],
  '/api/connections': ['GET'],
  '/api/polar/history': ['GET'],
  '/api/checkout': ['POST'],
  '/api/checkout/change': ['POST'],
  '/api/checkout/topup': ['POST'],
  '/api/checkout/promo-code': ['POST'],
  '/api/replies': ['GET'],
  '/api/replies/sync': ['GET', 'POST'],
  '/api/replies/identity': ['POST'],
  '/api/replies/dismiss': ['POST'],
  '/api/replies/eligibility': ['POST'],
  '/api/replies/send': ['POST'],
  '/api/replies/skips': ['POST', 'DELETE'],
  '/api/replies/timing': ['POST'],
  '/api/link-preview': ['GET'],
  '/api/replies/account': ['GET'],
  '/api/feeds/reply/gif': ['POST'],
  '/api/feeds/reply/delivered': ['POST'],
  '/api/feeds/reply/prepared': ['POST'],
  '/api/chat/turn': ['POST'],
  '/api/chat/turn/stop': ['POST'],
  '/api/chat/confirm': ['POST'],
  '/api/chat/attachments': ['POST'],
  '/api/chat/threads': ['GET'],
};
const draftActions: Readonly<Record<string, true>> = {
  'schedule/preview': true, schedule: true, unschedule: true,
  'publish/preview': true, publish: true, 'publish/retry': true,
};

export function isExtensionApiRequest(method: string, pathname: string): boolean {
  if (routes[pathname]?.includes(method)) return true;
  const home = /^\/api\/home\/(cards|drafts)\/([^/]+)$/.exec(pathname);
  if (home) return CANONICAL_UUID.test(home[2]) && (home[1] === 'cards' ? method === 'PATCH' : method === 'GET' || method === 'PATCH');
  const match = /^\/api\/composer\/drafts\/([^/]+)(?:\/(.+))?$/.exec(pathname);
  const product = /^\/api\/products\/([^/]+)(\/refresh)?$/.exec(pathname);
  if (product && CANONICAL_UUID.test(product[1])) return product[2] ? method === 'POST' : method === 'PATCH' || method === 'DELETE';
  const studioPost = /^\/api\/post-studio\/posts\/([^/]+)$/.exec(pathname);
  if (studioPost) return method === 'PATCH' && CANONICAL_UUID.test(studioPost[1]);
  const studioRun = /^\/api\/post-studio\/runs\/([^/]+)$/.exec(pathname);
  if (studioRun) return method === 'GET' && CANONICAL_UUID.test(studioRun[1]);
  const studioWriter = /^\/api\/post-studio\/writers\/([^/]+)(\/run)?$/.exec(pathname);
  if (studioWriter) return CANONICAL_UUID.test(studioWriter[1]) && (studioWriter[2] ? method === 'POST' : method === 'PATCH' || method === 'DELETE');
  const chatThread = /^\/api\/chat\/threads\/([^/]+)$/.exec(pathname);
  if (chatThread) return CANONICAL_UUID.test(chatThread[1]) && (method === 'GET' || method === 'DELETE');
  const feed = /^\/api\/feeds\/([^/]+)$/.exec(pathname);
  if (feed) return CANONICAL_UUID.test(feed[1]) && (method === 'PATCH' || method === 'DELETE');
  if (!match || !CANONICAL_UUID.test(match[1])) return false;
  return match[2] ? method === 'POST' && draftActions[match[2]] === true : method === 'GET' || method === 'PATCH' || method === 'DELETE';
}

/** Reject normalization tricks rather than silently changing the caller's destination. */
export function extensionApiUrl(path: string, origin: string, method: string): URL | null {
  if (!path.startsWith('/api/') || path.includes('\\') || path.includes('#')) return null;
  const url = new URL(path, origin);
  const query = path.indexOf('?');
  if (url.origin !== origin || (query < 0 ? path : path.slice(0, query)) !== url.pathname || !isExtensionApiRequest(method, url.pathname)) return null;
  return url;
}
