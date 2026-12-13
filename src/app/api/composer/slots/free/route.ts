/**
 * GET /api/composer/slots/free?timeZone=<IANA>&count=<1-10> - the next free Queue slots of the connected X account, future
 * only, labelled in that display timezone (UTC when absent). Reads only; books nothing.
 */

import { freeSlots } from '@/lib/composer-drafts/service';
import { composerErrorResponse, resolveComposerScope } from '../../drafts/_lib';

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const timeZone = params.get('timeZone') || 'UTC';
  const count = Math.min(10, Math.max(1, Number(params.get('count')) || 7));
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;
  try {
    return Response.json({ slots: await freeSlots(owner.scope, timeZone, count) }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return composerErrorResponse(error);
  }
}
