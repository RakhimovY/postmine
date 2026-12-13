


import { logError } from '@/lib/log';
import { runPublishTick } from '@/lib/cron/publish';
import { cronAuth } from '@/lib/cron/auth';
import { expireNativeReplies } from '@/lib/composer/native-reply-recovery';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  const denied = cronAuth(request);
  if (denied) return denied;

   
  await expireNativeReplies().catch((error: unknown) => {
    logError('cron-publish', 'expire_native_replies_failed', error);
  });
  const result = await runPublishTick();
  return Response.json(result, { status: 200 });
}
