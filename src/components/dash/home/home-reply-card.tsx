'use client';

import { useEffect, useId, useState, type ReactNode } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { ChartPie, MessagesSquare, MessageSquare, Target } from 'lucide-react';
import { safeHomeImageUrl, type HomeCardView } from '@/lib/home/contract';
import { EngagePostCard, PostCardHeader, type EngagePost, type SentReply } from '../engage/engage-post-card';
import { ReplyChainBox } from '../engage/reply-chain';
import { formatCompactCount } from '../posts/replies/format';
import { ReplyBlock, type FeedViewer } from '../engage/reply-block';
import { readReplyDraft, writeReplyDraft, type ReplyDrafts } from '../engage/reply-store';
import { forgetReplied } from '../engage/replied-marks';
import { xProfileUrl } from '../feeds/feed-format';
import { homeHasWork, type HomeController } from './use-home';

/** The Home card post in the shared PostCard shape; absent provider fields stay absent, nothing is invented. */
function homeEngagePost(post: HomeCardView['post']): EngagePost {
  return {
    id: post.id, text: post.text ?? '', created_at: post.createdAt,
    author: { id: post.author.id, username: post.author.handle?.replace(/^@/, '') ?? null, name: post.author.name,
      profile_image_url: safeHomeImageUrl(post.author.avatarUrl) ?? null, description: null,
      followers_count: post.author.followers ?? null, friends_count: null, is_blue_verified: post.author.verified === true },
    public_metrics: { reply_count: post.metrics.replies ?? null, retweet_count: post.metrics.reposts ?? null, like_count: post.metrics.likes ?? null,
      bookmark_count: post.metrics.bookmarks ?? null, impression_count: post.metrics.views ?? null },
    media: post.media.map((item, index) => ({ media_key: `${item.previewUrl}:${index}`, type: 'photo', url: item.previewUrl, preview_image_url: item.previewUrl, alt_text: item.altText })),
    entities: null, quoted_tweet: null, relevance: null,
  };
}



export function HomePostCard({ card, busy, onDismiss, ownAvatarUrl, ownVerified = false, reply, footer, sent = null, markProjectId }: {
  card: HomeCardView; busy: boolean; onDismiss(): void; ownAvatarUrl?: string | null; ownVerified?: boolean; reply?: ReactNode; footer?: ReactNode; sent?: SentReply | null;
   
  markProjectId?: string;
}) {
  const t = useTranslations('dashboard.home');
  const cardT = useTranslations('dashboard.feeds.card');
  const format = useFormatter();
  const heading = useId();
  const [now] = useState(() => Date.now());
  const { post, reason } = card;
  const handle = post.author.handle?.replace(/^@/, '') ?? null;
  const Icon = reason.type === 'mention' ? MessageSquare : reason.type === 'interest' ? MessagesSquare : reason.type === 'lead' ? Target : ChartPie;
  const reasonRow = <PostCardHeader icon={<Icon size={14} aria-hidden />}>
    <span id={heading}>
      {reason.type === 'popular'
        ? reason.medianMultiplier === undefined ? <b>{t('yourPost')}</b>
          : <b title={t('multiplierTooltip')}>{`${t('beatUsual')} ${t('multiplier', { count: format.number(reason.medianMultiplier, { maximumFractionDigits: 1 }) })}`}</b>
        : <b>{reason.type === 'mention' ? t('repliedToYou') : reason.type === 'lead' ? t('possibleLead', { product: reason.productName }) : t('inYourNiche')}</b>}
      {reason.type === 'popular' ? <span> · {t('worthFollowUp')}</span>
        : reason.type === 'interest' ? <span> · {t('nicheDetail')}</span>
          : post.author.followers !== undefined ? <span> · <span title={t('followersTooltip')}>{t('followersInNiche', { count: formatCompactCount(post.author.followers) })}</span></span> : null}
    </span>
  </PostCardHeader>;
  // The stored chain root of a mention (the thread's root, as the reference product shows it); niche and own cards carry no chain.
  const chainRoot = card.kind === 'reply' && card.source === 'mentions' ? post.replyChain?.[0] ?? null : null;
  const header = <>
    {reasonRow}
    <ReplyChainBox root={chainRoot ? { text: chainRoot.text, permalink: chainRoot.permalink, mediaCount: chainRoot.mediaCount,
      author: { handle: chainRoot.author.handle, avatarUrl: chainRoot.author.avatarUrl ?? null } } : null} />
  </>;
  // Home's Hide is its dismiss; the shared card's ⋮ menu lists Open post, Open profile, then Hide.
  const profileHref = xProfileUrl(handle);
  const permalink = `https://x.com/i/status/${post.id}`;
  // H14: the own card's author is the connected account, so its blue check is the stored X tier (mock shows it after the name).
  const engagePost = homeEngagePost(post);
  if (card.kind === 'own') engagePost.author.is_blue_verified = ownVerified;
  return <EngagePostCard post={engagePost} now={now} hide={{ label: cardT('dismiss'), disabled: busy, onSelect: onDismiss }} sent={sent} markProjectId={markProjectId} authorProfileHref={profileHref} showReply={card.kind === 'reply'} enter cardId={card.cardId} cardKind={card.kind === 'own' ? 'own' : card.source} ariaLabelledBy={heading}
    header={header} menuOnAuthorRow={card.kind === 'reply' && card.source === 'mentions'} reply={reply} footer={footer} avatarUrl={card.kind === 'own' ? post.author.avatarUrl ?? ownAvatarUrl ?? null : undefined}
    permalink={permalink} />;
}

