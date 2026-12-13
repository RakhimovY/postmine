'use client';

/**
 * LinkPendingSpinner (POS-W6 T3) - inline press-feedback for an i18n-router `<Link>`.
 *
 * Rendered as a descendant of a next-intl `<Link>` (which forwards its children into next/link),
 * it reads that Link's navigation `pending` state via `useLinkStatus` and shows a small spinner
 * the instant the link is clicked - so a click gets a visible response within ~100ms, even before
 * the destination route's loading.tsx paints. W10 T1: the spinner is absolutely positioned +
 * centered over the button (see .link-pending-spin), so idle it reserves NO width (the CTA keeps
 * its exact label width) and while pending the label hides and the spinner overlays - the button
 * width never changes. Reduced-motion: the global rule freezes the spin; the ring still shows.
 */

import { useLinkStatus } from 'next/link';

export function LinkPendingSpinner() {
  const { pending } = useLinkStatus();
  return <span className={`link-pending-spin${pending ? ' is-on' : ''}`} aria-hidden="true" />;
}
