'use client';

import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { LayoutGroup, MotionConfig, motion, useReducedMotion, type Transition } from 'motion/react';
import { Skeleton } from '@/components/ui/skeleton';
import { UserGroupIcon } from '@/components/ui/user-group-icon';
import { ViewIcon } from '@/components/ui/view-icon';
import { Award05Icon } from '@/components/ui/award-05-icon';
import { BarChartIcon } from '@/components/ui/bar-chart-icon';
import { FavouriteIcon } from '@/components/ui/favourite-icon';
import { ReplyIcon } from '@/components/ui/reply-icon';
import { RepostIcon } from '@/components/ui/repost-icon';
import { BookmarkIcon } from '@/components/ui/bookmark-icon';
import { cn } from '@/lib/utils';
import { ChartSvg, type ChartPoint } from './gain-chart';
import type { FollowerAvatar } from '@/lib/x-analytics/follower-avatars';
import { ProfileAvatar } from '@/components/dash/account/profile-avatar';
import { Hint } from '@/components/ui/tooltip';
import { TruncatedText } from '@/components/ui/truncated-text';
import { EngagePostOnly, type EngagePost } from '@/components/dash/engage/engage-post-card';
import styles from './home-metric-stack.module.css';

/** The metric label and value: motion elements with a layout morph, forwarding refs so TruncatedText can measure and hint them. */
const LayoutSpan = forwardRef<HTMLSpanElement, ComponentProps<typeof motion.span>>(function LayoutSpan(props, ref) {
  return <motion.span layout ref={ref} {...props} />;
});
const LayoutDiv = forwardRef<HTMLDivElement, ComponentProps<typeof motion.div>>(function LayoutDiv(props, ref) {
  return <motion.div layout ref={ref} {...props} />;
});

export type MetricId = 'followers' | 'impressions' | 'topPost' | 'engagements' | 'posts' | 'likes' | 'reposts' | 'replies' | 'bookmarks';
type IconComponent = (props: { size?: number; className?: string }) => ReactNode;

/** The metric list: the only place that names the metrics, their order and their icons. Data content comes from the parent. */
export const HOME_METRIC_CONFIG: readonly { id: MetricId; Icon: IconComponent }[] = [
  { id: 'followers', Icon: UserGroupIcon },
  { id: 'impressions', Icon: ViewIcon },
  { id: 'topPost', Icon: Award05Icon },
  { id: 'engagements', Icon: FavouriteIcon },
  { id: 'posts', Icon: BarChartIcon },
  { id: 'likes', Icon: FavouriteIcon },
  { id: 'reposts', Icon: RepostIcon },
  { id: 'replies', Icon: ReplyIcon },
  { id: 'bookmarks', Icon: BookmarkIcon },
];

const iconFor = (id: MetricId): IconComponent => HOME_METRIC_CONFIG.find((entry) => entry.id === id)!.Icon;

type Palette = { surface: string; accent: string; text: string; muted: string; chip: string; negative: string };

/** The one metric palette (founder decision 2026-10-13, final: tinted). Our own tokens: each card is a dark surface tinted by its metric's accent, the accent on the icon and the % chip. */
const METRIC_PALETTE: Record<MetricId, Palette> = {
  followers: { surface: 'color-mix(in srgb, var(--accent) 14%, var(--surface))', accent: 'var(--accent)', text: 'var(--text)', muted: 'var(--muted)', chip: 'color-mix(in srgb, var(--accent) 18%, transparent)', negative: 'var(--error)' },
  impressions: { surface: 'color-mix(in srgb, var(--info) 14%, var(--surface))', accent: 'var(--info)', text: 'var(--text)', muted: 'var(--muted)', chip: 'color-mix(in srgb, var(--info) 18%, transparent)', negative: 'var(--error)' },
  topPost: { surface: 'color-mix(in srgb, var(--decorative-gold) 14%, var(--surface))', accent: 'var(--decorative-gold)', text: 'var(--text)', muted: 'var(--muted)', chip: 'color-mix(in srgb, var(--decorative-gold) 18%, transparent)', negative: 'var(--error)' },
  posts: { surface: 'color-mix(in srgb, var(--c-threads) 14%, var(--surface))', accent: 'var(--c-threads)', text: 'var(--text)', muted: 'var(--muted)', chip: 'color-mix(in srgb, var(--c-threads) 18%, transparent)', negative: 'var(--error)' },
  engagements: { surface: 'color-mix(in srgb, var(--c-instagram) 14%, var(--surface))', accent: 'var(--c-instagram)', text: 'var(--text)', muted: 'var(--muted)', chip: 'color-mix(in srgb, var(--c-instagram) 18%, transparent)', negative: 'var(--error)' },
  likes: { surface: 'color-mix(in srgb, var(--error) 14%, var(--surface))', accent: 'var(--error)', text: 'var(--text)', muted: 'var(--muted)', chip: 'color-mix(in srgb, var(--error) 18%, transparent)', negative: 'var(--error)' },
  reposts: { surface: 'color-mix(in srgb, var(--success) 14%, var(--surface))', accent: 'var(--success)', text: 'var(--text)', muted: 'var(--muted)', chip: 'color-mix(in srgb, var(--success) 18%, transparent)', negative: 'var(--error)' },
  replies: { surface: 'color-mix(in srgb, var(--warning) 14%, var(--surface))', accent: 'var(--warning)', text: 'var(--text)', muted: 'var(--muted)', chip: 'color-mix(in srgb, var(--warning) 18%, transparent)', negative: 'var(--error)' },
  bookmarks: { surface: 'color-mix(in srgb, var(--accent) 14%, var(--surface))', accent: 'var(--accent)', text: 'var(--text)', muted: 'var(--muted)', chip: 'color-mix(in srgb, var(--accent) 18%, transparent)', negative: 'var(--error)' },
};

