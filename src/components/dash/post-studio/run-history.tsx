'use client';

import { isSelfHostOriginPair } from '@/lib/csp';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { MotionItem, usePresentItems } from '@/components/ui/use-presence';
import type { StudioRunStatus } from '@/lib/post-studio/contract';
import { notify } from '@/lib/toast';
import { runStatus } from './runs-client';
import { StatusPill } from './status-pill';
import { StatusFilter } from './status-filter';
import { relativeAgo } from './relative-time';
import { useRuns } from './studio-lists';
import styles from './post-studio.module.css';

const RUN_STATUSES: readonly StudioRunStatus[] = ['done', 'running', 'failed'];
 
const REASON_CODES = ['x_budget_capped', 'insufficient_credits', 'model_failed', 'quality_rejected', 'run_error', 'no_sample',
  'x_not_connected', 'context_unavailable', 'product_missing', 'writer_deleted'] as const;
type ReasonCode = (typeof REASON_CODES)[number];
const isReasonCode = (code: string | null): code is ReasonCode => (REASON_CODES as readonly string[]).includes(code ?? '');



export function RunHistory() {
  const t = useTranslations('dashboard.postStudio');
  const tErrors = useTranslations('dashboard.postStudio.errors');
  const locale = useLocale();
  const [selected, setSelected] = useState<readonly StudioRunStatus[]>(RUN_STATUSES);
  const { slice, loadMore } = useRuns(selected, tErrors('loadFailed'));
  // Only announce a Daily run seen in progress here, never a previous day's result on mount.
  const daily = slice.items.find((run) => run.kind === 'daily');
  const preparing = useRef<string | null>(null);
  useEffect(() => {
    if (daily && preparing.current === daily.id && daily.status === 'done' && runStatus(daily) !== 'done') {
      notify({ type: 'warning', title: t('runs.dailyPartial', { posts: daily.postsDone, target: daily.postsTarget }), id: 'post-studio-daily' });
    }
    preparing.current = daily?.status === 'running' ? daily.id : null;
  }, [daily, t]);
  const [now] = useState(() => Date.now());
  const presented = usePresentItems(slice.items, (run) => run.id);
  const loading = selected.length > 0 && (slice.status === 'idle' || (slice.status === 'loading' && slice.items.length === 0));
  return (
    <section className={styles.block} data-post-studio-runs>
      <div className={styles.historyHead}>
        <h2 className={styles.blockTitle}>{t('runs.title')}</h2>
        <StatusFilter statuses={RUN_STATUSES} selected={selected} onChange={setSelected} label={(status) => status === 'done' ? t('runs.filter.finished') : t(`runs.status.${status}`)}
          allLabel={t('runs.filter.all')} someLabel={(count) => t('runs.filter.some', { count })} />
      </div>
      {!loading && slice.items.length === 0 ? <p className={styles.muted}>{t('runs.filter.empty')}</p> : (
        <div className={styles.runList}>
          {presented.map(({ key, item: run, state, order, exited }) => {
            const minutesAgo = Math.max(0, (now - Date.parse(run.startedAt)) / 60_000);
            const name = run.kind === 'daily' ? t('daily') : (run.writerName ?? '');
            const status = runStatus(run);
            const counts = { posts: run.postsDone, target: run.postsTarget, credits: run.credits };
            const countsKey = isSelfHostOriginPair() ? 'runs.partial' : run.kind === 'daily' ? 'runs.dailyCounts' : run.errorCode === 'not_enough_author_posts' ? 'runs.notEnough' : 'runs.counts';
             
            const reason = run.kind === 'writer' && isReasonCode(run.errorCode) ? t(`runs.reason.${run.errorCode}`) : null;
            const skipped = run.authorSkips.length > 0
              ? t('runs.skipped', { authors: run.authorSkips.map((skip) => `@${skip.handle} (${t(`runs.why.${skip.why}`)})`).join(', ') }) : null;
            return (
              <MotionItem key={key} state={state} order={order} exited={exited}>
                <article className={styles.runCard}>
                  <div className={styles.runMain}>
                    <span className={styles.runTitle}>{name}</span>
                    <span className={styles.runMeta}>{t(countsKey, counts)}</span>
                    {reason ? <span className={styles.runMeta}>{reason}</span> : null}
                    {skipped ? <span className={styles.runMeta}>{skipped}</span> : null}
                  </div>
                  <div className={styles.runEnd}>
                    <StatusPill tone={status}>{t(`runs.status.${status}`)}</StatusPill>
                    <span className={styles.runTime}>{relativeAgo(minutesAgo, locale)}</span>
                  </div>
                </article>
              </MotionItem>
            );
          })}
        </div>
      )}
      {slice.next !== null ? (
        <div className={styles.moreRow}>
          <Button variant="link" onClick={loadMore} disabled={slice.loadingMore}>{t('runs.more')}</Button>
        </div>
      ) : null}
    </section>
  );
}
