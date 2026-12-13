/**
 * GET /api/composer/slots/next?timeZone=<IANA> - the next free queue slot of the connected X
 * account, labelled in that display timezone (UTC when absent). Reads only; books nothing.
 */

import { nextSlot } from '@/lib/composer-drafts/service';
import { composerErrorResponse, resolveComposerScope } from '../../drafts/_lib';

export async function GET(request: Request): Promise<Response> {
  const timeZone = new URL(request.url).searchParams.get('timeZone') || 'UTC';
  const owner = await resolveComposerScope(request);
  if (owner.response) return owner.response;
  try {
    return Response.json(await nextSlot(owner.scope, timeZone), { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return composerErrorResponse(error);
  }
}
