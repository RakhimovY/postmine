import { trackServer } from '@/lib/analytics-server';
import type { AiActionFeature } from '@/lib/analytics-events';

/** Expected business refusals: the request was valid but the account or state cannot take it. */
const REFUSALS = new Set([
  'insufficient_credits',
  'no_product',
  'selection_no_capacity',
  'reply_target_unavailable',
  'source_changed',
  'source_not_found',
  'run_in_progress',
]);

/**
 * One `ai_action` per generation request, at the route after the service settles. `errorCode` is the
 * refusal or technical code; null on success. The surface is the Authorization header: the extension
 * sends a bearer, the website a cookie.
 */
export function trackAiAction(request: Request, userId: string, feature: AiActionFeature, errorCode: string | null, extra?: { has_thoughts: boolean }): void {
  void trackServer('ai_action', {
    userId,
    props: {
      feature,
      surface: request.headers.has('authorization') ? 'extension' : 'web',
      result: !errorCode ? 'ok' : REFUSALS.has(errorCode) ? 'refused' : 'fail',
      ...(errorCode ? { error_code: errorCode } : {}),
      ...extra,
    },
  });
}