export type MetricChip = { text: string; negative: boolean; title: string };

/** Window comparison: the current window and the same window one week earlier, aligned by index. */
export interface MetricChart {
  days: readonly string[];
  current: readonly (number | null)[];
  /** Null while the previous window is not loaded or not meaningful: the chart then draws the current series alone. */
  previous: readonly (number | null)[] | null;
  /** The previous window is being read: the chart area shows a skeleton, with no layout change. */
  previousLoading: boolean;
  labels: { current: string; previous: string };
   
  basisLabel?: string | null;
}

export type MetricModel = {
  id: MetricId;
  /** The visible heading (row 1 of every card). */
  label: string;
  /** The accessible name: the same string the tiles used before this change. */
  ariaLabel: string;
  /** The value line. `null` while loading: the value shimmers, the rest of the card is real. */
  value: string | null;
  chip?: MetricChip | null;
  /** The explanation line in the expanded card's foot (left of Details); nothing is shown when absent. */
  caption?: string;
  truncate?: boolean;
   
  avatars?: readonly FollowerAvatar[];
  /** Analytics: the words beside the avatar stack (latest followers); Home shows the stack alone. */
  avatarsLabel?: string;
  /** Views (impressions) or interactions (engagements) over the window: the expanded chart, and the collapsed cell's background. */
  chart?: MetricChart | null;
  /** Interaction cards: draw the chart whenever the series has an observed day, even when flat (all 0); other cards draw only a drawable series. */
  chartShowsFlat?: boolean;
   
  chartNote?: string | null;
  /** Top Post: the own top post as the shared post card. Expanded, it is the body of the card (its foot opens it on X); collapsed, its background. */
  post?: { post: EngagePost; now: number; avatarUrl?: string | null; href?: string | null } | null;
};

/** One spring for the whole stack (the missions rows' damping family); reduced motion makes every move instant. */
const MORPH: Transition = { type: 'spring', stiffness: 380, damping: 34, mass: 1 };

/** Decorative follower avatars behind a collapsed cell: at most this many. */
const AVATAR_BACKDROP = 6;

/**
 * Collapsed (default, and the loading shape): four equal cells in a 2x2 grid.
 * Expanded (after a tap on a cell): the chosen card big, the other three in a row. Both fill the same 270px
 * (the missions list height), so the Home block keeps the missions card height in either state.
 * Expanded state is never persisted: every load starts collapsed.
 */
