


import { undoCsvImport } from '@/lib/x-analytics/csv-import';

import { csvRequest, isUuid } from '../scope';

export async function POST(request: Request): Promise<Response> {
  const scoped = await csvRequest(request);
  if (scoped instanceof Response) return scoped;
  const importId = scoped.body.importId ?? null;
  if (importId !== null && !isUuid(importId)) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const result = await undoCsvImport(scoped.account, importId);
  if (result.status === 'not_found' || result.status === 'none') return Response.json({ error: 'import_not_found' }, { status: 404 });
  if (result.status === 'blocked') return Response.json({ error: 'later_import_overlaps', importId: result.importId }, { status: 409 });
  return Response.json({ undo: result });
}
