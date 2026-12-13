import type { ReactNode } from 'react';
import { Reply } from 'lucide-react';
import { ProfileAvatar } from '../account/profile-avatar';
import { safeHttpUrl } from '../feeds/feed-format';
import styles from './original-context.module.css';
import { TruncatedText } from '@/components/ui/truncated-text';

/**
 * The mock "Replying to @handle's post" block (`mx-4 mt-3 rounded-xl border` > `px-3 py-2.5`): reply arrow, 16px
 * parent avatar, attribution and up to two lines of the original. Caller owns the copy; an absent/unsafe URL is not
 * a link, and an unknown original body renders no text line.
 */
export function OriginalContext({ label, text, href, avatar, title, className, note }: {
  label: string;
  text: string | null;
  href: string | null;
  avatar: { url: string | null; fallback: string } | null;
  title?: string;
  className?: string;
  /** One muted line inside the block (the link, when there is one): the photo line of an image-only post. */
  note?: ReactNode;
}) {
  const safeHref = safeHttpUrl(href);
  const content = <>
    <span className={styles.row}>
      <Reply size={12} aria-hidden="true" className={styles.icon} />
      {avatar ? <ProfileAvatar avatarUrl={safeHttpUrl(avatar.url)} fallback={avatar.fallback} className={styles.avatar} /> : null}
      <TruncatedText as="span" text={label} clickable className={styles.label}>{label}</TruncatedText>
    </span>
    {text ? <TruncatedText as="p" text={text} clickable lines={2} className={styles.text}>{text}</TruncatedText> : null}
    {note}
  </>;
  return <div className={`${styles.context} ${className ?? ''}`} data-original-context>
    {safeHref
      ? <a className={styles.inner} href={safeHref} target="_blank" rel="noopener noreferrer" title={title}>{content}</a>
      : <div className={styles.inner}>{content}</div>}
  </div>;
}
