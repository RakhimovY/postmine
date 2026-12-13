


import 'server-only';
import { productLinkEnabled } from '@/lib/dashboard-flags';
import type { PublishedStep } from '../types';
import type { XComposePayload } from './links';

/** The payload without its product link. Source links and first comments are kept. */
export function withoutProductLink<T extends XComposePayload>(payload: T): T {
  const carriesProductLink = payload.preserveBodyLinks === true && (payload.xLink ?? '').trim().length > 0;
  if (!carriesProductLink) return payload;
  const withheld = { ...payload };
  delete withheld.xLink;
  return withheld;
}

/** The payload as it may be published or shown now: without the product link while the flag is off. */
export function withProductLinkPolicy<T extends XComposePayload>(payload: T): T {
  return productLinkEnabled() ? payload : withoutProductLink(payload);
}

/**
 * Whether the published reply slot went out WITHOUT the product link: the X adapter marks the step
 * `productLinkWithheld` when it withheld the frozen link while the flag was off, whether it then
 * sent only the user's first comment or no reply at all. Such a Post never published its link,
 * whatever the flag says now.
 */
export function productLinkReplyWithheld(steps: readonly PublishedStep[] | null | undefined): boolean {
  return (steps ?? []).some((step) => step.kind === 'first_comment' && step.productLinkWithheld === true);
}