export function HomeMetricStack({ metrics, scope = 'home', detailsLabel, openLabel, onDetails, onPrewarm }: {
  metrics: readonly MetricModel[];
  /** Scopes the shared layout identity: a stack animates only within itself, never into a card of another page or block. */
  scope?: string;
  detailsLabel?: string;
  openLabel?: string;
  /** Absent on a surface with no details target: the expanded card then shows no Details button. */
  onDetails?(): void;
  /** Called when a cell is hovered, focused or pressed: the parent may start reading that metric's previous window. */
  onPrewarm?(id: MetricId): void;
}) {
  const reduce = useReducedMotion() ?? false;
   
  const [expandedId, setExpandedId] = useState<MetricId>('impressions');
  const expanded = metrics.find((metric) => metric.id === expandedId) ?? metrics[0] ?? null;
  // A morph (expand, collapse or switch) runs about as long as the spring settles: hover lifts stay off until it ends.
  const [morphing, setMorphing] = useState(false);
  const firstRender = useRef(true);
  useEffect(() => {
    if (firstRender.current) { firstRender.current = false; return; }
    setMorphing(true);
    const timer = window.setTimeout(() => setMorphing(false), 380);
    return () => window.clearTimeout(timer);
  }, [expandedId]);

  const stackRef = useRef<HTMLDivElement>(null);
  useIdleWhenHidden(stackRef);

  return <LayoutGroup id={scope}>
    <MotionConfig transition={reduce ? { duration: 0 } : MORPH}>
      <div ref={stackRef} className={styles.stack} data-home-metrics data-state={expanded ? 'expanded' : 'collapsed'} data-morphing={morphing || undefined}>
        {/* One persistent card per metric (74a): the variant changes its data-size, so the same element morphs between cell, small and big. */}
        {metrics.map((metric) => <MetricCard key={metric.id} metric={metric} Icon={iconFor(metric.id)} colors={METRIC_PALETTE[metric.id]}
          scope={scope} variant={!expanded ? 'cell' : metric.id === expanded.id ? 'big' : 'small'}
          onSelect={() => setExpandedId(metric.id)} detailsLabel={detailsLabel} openLabel={openLabel} onDetails={onDetails} onPrewarm={onPrewarm} />)}
      </div>
    </MotionConfig>
  </LayoutGroup>;
}

/**
 * A series is drawn only when it says something: at least three observed values and not all equal.
 * Used for every chart and background, so nothing flat or near-empty is ever painted.
 */
export function isDrawableSeries(values: readonly (number | null)[] | null | undefined): boolean {
  if (!values) return false;
  const observed = values.filter((value): value is number => value !== null);
  return observed.length >= 3 && Math.min(...observed) !== Math.max(...observed);
}

function chartPointsOf(chart: MetricChart, values: readonly (number | null)[]): ChartPoint[] {
  return chart.days.map((day, index) => ({ day, value: values[index] ?? null }));
}

/** Follower stack geometry (home-metric-stack.module.css .followers): a 22px avatar, each next one overlaps by 5px, 4px padding each side. */
const FOLLOWER_SIZE = 22;
const FOLLOWER_STEP = 17;
const FOLLOWER_PADDING = 8;

/** How many whole avatars fit in a stack of this width. Never a partial one. */
function followersFit(width: number): number {
  const usable = width - FOLLOWER_PADDING;
  return usable < FOLLOWER_SIZE ? 0 : 1 + Math.floor((usable - FOLLOWER_SIZE) / FOLLOWER_STEP);
}


/** Pauses the decorative animations under a ref while it is off-screen or the tab is hidden (data-idle; the CSS pauses them). */
function useIdleWhenHidden(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let inView = true;
    const apply = () => { if (inView && !document.hidden) node.removeAttribute('data-idle'); else node.setAttribute('data-idle', ''); };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => { inView = entry?.isIntersecting ?? true; apply(); });
    observer?.observe(node);
    document.addEventListener('visibilitychange', apply);
    apply();
    return () => { observer?.disconnect(); document.removeEventListener('visibilitychange', apply); };
  }, [ref]);
}

