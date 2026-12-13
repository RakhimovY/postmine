'use client';

import { EngagePostCard } from '../engage/engage-post-card';
import type { FeedViewer } from '../engage/reply-block';
import type { FeedPost } from './feeds-api';

/** Feeds supplies its unchanged post model to the shared Engage card; `replied`: the server already knows the post as replied. */
export function FeedPostCard(props: { post: FeedPost; now: number; viewer: FeedViewer; replied?: boolean }) {
  return <EngagePostCard {...props} />;
}
