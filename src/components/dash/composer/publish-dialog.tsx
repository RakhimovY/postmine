'use client';

import { useTranslations } from 'next-intl';
import { ExternalLink } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Modal } from '@/components/ui/modal';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { SlideToCommit } from '@/components/ui/slide-to-commit';
import { notify } from '@/lib/toast';
import { EngagePostOnly, ownPost } from '../engage/engage-post-card';
import { partMedia, useComposerPreviews } from './composer-previews';
import cardStyles from '../engage/post-card.module.css';
import type { GeneratedAuthor } from '../post-studio/generated-post-card';
import type { ComposerEntry, ComposerPart, PublishPreview } from './composer-client';
import type { PublishOutcome } from './use-composer';
import styles from './composer.module.css';

export type PublishReview = { entryId: string; preview: PublishPreview; parts: ComposerPart[] };

const confetti = Array.from({ length: 24 }, (_, index) => ({
  '--confetti-x': `${(index * 37) % 100}%`,
  '--confetti-delay': `${index * 45}ms`,
  '--confetti-color': ['#00bfff', '#22c55e', '#f59e0b', '#ef4444', '#a855f7'][index % 5],
} as CSSProperties));

 
const SUCCESS_SETTLE_MS = 1000;



export function PublishDialog({ review, loading = false, author, onPublish, onClose, onDone }: {
  review: PublishReview | null;
  /** The host's preflight is running: the dialog is open and its preview and slide wait. */
  loading?: boolean;
  author: GeneratedAuthor;
  onPublish: (entryId: string, previewId: string) => Promise<PublishOutcome>;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useTranslations('dashboard.composer.publish');
  const [sent, setSent] = useState<ComposerEntry | null>(null);
  const [settled, setSettled] = useState(false);
  // The parts that will be published carry their photos and GIF: their signed previews load while the dialog is open.
  const photos = useComposerPreviews((review?.parts ?? []).flatMap((part) => part.photos.map((photo) => photo.assetId)));
  const [now] = useState(() => Date.now());
  const inFlight = useRef(false);
  const blocked = (review?.preview.blockers.length ?? 0) > 0;
  const blockers = review?.preview.blockers.join('\n') ?? '';
  const reportedBlockers = useRef<string | null>(null);
  useEffect(() => {
    if (!blockers) { reportedBlockers.current = null; return; }
    if (reportedBlockers.current === blockers) return;
    reportedBlockers.current = blockers;
    notify({ type: 'error', title: t('failed'), description: blockers });
  }, [review, blockers, t]);

  const close = () => {
    const wasSent = sent !== null;
    reportedBlockers.current = null;
    setSent(null);
    setSettled(false);
    if (wasSent) onDone();
    else onClose();
  };

  // The slide awaits this: a resolved publish completes the slide, a thrown one puts it in its error state.
  const press = async () => {
    if (!review || blocked || inFlight.current) return;
    inFlight.current = true;
    try {
      const outcome = await onPublish(review.entryId, review.preview.previewId);
      if (outcome.kind === 'sent') {
        setSent(outcome.entry);
        return;
      }
       
      if (!outcome.acknowledged) notify({ type: 'error', title: t('failed'), description: outcome.message });
      throw new Error(outcome.message);
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <Modal open={review !== null || loading} title={t('title')} onClose={close} closeLabel={t('close')}
      className={styles.publishDialog} size="sm">
      <div className={styles.publishBody} data-composer-publish-review>
        {sent ? (
          // The success state keeps the dialog's own preview; the confetti falls over it.
          <div className={styles.confetti} aria-hidden="true">
            {confetti.map((style, index) => <i key={index} style={style} />)}
          </div>
        ) : null}
        {review ? (
          <div className={styles.publishPreview} data-composer-publish-preview>
            {review.preview.parts.map((part, index) => {
              const own = review.parts[index];
              const media = own ? partMedia(own, photos.previews) : [];
              return (
                <article key={index} className={cardStyles.card}>
                  <EngagePostOnly post={{ ...ownPost(String(index), part.text, author), media }} now={now} showMetrics={false} clampChars={180} rawText />
                </article>
              );
            })}
          </div>
        ) : <Skeleton className={styles.publishPreviewSkeleton} />}
        {sent && settled ? (
           
          sent.simulated ? (
            <p className={styles.simulatedNote} data-composer-publish-simulated>{t('simulatedNote')}</p>
          ) : sent.permalink ? (
            <Button variant="accent2" size="L" radius="control" asChild>
              <a href={sent.permalink} target="_blank" rel="noopener noreferrer">
                {t('openPost')}
                <ExternalLink size={14} aria-hidden="true" />
              </a>
            </Button>
          ) : (
            <Button variant="cta" onClick={close}>{t('done')}</Button>
          )
        ) : (
          <div data-composer-publish-action>
            <SlideToCommit label={t('slide')} doneLabel={t('done')} errorLabel={t('failed')} holdMs={0}
              disabled={!review || blocked} onConfirm={press}
              onDone={() => { window.setTimeout(() => setSettled(true), SUCCESS_SETTLE_MS); }} />
          </div>
        )}
      </div>
    </Modal>
  );
}
