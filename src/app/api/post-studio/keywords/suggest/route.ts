import { keywordsSuggestSchema } from '@/lib/post-studio/contract';
import { suggestKeywords } from '@/lib/post-studio/keywords';
import { logError, logEvent } from '@/lib/log';
import { assertRateLimit, RATE_LIMITS, RateLimitedError, tooManyRequestsResponse } from '@/lib/rate-limit';
import { resolveStudioScope } from '../../_lib';

 
export async function POST(request: Request): Promise<Response> {
  const started = Date.now();
  try {
    const { scope, response } = await resolveStudioScope(request);
    if (response) return response;
    const body = keywordsSuggestSchema.safeParse(await request.json().catch(() => null));
    if (!body.success) return Response.json({ error: 'invalid_topic' }, { status: 422 });
    const utcDay = new Date().toISOString().slice(0, 10);
    try {
      await assertRateLimit(RATE_LIMITS.findKeywordSuggestDaily, `${scope.userId}:${utcDay}`);
    } catch (error) {
      if (error instanceof RateLimitedError) {
        logEvent('post-studio', 'keywords_suggested', { surface: 'writers', result: 'rate_limited', durationMs: Date.now() - started });
        return tooManyRequestsResponse(error.result);
      }
      throw error;
    }
    const keywords = await suggestKeywords(scope, body.data.topic);
    logEvent('post-studio', 'keywords_suggested', { surface: 'writers', result: 'ok', count: keywords.length, durationMs: Date.now() - started });
    return Response.json({ keywords });
  } catch (error) {
    logError('post-studio', 'keywords_suggested', error, { surface: 'writers' });
    return Response.json({ error: 'studio_unavailable' }, { status: 503 });
  }
}
