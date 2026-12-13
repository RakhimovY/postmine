


import { getLinkPreview, normalizeLinkUrl } from '@/lib/services/link-preview';
import { resolveServerAuth } from '@/lib/services/supabase-server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { logError } from '@/lib/log';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  const auth = request.headers.has('authorization') ? await requireExtensionRequestUser(request) : null;
  if (auth?.response) return auth.response;
  const user = auth?.user ?? (await resolveServerAuth()).user;
  if (!user) return Response.json({ error: 'unauthorized' }, { status: 401, headers: NO_STORE });

  const url = normalizeLinkUrl(new URL(request.url).searchParams.get('url'));
  if (!url) {
    return Response.json(
      { error: 'invalid_url', message: 'A public http(s) link is required.' },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    return Response.json({ preview: await getLinkPreview(url) }, { headers: NO_STORE });
  } catch (error) {
    logError('link-preview', 'cache_unavailable', error);
    // The resolver already swallows fetch-side failures; reaching here means the cache layer
    // itself is unavailable. Categorical code only - no upstream message, host or stack.
    return Response.json(
      { error: 'link_preview_unavailable', message: 'Link previews are unavailable right now.' },
      { status: 503, headers: NO_STORE },
    );
  }
}
