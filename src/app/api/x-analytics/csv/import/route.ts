


import { applyCsv } from '@/lib/x-analytics/csv-import';

import { csvRequest } from '../scope';

export async function POST(request: Request): Promise<Response> {
  const scoped = await csvRequest(request);
  if (scoped instanceof Response) return scoped;
  if (typeof scoped.body.csv !== 'string') return Response.json({ error: 'invalid_body' }, { status: 400 });
  const result = await applyCsv(scoped.account, scoped.body.csv, false);
  if (!result.ok) return Response.json({ error: 'invalid_csv', errors: result.errors }, { status: 422 });
  return Response.json({ import: result });
}
