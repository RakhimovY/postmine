'use client';

import { useTranslations } from 'next-intl';
import { Image as ImageIcon } from 'lucide-react';
import type { ReplyMessageView } from '../posts/replies/view-types';
import { OriginalContext } from './original-context';
import styles from './reply-chain.module.css';

/** The root post of a mention's stored chain, in the fields the quote box shows (Mentions and Home map their own view into it). */
export type ChainRoot = {
  text: string | null;
  permalink: string | null;
  mediaCount: number;
  author: { handle: string | null; avatarUrl: string | null };
};

/** An image-only root has no text to quote: the box names the photo instead. */
export function isPhotoOnly(root: ChainRoot): boolean {
  return !root.text?.trim() && root.mediaCount > 0;
}

/** The mention's stored chain root (chronological, root first) as the box's fields; null when the mention is itself the root. */
export function chainRootOf(chain: readonly ReplyMessageView[]): ChainRoot | null {
  const root = chain[0];
  return root ? { text: root.text, permalink: root.permalink, mediaCount: root.media?.length ?? 0,
    author: { handle: root.author.handle, avatarUrl: root.author.avatarUrl } } : null;
}

/** The quote box above a mention: the root of its chain (the post the thread hangs on), or nothing for a mention that is itself the root. */
export function ReplyChainBox({ root }: { root: ChainRoot | null }) {
  const t = useTranslations('dashboard.mentions');
  if (!root) return null;
  const handle = root.author.handle ?? '';
  const photoOnly = isPhotoOnly(root);
  return <OriginalContext
    label={t('replyingToPost', { handle })}
    text={photoOnly ? null : root.text}
    href={root.permalink}
    avatar={{ url: root.author.avatarUrl, fallback: handle.charAt(0).toUpperCase() }}
    note={photoOnly ? <span className={styles.photo}><ImageIcon size={12} aria-hidden="true" />{t('photo')}</span> : null}
  />;
}
