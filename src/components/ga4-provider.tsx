'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

import { syncGa4 } from '@/lib/ga4-client';

/** Re-checks the GA4 gates on mount and on every client navigation. Renders nothing. */
export function Ga4Provider() {
  const pathname = usePathname();

  useEffect(() => {
    syncGa4();
  }, [pathname]);

  return null;
}