/** The dimmed Top Post scrolls slowly inside its frame. The travel is only the overflow (post height minus frame height), so the post never scrolls fully out of the frame; before the frame has a height the travel is zero. */
function PostScroll({ children }: { children: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const f = frame.current;
    const b = body.current;
    if (!f || !b) return;
    const measure = () => {
      const frameHeight = f.getBoundingClientRect().height;
      const travel = frameHeight > 0 ? Math.max(0, b.getBoundingClientRect().height - frameHeight) : 0;
      b.style.setProperty('--scroll-travel', `${-travel}px`);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(f);
    observer?.observe(b);
    return () => observer?.disconnect();
  }, []);
  return <div ref={frame} className={styles.postScrollFrame}><div ref={body} className={styles.postScroll}>{children}</div></div>;
}

 
function FollowerStack({ avatars }: { avatars: readonly FollowerAvatar[] }) {
  const list = useRef<HTMLUListElement>(null);
  const [fit, setFit] = useState(avatars.length);
  useLayoutEffect(() => {
    const element = list.current;
    if (!element) return;
    const measure = () => setFit(Math.min(avatars.length, followersFit(element.clientWidth)));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [avatars.length]);
  return <ul ref={list} className={styles.followers}>
    {avatars.slice(0, fit).map((avatar, index) => <li key={avatar.id} style={{ '--i': index } as CSSProperties}>
      <Hint label={avatar.name ? `${avatar.name} (@${avatar.userName})` : `@${avatar.userName}`}>
        <a href={`https://x.com/${avatar.userName}`} target="_blank" rel="noopener noreferrer" className={styles.follower}
          aria-label={`@${avatar.userName}`}
          onClick={(event: MouseEvent<HTMLAnchorElement>) => event.stopPropagation()}>
          <ProfileAvatar avatarUrl={avatar.avatarUrl} fallback={avatar.userName.charAt(0).toUpperCase()} className={styles.followerImg} />
        </a>
      </Hint>
    </li>)}
  </ul>;
}

/**
 * The collapsed cell's decorative background, one layer, low contrast and never interactive:
 * the views or interactions window (the same chart as the expanded card, no axes), the follower avatars,
 * or the top post card. Nothing when the data does not support one.
 */
function CellBackdrop({ metric }: { metric: MetricModel }) {
  if (metric.post) {
    return <div className={cn(styles.backdrop, styles.postBackdrop)} aria-hidden="true" inert>
      <PostScroll>
        <EngagePostOnly post={metric.post.post} now={metric.post.now} avatarUrl={metric.post.avatarUrl} showMetrics={false} />
      </PostScroll>
    </div>;
  }
  if (metric.avatars?.length) {
    return <ul className={cn(styles.backdrop, styles.avatarBackdrop)} aria-hidden="true">
      {metric.avatars.slice(0, AVATAR_BACKDROP).map((avatar, index) => <li key={avatar.id} style={{ '--i': index } as CSSProperties}>
        <ProfileAvatar avatarUrl={avatar.avatarUrl} fallback="" className={styles.avatarBackdropImg} />
      </li>)}
    </ul>;
  }
  const chart = metric.chart;
  if (chart && (metric.chartShowsFlat || isDrawableSeries(chart.current))) {
    return <div className={cn(styles.backdrop, styles.chartBackdrop)} aria-hidden="true">
      <ChartSvg points={chartPointsOf(chart, chart.current)} mode="line" timezone="UTC" resetKey={metric.id} mini
        window={{ previous: chart.previous && isDrawableSeries(chart.previous) ? chartPointsOf(chart, chart.previous) : null, labels: chart.labels }} />
    </div>;
  }
  return null;
}


type Variant = 'cell' | 'small' | 'big';

/**
 * One metric card (74a): a single persistent element per metric, whatever its variant. The body is one shared structure
 * (head: icon, label, value, chip; middle: the chart or the Top Post, big only; foot: avatars or caption and Details, big
 * only). The variant is `data-size` on the card and CSS lays it out, so padding, type sizes and line heights are transitions
 * on this same element. Big is a region that collapses on a tap; cell and small are buttons that expand on a tap.
 */
function MetricCard({ metric, scope, Icon, colors, variant, onSelect, onCollapse, detailsLabel, openLabel, onDetails, onPrewarm }: {
  metric: MetricModel;
  scope: string;
  Icon: IconComponent;
  colors: Palette;
  variant: Variant;
  onSelect?(): void;
  onCollapse?(): void;
  detailsLabel?: string;
  openLabel?: string;
  onDetails?(): void;
  onPrewarm?(id: MetricId): void;
}) {
  const big = variant === 'big';
  const style = {
    '--metric-surface': colors.surface, '--metric-accent': colors.accent, '--metric-text': colors.text,
    '--metric-muted': colors.muted, '--metric-chip': colors.chip, '--metric-negative': colors.negative,
  } as CSSProperties;
  // The chip's accessible title is visually hidden text inside the chip; the text itself stays queryable on its own.
  const chip = metric.chip ? <span className={styles.pct} title={metric.chip.title} data-negative={metric.chip.negative || undefined}>
    <span>{metric.chip.text}</span><span className={styles.srOnly}> {metric.chip.title}</span>
  </span> : null;
   
  const drawn = metric.chart && (metric.chartShowsFlat || isDrawableSeries(metric.chart.current)) ? metric.chart : null;
  const chart = big ? drawn : null;
  // Every card state shows the one annotation of its series: the basis name, or the history start where no chart exists yet.
  const cellNote = drawn?.basisLabel ?? metric.chartNote ?? null;
  const topPostBig = big && metric.id === 'topPost';
  const valueSkeleton = big ? styles.valuePendingBig : variant === 'small' ? styles.valuePendingSmall : styles.valuePending;
  const value = metric.value === null ? <Skeleton className={valueSkeleton} /> : metric.value;
  const middle = !big ? null : topPostBig
    ? <div className={styles.postFill}>
        {metric.post ? <PostScroll><EngagePostOnly post={metric.post.post} now={metric.post.now} avatarUrl={metric.post.avatarUrl} showMetrics={false} /></PostScroll> : <Skeleton className={styles.postFillPending} />}
      </div>
    : <div className={styles.chartSlot}>
        {metric.value === null ? <Skeleton className={styles.chartPending} />
          : chart ? chart.previousLoading ? <Skeleton className={styles.chartPending} /> : <ChartSvg points={chartPointsOf(chart, chart.current)}
          mode="line" timezone="UTC" resetKey={metric.id}
          window={{ previous: chart.previous && isDrawableSeries(chart.previous) ? chartPointsOf(chart, chart.previous) : null, labels: chart.labels }} />
          : metric.chartNote ? <div className={styles.chartNote} data-chart-note><TruncatedText text={metric.chartNote} className={styles.noteText}>{metric.chartNote}</TruncatedText></div> : null}
      </div>;
  const foot = !big ? (cellNote ? <div className={cn(styles.caption, styles.note)} data-cell-note><TruncatedText text={cellNote} lines={variant === 'small' ? 2 : undefined} className={styles.noteText}>{cellNote}</TruncatedText></div> : null) : topPostBig ? <>
    {metric.caption ? <div className={cn(styles.caption, styles.note, styles.captionStrong)}><TruncatedText text={metric.caption} clickable className={styles.noteText}>{metric.caption}</TruncatedText></div> : null}
    {metric.post?.href ? <a href={metric.post.href} target="_blank" rel="noopener noreferrer" className={styles.details}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => event.stopPropagation()}>{openLabel}</a> : null}
  </> : <>
    {metric.avatars?.length ? <div className={styles.avatarFoot}><FollowerStack avatars={metric.avatars} />{metric.avatarsLabel ? <span className={styles.caption}>{metric.avatarsLabel}</span> : null}</div> : metric.caption ? <div className={cn(styles.caption, styles.note)} data-truncate={metric.truncate || undefined}><TruncatedText text={metric.caption} clickable className={styles.noteText}>{metric.caption}</TruncatedText></div> : null}
    {chart?.basisLabel ? <div className={cn(styles.caption, styles.note, styles.basisLabel)} data-series-basis><TruncatedText text={chart.basisLabel} className={styles.noteText}>{chart.basisLabel}</TruncatedText></div> : null}
    {onDetails ? <button type="button" className={styles.details} onClick={(event: MouseEvent<HTMLButtonElement>) => { event.stopPropagation(); onDetails?.(); }}>{detailsLabel}</button> : null}
  </>;
  const select = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onSelect?.();
  };
  // Prewarm: hover (not touch), focus and press start the previous-window read; a tap then expands with it ready.
  const prewarm = () => onPrewarm?.(metric.id);
  const loading = metric.value === null;
  return <motion.div layout initial={false} layoutId={loading ? undefined : `${scope}-metric-${metric.id}`} role={big ? 'region' : 'button'} tabIndex={big ? undefined : 0}
    className={styles.card} style={style} aria-label={metric.ariaLabel} data-home-metric={metric.id} data-size={variant} data-has-note={!big && cellNote ? true : undefined}
    onClick={big ? onCollapse : onSelect} onKeyDown={big ? undefined : select}
    onPointerEnter={big ? undefined : (event: PointerEvent<HTMLDivElement>) => { if (event.pointerType !== 'touch') prewarm(); }}
    onPointerDown={big ? undefined : prewarm} onFocus={big ? undefined : prewarm}>
    {big ? null : <CellBackdrop metric={metric} />}
    <motion.div layout="position" className={styles.top}>
      <Icon size={24} className={styles.icon} />
      <div className={styles.meta}>
        <TruncatedText as={LayoutSpan} text={metric.label} clickable className={styles.label}>{metric.label}</TruncatedText>
        {metric.value === null ? <motion.div layout className={styles.value} data-metric-value>{value}</motion.div>
          : <TruncatedText as={LayoutDiv} text={metric.value} clickable className={styles.value} data-metric-value>{metric.value}</TruncatedText>}
      </div>
      {chip}
    </motion.div>
    <div className={styles.middle}>{middle}</div>
    <div className={styles.foot}>{foot}</div>
  </motion.div>;
}
