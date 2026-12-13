import type { RemixMode } from '@/lib/composer-remix/rules';

/**
 * The author's own post a composer draft is written from, and the mode the card's ⋮ menu chose. Set through
 * `openComposer({ remix })`; the composer runs the mode once on its first part, then clears it. The server re-reads
 * the post and its metrics; the client sends only the id, the text and the mode.
 */
export type ComposerRemixSource = { postId: string; text: string; mode: RemixMode };
