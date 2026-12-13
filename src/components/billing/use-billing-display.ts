'use client';

import { useMemo } from 'react';
import type { AiCreditSnapshot } from '@/lib/ai-credits/snapshot';
import { deriveBillingDisplay, type BillingDisplay, type BillingSnapshot } from './billing-state';

/** The one billing view every surface renders from: the real owner facts. */
export function useBillingDisplay(input: {
  billing: BillingSnapshot | null | undefined;
  snapshot: AiCreditSnapshot | null | undefined;
  guest?: boolean;
}): BillingDisplay {
  const billing = input.billing ?? null;
  const snapshot = input.snapshot ?? null;
  const guest = input.guest ?? false;
  return useMemo(() => deriveBillingDisplay({ billing, snapshot, guest }), [billing, snapshot, guest]);
}
