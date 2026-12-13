/**
 * posts/schedule-intent.ts - the accepted K publication intent at the dispatch boundary.
 *
 * PURE (no IO): shared by the frozen-payload writers, the PlanView projection and the X
 * adapter, so "what does this payload intend to publish as" has exactly one answer.
 *
 * Scope (founder decision r9): `standalone` and `reply` only. Native QUOTE is out of
 * scope - the value does not exist in the types, the schemas or the database check, so
 * there is nothing to refuse at validate time and no capability to probe. A native reply
 * executes through the adapter's existing `reply_to` and is never degraded to a standalone.
 */

import type { PublicationIntent } from '@/lib/posts/schedule-wire';
import type { TargetPayload } from '@/lib/platforms/types';

/** The frozen intent of a payload; a payload without one is a standalone publication. */
export function frozenPublicationIntent(payload: TargetPayload): PublicationIntent {
  return payload.publicationIntent ?? { kind: 'standalone' };
}

/** The parent X post id a native reply must be threaded under, if any. */
export function nativeReplyTargetId(payload: TargetPayload): string | undefined {
  const intent = frozenPublicationIntent(payload);
  return intent.kind === 'reply' ? intent.targetPostId : undefined;
}
