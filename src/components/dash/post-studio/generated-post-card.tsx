'use client';

import { useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Button, ButtonSplit } from '@/components/ui/button';
import { X } from 'lucide-react';
import type { ComposerIdentity } from '../composer/composer-part';
import type { ComposerController } from '../composer/use-composer';
import { newPart } from '../composer/composer-model';
import { photoMedia, useComposerPreviews } from '../composer/composer-previews';
import { PublishDialog, type PublishReview } from '../composer/publish-dialog';
import { useComposerIdentity } from '../composer/composer-surface';
import { EngagePostCard, ownPost } from '../engage/engage-post-card';
import replyStyles from '../feeds/reply.module.css';
import type { StudioPostStatus, StudioPost } from '@/lib/post-studio/contract';
import { changePostStatus, dismissPost, settlePostStatus } from './studio-lists';
import { useBusyPress } from '@/components/ui/use-busy-press';
import styles from './post-studio.module.css';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { WriterIcon, type WriterColorKey, type WriterIconKey } from '@/components/ui/writer-icons';

export type GeneratedAuthor = { name: string | null; handle: string | null; avatarUrl: string | null; verified: boolean };

/** The Post Studio author from the composer's account identity (name, handle, avatar); none outside the dashboard shell. */
export function authorOf(identity: ComposerIdentity | null): GeneratedAuthor {
  return {
    name: identity?.name ?? null, handle: identity?.handle.replace(/^@/, '') ?? null, avatarUrl: identity?.avatarUrl ?? null, verified: identity?.verified === true,
  };
}



export function GeneratedPostCard({ id, text, now, author, header = null, footer = null, timeLabel, fullText = false, imageAssetIds = [] }: {
  id: string;
  text: string;
  now: number;
  author: GeneratedAuthor;
  header?: ReactNode;
  footer?: ReactNode;
  timeLabel?: string | null;
  fullText?: boolean;
  imageAssetIds?: readonly string[];
}) {
  const { previews } = useComposerPreviews(imageAssetIds);
  const post = { ...ownPost(id, text, author), media: photoMedia(imageAssetIds.map((assetId) => ({ assetId, alt: '' })), previews) };
  return <EngagePostCard post={post} now={now} showMenu={false} showReply={false} showMetrics={false} header={header} footer={footer}
    timeLabel={timeLabel} showFullText={fullText} />;
}



