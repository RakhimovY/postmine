import { isSelfHostOriginPair } from '@/lib/csp';

export const dynamic = 'force-dynamic';

/** The running web process can report configuration, never the visitor's X identity. */
export function GET() {
  const headers = { 'Cache-Control': 'no-store' };
  if (!isSelfHostOriginPair()) return new Response(null, { status: 404, headers });

  const configured = Boolean(process.env.X_CLIENT_ID?.trim() && process.env.X_CLIENT_SECRET?.trim());
  return Response.json({ configured }, { headers });
}
