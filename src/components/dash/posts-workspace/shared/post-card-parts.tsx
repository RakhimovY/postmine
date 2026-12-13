'use client';




import { Eye, Heart, MessageCircle } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import {
  formatPostCardHandle,
  postCardMediaUnavailableLabel,
  type PostCardMediaItem,
  type PostCardVariant,
} from './post-card-format';
import styles from './post-card.module.css';
import { IdentityLine } from '@/components/dash/account/identity-line';
import { xProfileUrl } from '@/components/dash/feeds/feed-format';

export {
  formatPostCardDate,
  formatPostCardHandle,
  postCardAuthorInitial,
  postCardMediaItems,
  postCardPlatformLabel,
} from './post-card-format';
export type {
  PostCardMediaItem,
  PostCardStatusKind,
  PostCardVariant,
} from './post-card-format';

/**
 * True only while the CLAMPED box cannot show all of the text. Measurement happens under the
 * clamp, because an expanded box never overflows and would otherwise erase its own control. While
 * expanded the last collapsed verdict is kept, so "Show less" survives; collapsing re-measures. A
 * `ResizeObserver` keeps it honest across width and font changes rather than a one-shot read.
 */
function useClampOverflow(
  ref: { current: HTMLElement | null },
  suspended: boolean,
  text: string,
  setOverflowing: (value: boolean) => void,
) {
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || suspended) return;
    const measure = () => setOverflowing(node.scrollHeight > node.clientHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref, setOverflowing, suspended, text]);
}

/**
 * The author line. `source` renders the inbound post's 2x2 identity (name and handle on the first
 * line, platform and date on the second, only the name ellipsizing); `readonly` and `editable`
 * render the own post's single line. Both come from one formatter set, so a handle is normalised
 * and a date localised identically on every surface.
 */
export function PostCardIdentity({
  variant,
  name,
  handle,
  date,
  dateTime,
  platformLabel,
  platformGlyph,
  verifiedGlyph,
  as: Element = 'span',
  className,
  identityProps,
  style,
  children,
}: {
  variant: PostCardVariant;
  name: string;
  handle?: string | null;
  /** Already formatted by `formatPostCardDate`; absent when the source carries no timestamp. */
  date?: string | null;
  dateTime?: string | null;
  platformLabel?: string;
  platformGlyph?: ReactNode;
  verifiedGlyph?: ReactNode;
  className?: string;
  /**
   * The element this line renders as. A source card nests it inside its own header row, so `span`
   * is the default; an output card's author line IS the card's header.
   */
  as?: 'span' | 'header' | 'div';
  /** Surface-owned data attributes; the part owns structure and behaviour, not naming. */
  identityProps?: Record<string, string | undefined>;
  /** The surface's own type scale, as this module's `--post-card-*` custom properties. */
  style?: CSSProperties;
  /** Extra trailing content on a one-line identity (the chat card's live status text). */
  children?: ReactNode;
}) {
  const identityClass = `${variant === 'source' ? styles.identitySource : styles.identity}${className ? ` ${className}` : ''}`;
  if (variant !== 'source') {
    return <IdentityLine size="S" as={Element} name={name} handle={handle ? formatPostCardHandle(handle) : null} link={xProfileUrl(handle ?? null) ? { href: xProfileUrl(handle ?? null) ?? '', target: '_blank', rel: 'noopener noreferrer nofollow' } : undefined} className={identityClass} style={style} data-post-card-part="identity" data-post-card-variant={variant} {...identityProps}>{children}</IdentityLine>;
  }
  return <Element className={identityClass} {...identityProps} data-post-card-part="identity" data-post-card-variant={variant} style={style}>
    <span className={styles.name}>
      <strong title={name}>{name}</strong>
      {verifiedGlyph ? <span className={styles.verified} role="img" aria-label="Verified">{verifiedGlyph}</span> : null}
    </span>
    <span className={styles.meta}>
      {platformLabel ? <b aria-label={platformLabel}>{platformGlyph ?? platformLabel}</b> : null}
      {handle ? <span className={styles.handle} data-post-card-handle title={formatPostCardHandle(handle)}>{formatPostCardHandle(handle)}</span> : null}
      {date ? <time dateTime={dateTime ?? undefined}>{date}</time> : null}
    </span>
  </Element>;
}

/**
 * The action slot's shared identity. Every card has exactly ONE action row, filled with that
 * card's own controls: the source card's `Use`, the chat card's Copy/Reply/Publish/Schedule, the
 * plan card's `allowedActions`. The geometry of a row whose skin is pinned to an acceptance
 * reference stays with that surface; what is shared - and assertable across all three - is the
 * slot itself.
 */