export function DraftFooter({ post, composer, withDismiss = true, withSource = false }: {
  post: Pick<StudioPost, 'id' | 'text'> & Partial<Pick<StudioPost, 'source' | 'imageAssetIds' | 'status'>>;
  composer: ComposerController | null;
  withDismiss?: boolean;
   
  withSource?: boolean;
}) {
  const t = useTranslations('dashboard.postStudio.fresh');
  const tErrors = useTranslations('dashboard.postStudio.errors');
  const identity = useComposerIdentity();
  const author = authorOf(identity);
  const [draftedId, setDraftedId] = useState<string | null>(null);
  const [review, setReview] = useState<PublishReview | null>(null);
  const [preparing, setPreparing] = useState(false);
  const prepareRun = useRef(0);
  /** The sent publish's status change; it settles when the dialog closes, so the card stays mounted under its dialog until then. */
  const published = useRef<Promise<boolean> | null>(null);
  /** Set once the review's publish is sent or attempted: a cancel after that keeps the entry the user already acted on. */
  const attempted = useRef(false);
  const failedTitle = tErrors('statusFailed');
  const setStatus = (status: StudioPostStatus) => changePostStatus(post.id, status, failedTitle);
   
  const handoffPart = () => ({ ...newPart(post.text), photos: (post.imageAssetIds ?? []).map((assetId) => ({ assetId, alt: '' })) });
  const openEditor = async () => (composer ? composer.openComposer({ parts: [handoffPart()] }) : false);
  const edit = async () => {
    if (await openEditor()) await setStatus('used');
  };
  const schedule = async () => {
    if (!composer || !await openEditor()) return;
    const outcome = await composer.scheduleNext();
    if (outcome.kind === 'done') await setStatus('scheduled');
  };
  const draft = async () => {
    if (!composer) return;
    const opened = await composer.openComposer({
      parts: [handoffPart()],
      studioDraft: { postId: post.id, ownerId: identity?.userId, onCreated: () => {
        setDraftedId(post.id);
        return settlePostStatus(post.id, 'drafted');
      } },
    });
    if (opened) await composer.newDraft();
  };
  // The dialog opens at once; the post's entry and preview are made while it shows its loading state.
  const postNow = async () => {
    if (!composer) return;
    const run = ++prepareRun.current;
    setPreparing(true);
    const prepared = await composer.preparePublishPost([handoffPart()]);
    if (run !== prepareRun.current) {
      // Closed before the preview came back: the entry this preflight made is the cancelled Post's, so it goes.
      if (prepared) void composer.deleteEntry({ id: prepared.entryId, status: 'draft' });
      return;
    }
    setPreparing(false);
    if (prepared) { attempted.current = false; setReview({ ...prepared, parts: [handoffPart()] }); }
  };
  const finishPublish = () => {
    setReview(null);
    const sent = published.current;
    published.current = null;
    if (sent) void sent.then(async (ok) => { if (ok) await settlePostStatus(post.id, 'posted'); });
  };
  /** A cancelled Post that never reached publish deletes the entry it created, so it leaves no new draft behind. */
  const cancelPublish = () => {
    prepareRun.current += 1;
    setPreparing(false);
    const created = review;
    finishPublish();
    if (created && !attempted.current) void composer?.deleteEntry({ id: created.entryId, status: 'draft' });
  };
  const dismissing = useBusyPress(() => dismissPost(post.id, failedTitle));
  const drafting = useBusyPress(draft);
  const scheduling = useBusyPress(schedule);
  const posting = useBusyPress(postNow);
  return (
    <>
      <div className={replyStyles.reply}><div className={styles.draftRow}>
        {withSource ? <SourceLink post={post} /> : null}
        <div className={`${replyStyles.send} ${styles.draftActions}`}>
          <Button variant="icon" size="S" aria-label={t('dismiss')} title={t('dismiss')} loading={dismissing.busy} onClick={dismissing.press}><X size={16} aria-hidden="true" /></Button>
          <Button variant="accent3" size="XS" disabled={post.status === 'drafted' || draftedId === post.id} loading={drafting.busy} onClick={drafting.press}>{t('draft')}</Button>
          <Button variant="neutral" size="XS" onClick={() => void edit()}>{t('edit')}</Button>
          <ButtonSplit main={{ loading: scheduling.busy, onClick: scheduling.press, children: <span>{t('schedule')}</span> }} />
          <Button variant="reply" size="XS" loading={posting.busy} onClick={posting.press}>{t('post')}</Button>
        </div>
      </div></div>
      {composer ? (
        <PublishDialog
          review={review}
          loading={preparing}
          author={author}
          // The post is sent the moment publish reports it sent: a permalink or a stay on the success dialog cannot leave it actionable.
          onPublish={async (entryId, previewId) => {
            attempted.current = true;
            const outcome = await composer.publish(entryId, previewId);
            if (outcome.kind === 'sent') published.current = changePostStatus(post.id, 'posted', failedTitle, true);
            return outcome;
          }}
          onClose={cancelPublish}
          onDone={finishPublish}
        />
      ) : null}
    </>
  );
}



export function PostSettingsMeta({ post }: { post: StudioPost }) {
  const tCreate = useTranslations('dashboard.postStudio.create');
  const about = post.about === 'topic' ? (post.aboutLabel ?? '') : post.about === 'product' ? (post.aboutLabel ?? tCreate('about.product'))
    : post.about === 'authors' ? tCreate('about.authors') : tCreate('about.profile');
  const shape = post.shape && post.about !== 'authors' ? tCreate(`shape.${post.shape}`) : null;
  const text = [about, shape].filter(Boolean).join(' · ');
  return <span className={styles.metaSegment} title={text}>{` · ${text}`}</span>;
}



export function SourceLink({ post }: { post: Partial<Pick<StudioPost, 'source'>> }) {
  const t = useTranslations('dashboard.postStudio');
  if (!post.source) return null;
  return <div className={styles.sourceLine}>{t('source.label')}{' '}
    <a href={`https://x.com/${post.source.handle}/status/${post.source.postId}`} target="_blank" rel="noopener noreferrer">@{post.source.handle}</a>
  </div>;
}

 
export function PostIcon({ post }: { post: StudioPost }) {
  // The contract types a writer's icon and colour as plain strings; the writer editor only ever stores the icon and colour keys.
  return post.writer
    ? <WriterIcon name={post.writer.icon as WriterIconKey} color={post.writer.color as WriterColorKey} size={14} />
    : <QuillWrite01Icon size={14} />;
}

 
export function WriterLabel({ post }: { post: StudioPost }) {
  const t = useTranslations('dashboard.postStudio');
  return <b>{post.writer?.name ?? t('daily')}</b>;
}
