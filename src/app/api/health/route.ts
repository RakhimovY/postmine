


// Never prerender: `ts` must be the live request-time instant, and the probe must
// hit real request handling. Route handlers are uncached by default, but this makes
// the intent explicit and survives any future Cache Components enablement.
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

export function GET(): Response {
  return Response.json({ ok: true, ts: new Date().toISOString() }, { headers: NO_STORE });
}

export function HEAD(): Response {
  return new Response(null, { status: 200, headers: NO_STORE });
}