export function PostCardText({
  text,
  children,
  variant,
  clamp = variant !== 'editable',
  expandLabel,
  collapseLabel,
  className,
  expandClassName,
  textProps,
  expandProps,
}: {
  text: string;
  children?: ReactNode;
  variant: PostCardVariant;
  clamp?: boolean;
  expandLabel: string;
  collapseLabel: string;
  className?: string;
  expandClassName?: string;
  /** Surface-owned data attributes; the part owns structure and behaviour, not naming. */
  textProps?: Record<string, string | undefined>;
  expandProps?: Record<string, string | undefined>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const textRef = useRef<HTMLParagraphElement | null>(null);
  useClampOverflow(textRef, expanded || !clamp, text, setOverflowing);
  const clamped = clamp && !expanded;
  return <>
    <p
      ref={textRef}
      className={`${styles.text}${clamped ? ` ${styles.clamped}` : ''}${className ? ` ${className}` : ''}`}
      {...textProps}
      data-post-card-part="text"
      data-post-card-variant={variant}
      data-expanded={clamp ? expanded : undefined}
    >
      {children ?? text}
    </p>
    {clamp && overflowing ? <button
      type="button"
      className={`${styles.expand}${expandClassName ? ` ${expandClassName}` : ''}`}
      {...expandProps}
      data-post-card-part="expand"
      aria-expanded={expanded}
      onClick={() => setExpanded((open) => !open)}
    >{expanded ? collapseLabel : expandLabel}</button> : null}
  </>;
}

/**
 * Read-only media tiles. A tile whose source is absent, or whose image fails to load, becomes the
 * explicit unavailable tile rather than a broken image or a hole: the author's alt text still names
 * what is missing. Failure is tracked by the tile's own identity, so it follows the media, not a
 * position in the array.
 */
export function PostCardMedia({
  items,
  variant,
  unavailableLabel,
  className,
  tileClassName,
  unavailableClassName,
  containerProps,
}: {
  items: readonly PostCardMediaItem[];
  variant: PostCardVariant;
  unavailableLabel?: string;
  className?: string;
  tileClassName?: string;
  unavailableClassName?: string;
  containerProps?: Record<string, string | undefined>;
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  if (items.length === 0) return null;
  const layout = variant === 'source' ? styles.mediaRail : styles.mediaGrid;
  return <div
    className={`${layout}${className ? ` ${className}` : ''}`}
    {...containerProps}
    data-post-card-part="media"
    data-post-card-variant={variant}
  >
    {items.map((item, position) => {
      const unavailable = !item.url || failed.has(item.key);
      return <div
        key={item.key}
        className={`${styles.mediaTile}${tileClassName ? ` ${tileClassName}` : ''}${unavailable ? ` ${styles.mediaUnavailable}${unavailableClassName ? ` ${unavailableClassName}` : ''}` : ''}`}
        data-media-index={position}
        data-media-state={unavailable ? 'unavailable' : 'ready'}
      >
        {unavailable
          ? <span role="img" aria-label={postCardMediaUnavailableLabel(item.alt, unavailableLabel)} />
          // eslint-disable-next-line @next/next/no-img-element -- source media stays on its original host, and a failed load must advance the local fallback synchronously.
          : <img src={item.url ?? undefined} alt={item.alt ?? ''} onError={() => setFailed((current) => new Set(current).add(item.key))} />}
      </div>;
    })}
  </div>;
}

/** The source post's public counters. An absent counter renders nothing - never a zero it guessed. */
export function PostCardMetrics({ views, likes, replies, className, metricClassName }: {
  views?: number | null;
  likes?: number | null;
  replies?: number | null;
  className?: string;
  metricClassName?: string;
}) {
  const metric = (value: number, kind: string, icon: ReactNode) => <span
    key={kind}
    className={`${styles.metric}${metricClassName ? ` ${metricClassName}` : ''}`}
    data-metric={kind}
  >{icon}{value}</span>;
  return <span className={`${styles.metrics}${className ? ` ${className}` : ''}`} data-post-card-part="metrics">
    {views != null ? metric(views, 'views', <Eye size={13} aria-hidden />) : null}
    {likes != null ? metric(likes, 'likes', <Heart size={13} aria-hidden />) : null}
    {replies != null ? metric(replies, 'replies', <MessageCircle size={13} aria-hidden />) : null}
  </span>;
}






/**
 * The original link. `icon` is the affordance in a card header row; `block` is the readable URL
 * under the copy. Both are their own element, so the status pill never overlaps the link.
 */
export function PostCardOriginalLink({ href, label, variant = 'icon', className, children, linkProps }: {
  href: string;
  label: string;
  variant?: 'icon' | 'block';
  className?: string;
  children?: ReactNode;
  linkProps?: Record<string, string | undefined>;
}) {
  return <a
    className={`${variant === 'icon' ? styles.linkIcon : styles.linkBlock}${className ? ` ${className}` : ''}`}
    href={href}
    target="_blank"
    rel="noopener noreferrer"
    aria-label={label}
    {...linkProps}
    data-post-card-part="link"
  >{variant === 'icon' ? children : children ?? href}</a>;
}

/**
 * The status and the original link in TWO slots on one row: the link takes the readable width, the
 * status keeps its own box at the trailing edge, both vertically centred, and the row wraps instead
 * of clipping on a 320px phone. Either slot may be absent; the other still holds its place.
 */

