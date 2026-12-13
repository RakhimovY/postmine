'use client';

import { useCallback } from 'react';
import { useOptionalDashNavigation } from '@/components/dash/dash-navigation';

/** Set by the opener; the Context page consumes it once its "Your products" card has rendered (the sections load async). */
let scrollToProducts = false;

/** Opens Context at its "Your products" block: `selectContext` switches to the Context page, then the page scrolls to the block. */
export function openProductsBlock(selectContext: () => void): void {
  const card = document.getElementById('products');
  if (card) card.scrollIntoView({ block: 'start' });
  else scrollToProducts = true;
  selectContext();
}

export function useOpenProductsContext(): () => void {
  const navigation = useOptionalDashNavigation();
  return useCallback(() => openProductsBlock(() => navigation?.selectNavItem('context')), [navigation]);
}

/** True once per opener click. */
export function takeProductsScroll(): boolean {
  const pending = scrollToProducts;
  scrollToProducts = false;
  return pending;
}
