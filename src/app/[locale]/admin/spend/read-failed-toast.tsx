'use client';

import { useEffect } from 'react';

import { notify } from '@/lib/toast';



export function ReadFailedToast() {
  useEffect(() => {
    notify({ type: 'error', title: 'Spend report failed to load. Reload to try again.', id: 'spend-admin-read-failed' });
  }, []);
  return null;
}
