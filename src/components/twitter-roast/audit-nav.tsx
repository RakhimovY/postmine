'use client';

import { createContext, useContext, type ReactNode } from 'react';



type ToolNavHrefs = { audit: string | null; circle: string | null };

const AuditNavContext = createContext<ToolNavHrefs | null>(null);

export function AuditNavProvider({
  href,
  circleHref,
  children,
}: {
  href: string | null;
  circleHref: string | null;
  children: ReactNode;
}) {
  return <AuditNavContext.Provider value={{ audit: href, circle: circleHref }}>{children}</AuditNavContext.Provider>;
}

export function useAuditNavHref(): string | null {
  return useContext(AuditNavContext)?.audit ?? null;
}

export function useCircleNavHref(): string | null {
  return useContext(AuditNavContext)?.circle ?? null;
}
