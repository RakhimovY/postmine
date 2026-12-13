'use client';

import { useSyncExternalStore } from 'react';
import { MOBILE_QUERY } from '@/components/ui/mobile-query';

function subscribePhone(onChange: () => void) {
  if (typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(MOBILE_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

function readPhone() {
  return typeof window.matchMedia === 'function' && window.matchMedia(MOBILE_QUERY).matches;
}

/**
 * The margin a popover keeps from the screen edge: the dash page's gutter on phones (16px, the same
 * inset the cards sit in), 8px on desktop. Desktop behaviour is unchanged.
 */
export function usePopoverGutter(): number {
  const phone = useSyncExternalStore(subscribePhone, readPhone, () => false);
  return phone ? 16 : 8;
}
