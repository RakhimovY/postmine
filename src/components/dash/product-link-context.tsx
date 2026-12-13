'use client';

import { createContext, type ReactNode } from 'react';



const ProductLinkEnabledContext = createContext(false);

export function ProductLinkEnabledProvider({ value, children }: { value: boolean; children: ReactNode }) {
  return <ProductLinkEnabledContext.Provider value={value}>{children}</ProductLinkEnabledContext.Provider>;
}