/** The viewer's own account: name and handle join the reply view, so a sent reply shows our name (CHANGE 52). */
export type HomeViewer = Omit<FeedViewer, 'drafts'> & { name?: string | null; handle?: string | null };
/** The preparation text each card last showed in its draft store (null: none yet). An untouched draft follows it. */
const adoptedPreparation = new WeakMap<ReplyDrafts, Map<string, string | null>>();
function adoptedPreparations(drafts: ReplyDrafts): Map<string, string | null> {
  let map = adoptedPreparation.get(drafts);
  if (!map) { map = new Map(); adoptedPreparation.set(drafts, map); }
  return map;
}

export function HomeReplyCard({ card, home, viewer, onDismiss }: {
  card: Extract<HomeCardView, { kind: 'reply' }>; home: HomeController; viewer: HomeViewer; onDismiss(): void;
}) {
  const { draftRefId, text, state } = card.preparation;
  // Opaque ref partitions the existing SDK state across actual account/card/variant changes.
  const drafts = home.replyDraftsFor(draftRefId);
  const sync = home.drafts.get(draftRefId);
  const { hydrate } = home;
  useEffect(() => {
    const current = readReplyDraft(drafts, card.post.id);
    const adopted = adoptedPreparations(drafts);
    const previous = adopted.get(card.post.id);
    const following = current.text === previous && !current.attempt && !current.answered;
    // Prepared preview is visible before click. Only actual ref hydration can enable editing/sending.
    if (!drafts.has(card.post.id)) {
      writeReplyDraft(drafts, card.post.id, { text: text ?? '', media: null });
      adopted.set(card.post.id, text ?? null);
    } else if (text === null && typeof previous === 'string' && previous !== '' && following) {
      // Regenerating: an untouched draft shows the same empty preview as a first load, never the previous preparation.
      writeReplyDraft(drafts, card.post.id, { ...current, text: '' });
      adopted.set(card.post.id, '');
    } else if (text && typeof previous === 'string' && previous !== text && following) {
      // A regenerated preparation replaces only the text this card wrote: a reader's edit stays.
      writeReplyDraft(drafts, card.post.id, { ...current, text });
      adopted.set(card.post.id, text);
    }
    void hydrate(draftRefId, current.attempt ? current.attempt.request.text : text, Boolean(current.attempt));
  }, [hydrate, home.activation, home.active, draftRefId, text, drafts, card.post.id]);
  useEffect(() => {
    if (!sync || sync.actualRevision === null) return;
    const current = readReplyDraft(drafts, card.post.id);
    if (current.attempt || current.answered || current.text === sync.text) return;
    // An untouched draft that follows the preparation keeps it: the server copy may still be the previous text (regenerating, or a refresh is hydrating).
    const previous = adoptedPreparations(drafts).get(card.post.id);
    if (typeof previous === 'string' && current.text === previous && (text === null || sync.text !== text)) return;
    writeReplyDraft(drafts, card.post.id, { ...current, text: sync.text });
  }, [sync, drafts, card.post.id, text]);
  const serverReadOnly = card.send.status === 'already_answered' || card.send.status === 'pending' || card.send.status === 'unknown';
  const replied = card.send.status === 'already_answered';
   
  useEffect(() => { if (replied) forgetReplied(viewer.projectId, [card.post.id]); }, [replied, viewer.projectId, card.post.id]);
  // A replied card shows the reply we sent, with no editor (CHANGE 52): our text, from the draft or the server copy.
  const sentText = readReplyDraft(drafts, card.post.id).text || sync?.text || text || null;
  const sent: SentReply | null = replied
    ? { text: sentText, sentAt: null, author: { name: viewer.name ?? null, handle: viewer.handle ?? null, avatarUrl: viewer.avatarUrl, verified: viewer.verified === true } }
    : null;
  return <HomePostCard card={card} busy={home.dismissing.has(card.cardId)} onDismiss={onDismiss} sent={sent} markProjectId={viewer.projectId} reply={replied ? undefined : <>
    <ReplyBlock target={{ surface: card.source === 'mentions' ? 'mentions' : 'home_niche', postId: card.post.id, text: card.post.text, authorHandle: card.post.author.handle, authorName: card.post.author.name }} viewer={{ ...viewer, drafts }}
      home={{ draftPending: state === 'preparing' || state === 'waiting' && homeHasWork(home.view), hydrated: home.active && sync?.actualRevision != null && sync.state !== 'unhydrated', settled: sync?.state === 'hydrated', readOnly: serverReadOnly,
        sendStatus: card.send.status === 'ready' && card.preparation.status === 'stale' && !sync?.userTouched && sync?.text === text ? 'unavailable' : card.send.status,
        onUserText: next => home.edit(draftRefId, next), beforeNativeSend: next => home.beforeAction(draftRefId, next) }}
      onAnswered={home.nativeSucceeded} />
  </>} />;
}
