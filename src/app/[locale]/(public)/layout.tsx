import type { Viewport } from 'next';
import type { ReactNode } from 'react';

// A phone's browser bar takes the header's light green (the light --public-bg): the public pages open light. A fixed value, so no cookie is read.
export const viewport: Viewport = { themeColor: '#D9E5DD' };

export default function PublicLayout({ children }: { children: ReactNode }) {
  return children;
}
