'use client';




import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { BarChart2, Bookmark, EllipsisVertical, ExternalLink, EyeOff, Heart, MessageCircle, Play, Repeat2, Undo2, UserRound } from 'lucide-react';

import { ActionMenu } from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { ProfileAvatar } from '../account/profile-avatar';
import { decodeProviderText, formatCompactCount } from '../posts/replies/format';
import type { FeedPost } from '../feeds/feeds-api';
import { clampPostText, elapsedSince, safeHttpUrl, xPostUrl, xProfileUrl } from '../feeds/feed-format';
import { ReplyBlock, type FeedViewer } from './reply-block';
import { unmarkReplied, useRepliedMarks } from './replied-marks';
import { TruncatedText } from '@/components/ui/truncated-text';
import type { NativeReplyResult } from './reply-send';
import type { ActionMenuItem } from '@/components/ui/dropdown-menu';
import styles from './post-card.module.css';
import { IdentityLine } from '../account/identity-line';
import threadStyles from './engage-thread.module.css';

const OUTBOUND_REL = 'noopener noreferrer nofollow';

 
export type SentReply = {
  text: string | null;
  sentAt: string | null;
  author: { name: string | null; handle: string | null; avatarUrl: string | null; verified: boolean };
  /** Our reply's stored counters (My Replies): the same metric row the post shows; absent or null renders no row. */
  metrics?: EngagePost['public_metrics'] | null;
};
const TOKEN = /(https?:\/\/[^\s]+|@[A-Za-z0-9_]{1,15})/g;

type QuotedPost = NonNullable<FeedPost['quoted_tweet']>;
export type EngagePost = Omit<FeedPost, 'public_metrics' | 'created_at'> & {
  created_at: string | null;
  public_metrics: { [K in keyof FeedPost['public_metrics']]: number | null };
};

/** A post the viewer's own account wrote: no metrics or media. The Post Studio card and the publish preview draw it. */
export function ownPost(id: string, text: string, author: { name: string | null; handle: string | null; avatarUrl: string | null; verified: boolean }): EngagePost {
  return {
    id, text, created_at: null,
    author: {
      id: author.handle ?? id, username: author.handle, name: author.name, profile_image_url: author.avatarUrl, description: null,
      followers_count: null, friends_count: null, is_blue_verified: author.verified,
    },
    public_metrics: { reply_count: null, retweet_count: null, like_count: null, bookmark_count: null, impression_count: null },
    media: [], entities: null, quoted_tweet: null, relevance: null,
  };
}

