'use client';

import type { CSSProperties } from 'react';
import { VendorToastHost } from '@/lib/toast';



const TOAST_STACK_LIMIT = 3;
const SAFE_AREA_TOP = 'calc(env(safe-area-inset-top, 0px) + 16px)';
const MOBILE_SIDE_INSET = 12;

export function ToastHost() {
  return (
    <VendorToastHost
      position="top-center"
      theme="dark"
      visibleToasts={TOAST_STACK_LIMIT}
      gap={8}
      offset={{ top: SAFE_AREA_TOP }}
      mobileOffset={{ top: SAFE_AREA_TOP, left: MOBILE_SIDE_INSET, right: MOBILE_SIDE_INSET }}
      style={{ '--width': '360px' } as CSSProperties}
      toastOptions={{ className: 'pm-toast-slot' }}
    />
  );
}
