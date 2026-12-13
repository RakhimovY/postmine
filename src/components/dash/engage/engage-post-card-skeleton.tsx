'use client';




import { Skeleton } from '@/components/ui/skeleton';
import { IdentityLine } from '../account/identity-line';
import styles from './post-card.module.css';
import shape from './engage-post-card-skeleton.module.css';
import threadStyles from './engage-thread.module.css';
// The reply area is the loaded collapsed row (feeds/reply.module.css .collapsedRow): the same classes, bars in its slots.
import replyStyles from '../feeds/reply.module.css';

// Two text rows: the typical loaded card. A 1-line or 3+-line card is content growth, not a skeleton mismatch (DESIGN.md skeleton rule).
const TEXT_LINE_WIDTHS = ['100%', '67%'] as const;
const METRIC_KEYS = [0, 1, 2, 3, 4] as const;

/** The metric row's five shimmer slots, in the loaded row's own classes. */
function MetricsSkeleton() {
  return <ul className={styles.metrics}>
    {METRIC_KEYS.map((key) => (
      <li key={key} className={`${styles.metric} ${shape.metricSlot}`}><Skeleton className={shape.metric} /></li>
    ))}
  </ul>;
}

export function EngagePostBodySkeleton({ metrics = true, lines = TEXT_LINE_WIDTHS.length }: { metrics?: boolean; lines?: number }) {
  return (
    <div className={styles.post}>
      <span className={styles.avatarLink}><Skeleton className={shape.avatar} radius="50%" /></span>
      <div className={styles.body}>
        <IdentityLine name="" handle={null} pending className={shape.headRow} />
        {Array.from({ length: lines }, (_, index) => TEXT_LINE_WIDTHS[index % TEXT_LINE_WIDTHS.length]!).map((width, index) => (
          <div key={index} className={shape.copyRow}><Skeleton className={shape.line} width={width} /></div>
        ))}
        {metrics ? <MetricsSkeleton /> : null}
      </div>
    </div>
  );
}

export function EngagePostCardSkeleton({ reply = true, textLines, metrics = true }: { reply?: boolean; textLines?: number; metrics?: boolean }) {
  return (
    <article className={styles.card} aria-hidden="true" data-engage-card-skeleton>
      <EngagePostBodySkeleton lines={textLines} metrics={metrics} />
      {reply ? (
        <div className={replyStyles.reply}>
          <div className={replyStyles.collapsedRow}>
            <Skeleton className={shape.avatarInline} radius="50%" />
            <Skeleton className={shape.collapsedField} radius="9999px" />
            <Skeleton className={shape.pill} />
          </div>
        </div>
      ) : null}
    </article>
  );
}

/** The shared sent block (the replied card's reply under the post): avatar, name and handle, one text line (a short reply's height), then the own metric row, no editor. */
export function EngagePostSentSkeleton() {
  return (
    <div className={`${styles.sent} ${threadStyles.separated}`} aria-hidden="true">
      <Skeleton className={shape.avatar} radius="50%" />
      <div className={styles.sentBody}>
        <div className={shape.headRow}>
          <Skeleton className={shape.name} />
          <Skeleton className={shape.handle} />
        </div>
        {TEXT_LINE_WIDTHS.slice(0, 1).map((width) => (
          <div key={width} className={shape.copyRow}><Skeleton className={shape.line} width={width} /></div>
        ))}
        <MetricsSkeleton />
      </div>
    </div>
  );
}

/** A loaded My Replies pair: the parent body, then the shared sent block, in one article. */
export function EngagePostThreadSkeleton({ className }: { className?: string }) {
  return (
    <article className={`${styles.card} ${className ?? ''}`} aria-hidden="true" data-engage-card-skeleton>
      <EngagePostBodySkeleton />
      <EngagePostSentSkeleton />
    </article>
  );
}
