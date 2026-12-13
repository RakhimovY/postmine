import { siteOriginFor } from '@/lib/seo-alternates';
import { authorizationServerMetadata } from '@/lib/mcp/oauth-contract';

 
export function GET(request: Request): Response {
  return Response.json(authorizationServerMetadata(siteOriginFor(new URL(request.url).origin)), { headers: { 'Cache-Control': 'public, max-age=3600' } });
}