/** Text with @mentions and entity URLs as links; a media/quote t.co tail link is dropped. */
function PostText({ text, post }: { text: string; post: Pick<FeedPost, 'entities' | 'media'> & { quoted?: boolean } }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const token = match[0];
    const at = match.index ?? 0;
    if (at > last) parts.push(text.slice(last, at));
    last = at + token.length;
    if (token.startsWith('@')) {
      parts.push(
        <a key={at} className={styles.textLink} href={`https://x.com/${token.slice(1)}`} target="_blank" rel={OUTBOUND_REL}>{token}</a>,
      );
      continue;
    }
    const entity = post.entities?.urls.find((url) => url.url === token);
    const href = safeHttpUrl(entity?.expanded_url);
    if (entity && href) {
      parts.push(
        <a key={at} className={styles.textLink} href={href} target="_blank" rel={OUTBOUND_REL}>{entity.display_url ?? href}</a>,
      );
    } else if (!(/^https:\/\/t\.co\//.test(token) && (post.media.length > 0 || post.quoted))) {
      parts.push(token);
    }
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

function PostMedia({ post }: { post: Pick<FeedPost, 'media'> }) {
  const t = useTranslations('dashboard.feeds.card');
  const items = post.media
    .map((media) => ({ media, src: safeHttpUrl(media.type === 'photo' ? media.url ?? media.preview_image_url : media.preview_image_url) }))
    .filter((item): item is { media: FeedPost['media'][number]; src: string } => item.src !== null);
  if (items.length === 0) return null;
  return (
    <div className={styles.media} data-count={Math.min(items.length, 4)}>
      {items.slice(0, 4).map(({ media, src }) => (
        <span key={media.media_key} className={styles.mediaItem}>
          <img src={src} alt={media.alt_text ?? ''} loading="lazy" referrerPolicy="no-referrer" />
          {media.type !== 'photo' ? (
            <span className={styles.mediaPlay} aria-label={t('video')} role="img"><Play size={18} aria-hidden="true" /></span>
          ) : null}
        </span>
      ))}
    </div>
  );
}

function QuotedBlock({ quoted }: { quoted: QuotedPost }) {
  const t = useTranslations('dashboard.feeds.card');
  const name = quoted.author.name ?? quoted.author.username ?? '';
  const text = decodeProviderText(quoted.text) ?? '';
  return (
    <a
      className={styles.quote}
      href={xPostUrl(quoted.author.username, quoted.id)}
      target="_blank"
      rel={OUTBOUND_REL}
      aria-label={t('quoted', { name })}
    >
      <span className={styles.quoteHead}>
        <ProfileAvatar avatarUrl={safeHttpUrl(quoted.author.profile_image_url)} fallback={name.slice(0, 1).toUpperCase()} className={styles.quoteAvatar} />
        <TruncatedText as="span" text={name} clickable className={styles.quoteName}>{name}</TruncatedText>
        {quoted.author.username ? <TruncatedText as="span" text={`@${quoted.author.username}`} clickable className={styles.quoteHandle}>@{quoted.author.username}</TruncatedText> : null}
      </span>
      <TruncatedText as="span" text={text} clickable lines={3} className={styles.quoteText}>{text}</TruncatedText>
    </a>
  );
}

/** Mock header row `px-4 pt-2.5 flex items-center gap-2 text-[13px]`: kind icon and reason. */
export function PostCardHeader({ icon, children, trailing }: { icon: ReactNode; children: ReactNode; trailing?: ReactNode }) {
  return <header className={styles.header} data-post-card-header>
    <span className={styles.headerIcon}>{icon}</span>
    <span className={styles.headerText}>{children}</span>
    {trailing ? <span className={styles.headerTrailing}>{trailing}</span> : null}
  </header>;
}

/** The post's five counters in one row: replies, reposts, likes, bookmarks, views. The parent post and our own sent reply render it the same way; an unknown counter is an em dash with its label, or hidden without one. */
function EngageMetricRow({ metrics, unknownMetricLabel }: { metrics: EngagePost['public_metrics']; unknownMetricLabel?: (metric: string) => string }) {
  const t = useTranslations('dashboard.feeds.card');
  const metricRow: ReadonlyArray<{ key: string; icon: ReactNode; value: number | null; label: string }> = [
    { key: 'replies', icon: <MessageCircle size={16} aria-hidden="true" />, value: metrics.reply_count, label: 'replies' },
    { key: 'reposts', icon: <Repeat2 size={16} aria-hidden="true" />, value: metrics.retweet_count, label: 'reposts' },
    { key: 'likes', icon: <Heart size={16} aria-hidden="true" />, value: metrics.like_count, label: 'likes' },
    { key: 'bookmarks', icon: <Bookmark size={16} aria-hidden="true" />, value: metrics.bookmark_count, label: 'bookmarks' },
    { key: 'views', icon: <BarChart2 size={16} aria-hidden="true" />, value: metrics.impression_count, label: 'views' },
  ];
  return <ul className={styles.metrics} data-post-card-metrics>
    {metricRow.map((metric) => metric.value === null && !unknownMetricLabel ? null : (
      <li key={metric.key} className={styles.metric} data-metric={metric.key} aria-label={metric.value === null ? unknownMetricLabel?.(metric.label) : t(metric.label, { count: metric.value })}>
        {metric.icon}
        {metric.value === null ? '—' : formatCompactCount(metric.value)}
      </li>
    ))}
  </ul>;
}

/** The post itself (avatar, name row, text, media, quote, metrics): the body of the card and of the bare post-only variant. */
function EngagePostBody({ post, now, avatarUrl, authorProfileHref, replyingTo, unknownMetricLabel, showMetrics = true, timeLabel, identityPending, badgePending = false, menu, leading, clampChars, rawText = false, showFullText = false }: {
  post: EngagePost;
  /** The characters shown before More (the card's default clamp when absent). */
  clampChars?: number;
  /** Show the whole text with no More control (the chat's answers). */
  showFullText?: boolean;
  /** The author's own text, shown exactly as written: no provider entity decoding (a composed post, not a provider post). */
  rawText?: boolean;
  now: number;
  avatarUrl?: string | null;
  authorProfileHref?: string | null;
  replyingTo?: string | null;
  unknownMetricLabel?: (metric: string) => string;
  showMetrics?: boolean;
  /** A surface's own time text in place of the relative time (the composer's scheduled time). */
  timeLabel?: string | null;
  /** The author's identity is still loading: the head paints pending bars in its final layout. */
  identityPending?: boolean;
  /** The card's ⋮ menu on the author row (menuOnAuthorRow); absent = the menu sits at the card's top-right corner. */
  menu?: ReactNode;
  /** A control the body carries first, before the avatar (the composer's select checkbox on a thread's root block). */
  leading?: ReactNode;
  /** The author's badge state is not known yet: the identity line holds a badge-sized skeleton in the badge's slot. */
  badgePending?: boolean;
}) {
  const t = useTranslations('dashboard.feeds.card');
  const author = post.author;
  const name = author.name ?? author.username ?? '';
  const fullText = (rawText ? post.text : decodeProviderText(post.text)) ?? '';
  const [expanded, setExpanded] = useState(false);
   
  const textRef = useRef<HTMLParagraphElement>(null);
  const fromHeight = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = textRef.current;
    const from = fromHeight.current;
    fromHeight.current = null;
    if (!el || from === null || typeof el.animate !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const to = el.getBoundingClientRect().height;
    el.style.overflow = 'hidden';
    const motion = el.animate([{ height: `${from}px`, opacity: 0.6 }, { height: `${to}px`, opacity: 1 }], { duration: 220, easing: 'ease-out' });
    motion.onfinish = () => { el.style.overflow = ''; };
  }, [expanded]);
  const toggle = () => {
    fromHeight.current = textRef.current?.getBoundingClientRect().height ?? null;
    setExpanded((value) => !value);
  };
  const clamp = showFullText ? { text: fullText, clamped: false } : clampPostText(fullText, clampChars, clampChars !== undefined);
  const elapsed = elapsedSince(post.created_at, now);
  const elapsedLabel = timeLabel !== undefined ? timeLabel : elapsed === null
    ? null
    : elapsed.unit === 'now'
      ? t('justNow')
      : t(elapsed.unit === 'minutes' ? 'minutesAgo' : elapsed.unit === 'hours' ? 'hoursAgo' : 'daysAgo', { count: elapsed.count });
  const shownAvatar = avatarUrl !== undefined ? avatarUrl : safeHttpUrl(author.profile_image_url);
  // One profile link for the avatar and the name row on every post card: the author's X profile. Home passes its own href, which wins.
  const profileHref = authorProfileHref ?? xProfileUrl(author.username);
  const avatar = <ProfileAvatar avatarUrl={shownAvatar} fallback={name.slice(0, 1).toUpperCase()} className={styles.avatar} href={profileHref} label={t('openProfile')} />;
  // The name row is the shared identity head (IdentityLine): its name and handle link to the same profile, opening in a new tab.
  const head = <IdentityLine
    name={name}
    handle={author.username ?? null}
    verified={badgePending ? null : Boolean(author.is_blue_verified)}
    time={elapsedLabel ? { label: elapsedLabel, dateTime: post.created_at ?? undefined } : null}
    pending={identityPending}
    link={profileHref ? { href: profileHref, target: '_blank', rel: OUTBOUND_REL } : undefined}
    className={styles.identity}
    data-post-card-head
  />;
  return <div className={styles.post} data-engage-post-body>
    {leading}
    <span className={styles.avatarLink} data-post-card-avatar>{avatar}</span>
    <div className={styles.body}>
      {menu ? <div className={styles.headRow}>{head}{menu}</div> : head}
      {replyingTo ? <div className={styles.replyingTo}>{t('replyingTo')} <span>@{replyingTo}</span></div> : null}
      <p ref={textRef} className={styles.text} data-post-card-text data-expanded={expanded || undefined}>
        <PostText text={expanded ? fullText : clamp.text} post={{ entities: post.entities, media: post.media, quoted: post.quoted_tweet !== null }} />
        {clamp.clamped ? <span className={styles.moreRow}><Button variant="link" aria-expanded={expanded} onClick={toggle}>{expanded ? t('less') : t('more')}</Button></span> : null}
      </p>
      <PostMedia post={post} />
      {post.quoted_tweet ? <QuotedBlock quoted={post.quoted_tweet} /> : null}
      {showMetrics ? <EngageMetricRow metrics={post.public_metrics} unknownMetricLabel={unknownMetricLabel} /> : null}
    </div>
  </div>;
}

/** The bare post for a host that brings its own frame (Home's Top Post): the post body only, with no article, border, background, header, ⋮ menu or reply block. */
export function EngagePostOnly({ post, now, avatarUrl, authorProfileHref, unknownMetricLabel, className, showMetrics, clampChars, rawText }: {
  post: EngagePost;
  clampChars?: number;
  rawText?: boolean;
  now: number;
  avatarUrl?: string | null;
  authorProfileHref?: string | null;
  unknownMetricLabel?: (metric: string) => string;
  className?: string;
  /** Home's Top Post passes false: its views are already the header value, so the metrics row is not repeated. */
  showMetrics?: boolean;
}) {
  return <div className={className} data-engage-post-only>
    <EngagePostBody post={post} now={now} avatarUrl={avatarUrl} authorProfileHref={authorProfileHref} unknownMetricLabel={unknownMetricLabel} showMetrics={showMetrics} clampChars={clampChars} rawText={rawText} />
  </div>;
}

export function EngagePostCard({ post, now, viewer, hide, sent = null, dimSent = true, replied = false, markProjectId, onAnswered, mention = false, showReply = true, showMenu = true, menuActions, menuLead, showMetrics = true, showFullText = false, timeLabel, unknownMetricLabel, permalink: replyPermalink,
  header, reply, replyingTo, avatarUrl, authorProfileHref, enter = false, footer, identityAction, identityPending, badgePending = false, menuOnAuthorRow = false, className, ownReplyId, cardId, cardKind, ariaLabelledBy, bodyPlaceholder = null, thread, leading, menuTail }: {
  post: EngagePost;
  /** A multi-post thread's further posts, in order, after `post`: each is its own block under the one card, with its own identity, media and footer (a pending photo's box). The metrics row, the ⋮ menu and the identity action stay on `post`. */
  thread?: { post: EngagePost; footer?: ReactNode }[];
  now: number;
  viewer?: FeedViewer;
  /** The ⋮ Hide item, one config per surface: Home's Dismiss, Mentions' author hide. Absent = no Hide item (Feeds, My Replies). */
  hide?: { label: string; disabled?: boolean; onSelect: () => void };
  /** The reply we already sent: the card shows it and mounts no editor (CHANGE 52). */
  sent?: SentReply | null;
  /** A loading body (the shared body skeleton) in place of the post body. Only this slot changes when the post lands: the card, its menu slot and the sent block stay mounted. */
  bodyPlaceholder?: ReactNode;
  /** Whether a sent card dims (Home and Mentions: yes; My Replies keeps the standard card surface: no). */
  dimSent?: boolean;
  /** The server already knows this post as replied, with no sent block to show (Feeds with Hide replied off, the pasted post): the card dims. */
  replied?: boolean;
   
  markProjectId?: string;
  onAnswered?: (result: NativeReplyResult, text: string) => void;
  mention?: boolean;
  showReply?: boolean;
  showMenu?: boolean;
  /** Replaces the default ⋮ items (the composer's post actions). Absent = Open post, Open profile, and Hide where the surface has one. */
  menuActions?: ActionMenuItem[];
  /** Items placed first in the ⋮ menu, before the default items (or before `menuActions`). Absent = none. */
  menuLead?: ActionMenuItem[];
  /** Items placed last in the ⋮ menu, after the default items (or after `menuActions`). Absent = none. */
  menuTail?: ActionMenuItem[];
  /** A control the root block carries first (the composer's select checkbox); it sits on the first block only. Absent = none. */
  leading?: ReactNode;
  /** An action shown in the top-right corner before the ⋮ (the composer's Failed badge). Absent = none. */
  identityAction?: ReactNode;
  /** The metrics row. Surfaces without real metrics pass false (no fake zeros). */
  showMetrics?: boolean;
  /** Display the complete post body with no More control. The feed clamp is the default. */
  showFullText?: boolean;
  /** The identity line's time text when a surface has its own (the composer's scheduled time); absent = relative time from created_at. */
  timeLabel?: string | null;
  /** The author's identity is still loading (Mentions): the head paints pending bars in its final layout until it resolves. */
  identityPending?: boolean;
  /** The author's badge state is not known yet (a mention's badge arrives later): the badge slot holds a skeleton, never an absent badge. */
  badgePending?: boolean;
  unknownMetricLabel?: (metric: string) => string;
  /** The post's X permalink for the default Open post item. Absent = the status URL built from the post id; null = no permalink is known, so Open post is disabled. */
  permalink?: string | null;
  /** Home reason row (PostCardHeader). */
  header?: ReactNode;
  /** Mentions (and Home mention cards): the ⋮ menu sits on the author row at the right, below the quote box. Absent = top-right corner. */
  menuOnAuthorRow?: boolean;
  /** A surface-owned reply area in place of the default ReplyBlock (Home's prepared-draft mode). */
  reply?: ReactNode;
  /** Mock "Replying to @handle" line under the name row. */
  replyingTo?: string | null;
  /** Overrides the author's avatar (the own-post card shows the connected account). */
  avatarUrl?: string | null;
  /** Opt-in: the avatar links to this author profile (Home). Absent = inert avatar on every other surface. */
  authorProfileHref?: string | null;
  /** Mock `motion-safe:animate-feed-card-in` entrance. */
  enter?: boolean;
  footer?: ReactNode;
  className?: string;
  ownReplyId?: string;
  cardId?: string;
  /** Home card kind (mentions | niche | own), a stable hook for parity probes. */
  cardKind?: string;
  ariaLabelledBy?: string;
}) {
  const t = useTranslations('dashboard.feeds.card');
  const author = post.author;
  const name = author.name ?? author.username ?? '';
  const permalink = replyPermalink === null ? null : (replyPermalink ?? xPostUrl(author.username, post.id));
  const profileHref = authorProfileHref ?? xProfileUrl(author.username);
   
  const markProject = showReply ? markProjectId ?? viewer?.projectId ?? null : null;
  const mark = useRepliedMarks(markProject).marks.get(post.id) ?? null;
  const dimmed = Boolean(sent && dimSent) || replied || mark !== null;
  // Undo is offered only for an opened X reply window: a native or server-confirmed reply is the answer.
  const notReplied: ActionMenuItem[] = markProject && mark?.source === 'intent' && !sent && !replied
    ? [{ id: 'not-replied', label: t('notReplied'), icon: <Undo2 size={16} />, onSelect: () => unmarkReplied(markProject, post.id) }] : [];
  // The one ⋮ menu on every post card: the surface's lead items, then Open post, Open profile, then Hide only where the surface can hide.
  const menuItems: ActionMenuItem[] = [...(menuLead ?? []), ...(menuActions ?? [
    { id: 'post', label: t('openPost'), icon: <ExternalLink size={16} />, disabled: permalink === null, onSelect: () => { if (permalink) window.open(permalink, '_blank', 'noopener,noreferrer'); } },
    { id: 'profile', label: t('openProfile'), icon: <UserRound size={16} />, disabled: profileHref === null, onSelect: () => { if (profileHref) window.open(profileHref, '_blank', 'noopener,noreferrer'); } },
    ...(hide ? [{ id: 'hide', label: hide.label, icon: <EyeOff size={16} />, disabled: hide.disabled, onSelect: hide.onSelect }] : []),
  ]), ...notReplied, ...(menuTail ?? [])];
  // The ⋮ menu (and the composer's identity action) in one place; on the author row it is an in-flow child, else the absolute corner.
  const renderMenu = (onAuthorRow: boolean) => (showMenu || identityAction ? <div className={onAuthorRow ? `${styles.cardMenu} ${styles.cardMenuInline}` : styles.cardMenu}>
    {identityAction}
    {showMenu ? <ActionMenu
      items={menuItems}
      trigger={(
        <button type="button" className={styles.menuButton} aria-label={t('actions')}>
          <EllipsisVertical size={16} aria-hidden="true" />
        </button>
      )}
    /> : null}
  </div> : null);
  // One block per post: the root carries the metrics, the author-row menu, the leading control and the reply context; a further thread post carries only its own identity and media. Each block keeps its own footer.
  const threaded = Boolean(thread?.length) && bodyPlaceholder == null;
  const blocks = [{ post, footer }, ...(thread ?? [])].map((block, index) => ({
    id: block.post.id,
    footer: block.footer,
    body: <EngagePostBody post={block.post} now={now} avatarUrl={avatarUrl} authorProfileHref={authorProfileHref} replyingTo={index === 0 ? replyingTo : null} unknownMetricLabel={unknownMetricLabel} showMetrics={showMetrics && index === 0} showFullText={showFullText} timeLabel={timeLabel} identityPending={identityPending} badgePending={badgePending} menu={menuOnAuthorRow && index === 0 ? renderMenu(true) : undefined} leading={index === 0 ? leading : undefined} />,
  }));
  const card = (
    <article className={`${styles.card} ${className ?? ''}`} data-engage-card data-home-card={cardId} data-card-kind={cardKind} data-my-reply-post={ownReplyId} data-feed-post={!mention && !ownReplyId && !cardId ? post.id : undefined} data-identity-action={identityAction ? '' : undefined}
      data-mention-post={mention ? post.id : undefined} data-without-reply={!showReply || undefined} data-replied={dimmed ? '' : undefined} aria-label={ariaLabelledBy ? undefined : name} aria-labelledby={ariaLabelledBy} tabIndex={cardId ? -1 : undefined}>
      {/* The dim overlay is not announced: a replied card without a sent block says so to assistive technology. */}
      {dimmed && !sent ? <span className="visually-hidden">{t('repliedState')}</span> : null}
      {header}
      {menuOnAuthorRow ? null : renderMenu(false)}
      {bodyPlaceholder ?? (threaded ? <div className={threadStyles.thread}>{blocks.map(({ id, body, footer: blockFooter }, index) => <div key={id} className={index > 0 ? threadStyles.separated : undefined}>{body}{blockFooter}</div>)}</div> : blocks[0]!.body)}
      {sent ? <SentReplyBlock sent={sent} now={now} unknownMetricLabel={unknownMetricLabel} /> : (reply ?? (showReply && viewer ? <ReplyBlock target={{ surface: mention ? 'mentions' : 'feeds', postId: post.id, authorHandle: post.author.username, authorName: post.author.name, text: post.text, quotedText: post.quoted_tweet?.text, quotedAuthorHandle: post.quoted_tweet?.author.username ?? null }} viewer={viewer} onAnswered={onAnswered} /> : null))}
      {threaded ? null : footer}
    </article>
  );
  return enter ? <div className={styles.enter}>{card}</div> : card;
}

/** Our sent reply, in the own-reply layout: our avatar and name, the time, the text and, when passed, our stored metric row. */
function SentReplyBlock({ sent, now, unknownMetricLabel }: { sent: SentReply; now: number; unknownMetricLabel?: (metric: string) => string }) {
  const t = useTranslations('dashboard.feeds.card');
  const name = sent.author.name ?? sent.author.handle ?? '';
  const elapsed = sent.sentAt ? elapsedSince(sent.sentAt, now) : null;
  const elapsedLabel = elapsed === null
    ? null
    : elapsed.unit === 'now'
      ? t('justNow')
      : t(elapsed.unit === 'minutes' ? 'minutesAgo' : elapsed.unit === 'hours' ? 'hoursAgo' : 'daysAgo', { count: elapsed.count });
  const sentHref = xProfileUrl(sent.author.handle ?? null);
  return <div className={`${styles.sent} ${threadStyles.separated}`} data-sent-reply>
    <ProfileAvatar avatarUrl={sent.author.avatarUrl} fallback={name.slice(0, 1).toUpperCase()} className={styles.avatar} href={sentHref} label={t('openProfile')} />
    <div className={styles.sentBody}>
      <IdentityLine name={name} handle={sent.author.handle ?? null} verified={sent.author.verified} link={sentHref ? { href: sentHref, target: '_blank', rel: OUTBOUND_REL } : undefined} time={elapsedLabel ? { label: elapsedLabel, dateTime: sent.sentAt ?? undefined } : null} />
      <p className={styles.text}>{sent.text ?? t('sentLabel')}</p>
      {sent.metrics ? <EngageMetricRow metrics={sent.metrics} unknownMetricLabel={unknownMetricLabel} /> : null}
    </div>
  </div>;
}
