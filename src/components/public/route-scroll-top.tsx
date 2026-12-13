'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

/**
 * A new public page always opens at the top, unless the URL carries a #hash. Next's own scroll reset
 * can land on the bottom-of-body notification region instead, so the public frame resets it on every
 * route change. Query-only changes (topic tabs) keep their scroll: they do not change the pathname.
 */
export function RouteScrollTop() {
  const pathname = usePathname();
  useEffect(() => {
    if (window.location.hash) return;
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}
