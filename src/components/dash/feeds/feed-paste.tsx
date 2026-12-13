'use client';




import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Link2, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { notify } from '@/lib/toast';
import { FeedsRequestError, feedsRequest, type FeedPostLookupResponse } from './feeds-api';
import { FeedPostCard } from './feed-post-card';
import type { FeedViewer } from '../engage/reply-block';
import styles from './feeds.module.css';

type PasteError = 'invalid' | 'notFound' | 'paused' | 'failed';

function pasteErrorOf(error: unknown): PasteError {
  if (!(error instanceof FeedsRequestError)) return 'failed';
  if (error.status === 400 && error.code === 'invalid_post_url') return 'invalid';
  if (error.status === 404 && error.code === 'post_not_found') return 'notFound';
  if (error.status === 503 && error.code === 'feeds_paused') return 'paused';
  return 'failed';
}

export function FeedPasteBar({ onFetched }: { onFetched: (found: FeedPostLookupResponse) => void }) {
  const t = useTranslations('dashboard.feeds');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PasteError | null>(null);
  const pasteRef = useRef<HTMLDivElement>(null);

  const message = error === 'invalid'
    ? t('paste.invalid')
    : error === 'notFound'
      ? t('paste.notFound')
      : error === 'paused'
        ? t('paused')
        : error === 'failed'
          ? t('paste.failed')
          : null;

  // The shared control layout uses the rendered row height, including field recovery text.
  useLayoutEffect(() => {
    const row = pasteRef.current?.parentElement;
    const controls = row?.closest<HTMLElement>('[data-engage-controls]');
    if (!row || !controls) return;
    const measure = () => controls.style.setProperty('--engage-paste-height', `${row.getBoundingClientRect().height}px`);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [message]);

  const fetchPost = async () => {
    if (busy || url.trim() === '') return;
    setBusy(true);
    setError(null);
    try {
      const found = await feedsRequest<FeedPostLookupResponse>('/api/feeds/post', { method: 'POST', body: { url: url.trim() } });
      onFetched(found);
    } catch (failure) {
      const kind = pasteErrorOf(failure);
      setError(kind);
      notify({ type: 'error', title: t('paste.failedToast'), id: 'feeds-paste-failed' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={pasteRef} className={styles.paste} data-feed-paste>
      <form
        className={styles.pasteBar}
        data-invalid={error !== null || undefined}
        onSubmit={(event) => {
          event.preventDefault();
          void fetchPost();
        }}
      >
        <Link2 size={16} className={styles.pasteIcon} aria-hidden="true" />
        <input
          className={styles.pasteField}
          value={url}
          placeholder={t('paste.placeholder')}
          aria-label={t('paste.label')}
          aria-invalid={error !== null || undefined}
          aria-describedby={message ? 'feeds-paste-error' : undefined}
          onChange={(event) => {
            setError(null);
            setUrl(event.target.value);
          }}
        />
        <Button type="submit" size="S" disabled={url.trim() === '' || busy} loading={busy}>
          <span>{t('paste.fetch')}</span>
        </Button>
      </form>
      {message ? <p id="feeds-paste-error" className={styles.fieldHint} data-tone="error" role="alert">{message}</p> : null}
    </div>
  );
}

export function PastedPost({
  found,
  now,
  viewer,
  onServerReplied,
  onDismiss,
}: {
  found: FeedPostLookupResponse;
  now: number;
  viewer: FeedViewer;
   
  onServerReplied: (postIds: readonly string[]) => void;
  onDismiss: () => void;
}) {
  const t = useTranslations('dashboard.feeds');
  useEffect(() => { if (found.replied) onServerReplied([found.post.id]); }, [found.replied, found.post.id, onServerReplied]);
  return (
    <section className={styles.pasted} aria-label={t('paste.pinned')} data-feeds-pasted>
      <div className={styles.pastedHead}>
        {found.replied ? <p className={styles.mutedLine}>{t('paste.alreadyReplied')}</p> : <span />}
        <Button variant="icon" size="S" aria-label={t('paste.dismiss')} onClick={onDismiss}>
          <X size={16} aria-hidden="true" />
        </Button>
      </div>
      <FeedPostCard post={found.post} now={now} viewer={viewer} replied={found.replied} />
    </section>
  );
}
