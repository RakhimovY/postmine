import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { API_KEY_PATTERN } from '@/lib/mcp/api-contract';
import { verifyApiKey } from '@/lib/mcp/api-keys';
import { runAsMcpKey } from '@/lib/mcp/call-context';
import { createMcpServer } from '@/lib/mcp/server';
import { getDefaultProject } from '@/lib/projects/resolve';
import { rateLimit, RATE_LIMITS } from '@/lib/rate-limit';
import { logError } from '@/lib/log';
import { siteOriginFor } from '@/lib/seo-alternates';

 
export const maxDuration = 300;

const NO_STORE = 'private, no-store';
 
const unauthorizedHeaders = (origin: string) => ({ 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"` });

function rpcError(status: number, code: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ jsonrpc: '2.0', error: { code, message }, id: null }, { status, headers: { 'Cache-Control': NO_STORE, ...headers } });
}

async function handle(request: Request): Promise<Response> {
  const origin = new URL(request.url).origin;
  const authorization = request.headers.get('authorization') ?? '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : '';
  if (!API_KEY_PATTERN.test(token)) return rpcError(401, -32001, 'unauthorized', unauthorizedHeaders(siteOriginFor(origin)));
  let key;
  try {
    key = await verifyApiKey(token);
  } catch (error) {
    logError('mcp', 'auth_failed', error);
    return rpcError(503, -32003, 'authentication_unavailable');
  }
  if (!key) return rpcError(401, -32001, 'unauthorized', unauthorizedHeaders(siteOriginFor(origin)));
  const limit = await rateLimit(RATE_LIMITS.mcpKey, `key:${key.id}`);
  if (!limit.success) return rpcError(429, -32029, 'rate_limited', { 'Retry-After': '60' });
  const project = await getDefaultProject(key.userId);
  const server = createMcpServer({
    keyId: key.id, userId: key.userId, projectId: project.projectId, scopes: key.scopes,
    origin: new URL(request.url).origin, authorization,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  // The verified key is in scope for this call only: the app routes that tools call accept the `pm_` bearer only here.
  const response = await runAsMcpKey({ token, userId: key.userId, scopes: key.scopes }, () => transport.handleRequest(request));
  response.headers.set('Cache-Control', NO_STORE);
  return response;
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
