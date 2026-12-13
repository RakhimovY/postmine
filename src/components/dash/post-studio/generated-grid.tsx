'use client';

import type { ReactNode } from 'react';
import { Masonry } from '@/components/ui/masonry';
import { EngagePostCardSkeleton } from '../engage/engage-post-card-skeleton';

/** Post Studio's post grid: Home's Masonry (two columns, one on phone) with Home's loading cards after the posts while a page loads. */
export function GeneratedGrid({ loading, children }: { loading: boolean; children: ReactNode }) {
  return (
    <Masonry aria-busy={loading || undefined}>
      {children}
      {loading ? [0, 1].map((index) => <EngagePostCardSkeleton key={`skeleton-${index}`} reply />) : null}
    </Masonry>
  );
}
