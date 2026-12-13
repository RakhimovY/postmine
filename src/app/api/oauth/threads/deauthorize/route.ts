

import {
  parseSignedRequest,
  SignedRequestError,
} from '@/lib/connections/meta-signed-request';
import { deleteThreadsUserData } from '@/lib/connections/threads';
import { logError } from '@/lib/log';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

async function readSignedRequest(request: Request): Promise<string | null> {
  try {
    const form = await request.formData();
    const value = form.get('signed_request');
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

export async function POST(request: Request): Promise<Response> {
  const secret = process.env.THREADS_APP_SECRET?.trim();
  if (!secret) {
    logError('oauth', 'threads_deauthorize_not_configured', new Error('THREADS_APP_SECRET is not set'));
    return Response.json({ error: 'not_configured' }, { status: 500 });
  }

  let userId: string;
  try {
    const signedRequest = await readSignedRequest(request);
    userId = parseSignedRequest(signedRequest, secret).user_id;
  } catch (err) {
    if (err instanceof SignedRequestError) {
      return Response.json({ error: 'invalid_signed_request' }, { status: 400 });
    }
    throw err;
  }

  try {
    await deleteThreadsUserData(userId);
    return Response.json({ ok: true });
  } catch (err) {
    logError('oauth', 'threads_deauthorize_delete_failed', err);
    return Response.json({ error: 'delete_failed' }, { status: 500 });
  }
}
