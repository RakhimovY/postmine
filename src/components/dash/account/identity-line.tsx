'use client';

import { useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { IconVerified } from '@/components/app/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { TruncatedText } from '@/components/ui/truncated-text';
import styles from './identity-line.module.css';



export function IdentityLine({ name, handle, verified = false, pending = false, time = null, link, size = 'M', as: Element = 'div', className, style, children, ...data }: {
  name: string;
  handle: string | null;
  /** The badge state: true/false when known; null while it is not known yet (a badge-sized skeleton holds its slot). */
  verified?: boolean | null;
  /** The identity is loading: the head is one bar; every part (name, handle, verified, time) waits for it. */
  pending?: boolean;
  /** The time slot after the handle: a "· 2d" run with its timestamp (the post card and the sent reply block). */
  time?: { label: string; dateTime?: string } | null;
  link?: { href: string; target?: string; rel?: string };
  size?: 'M' | 'S';
  as?: 'div' | 'span' | 'header';
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
} & Record<`data-${string}`, unknown>) {
  const t = useTranslations('dashboard.composer');
  const shownHandle = handle && !handle.startsWith('@') ? `@${handle}` : handle;
  const sizeClass = size === 'S' ? styles.sizeS : '';
  // The fade runs once, when the head resolves after having been pending; a head that was loaded from the start does not fade.
  const [sawPending, setSawPending] = useState(pending);
  const [lastPending, setLastPending] = useState(pending);
  if (pending !== lastPending) { setLastPending(pending); if (pending) setSawPending(true); }
  const reveal = sawPending && !pending ? styles.reveal : '';
  const parts = pending
    ? <span className={styles.pendingLine} aria-hidden="true" data-identity-pending><Skeleton className={styles.pendingBar} /></span>
    : <>
      <TruncatedText as="span" text={name} clickable={Boolean(link)} className={styles.name} data-identity-name>{name}</TruncatedText>
      {verified === null ? <span className={styles.verifiedPending} aria-hidden="true" data-identity-verified-pending><Skeleton className={styles.verifiedBar} /></span> : verified ? <span className={styles.verified} role="img" aria-label={t('verified')} data-identity-verified><IconVerified size={16} /></span> : null}
      {shownHandle ? <TruncatedText as="span" text={shownHandle} clickable={Boolean(link)} className={styles.handle} data-identity-handle>{shownHandle}</TruncatedText> : null}
      {time ? <time className={styles.time} dateTime={time.dateTime}>{`· ${time.label}`}</time> : null}
    </>;
  const content = <>{parts}{children}</>;
  if (link) return <a href={link.href} target={link.target} rel={link.rel} className={`${styles.head} ${styles.headLink} ${sizeClass} ${reveal} ${className ?? ''}`} data-identity-size={size} style={style} {...data}>{content}</a>;
  return <Element className={`${styles.head} ${sizeClass} ${reveal} ${className ?? ''}`} data-identity-line data-identity-size={size} style={style} {...data}>{content}</Element>;
}
