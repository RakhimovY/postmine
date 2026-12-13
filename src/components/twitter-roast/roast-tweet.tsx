'use client';

import { toSourceTextSegments, stripMediaDuplicateUrls, type SourceTextSegment } from '@/lib/replies/display-text';
import { decodeProviderText } from '@/components/dash/posts/replies/format';
import type { RoastOutcome, RoastPost, RoastProfile } from '@/lib/twitter-roast/types';
import { TruncatedText } from '@/components/ui/truncated-text';
import styles from './roast.module.css';
import sharedStyles from './roast-shared.module.css';




const STAMP_TEXT: Record<RoastOutcome, string | null> = {
  pass: 'PASS',
  mixed: 'MIXED',
  slop: 'SLOP',
  context: 'NEEDS CONTEXT',
  error: null, // an error never receives a stamp
};

/** X folds a timeline post longer than a classic post (280 characters) behind "Show more". */
const SHOW_MORE_AFTER_CHARS = 280;

/**
 * The first `limit` characters (code points, so no emoji is split) of the body, cut inside a
 * text piece; a link piece that does not fit whole is dropped rather than shown half-labelled.
 */
function foldSegments(segments: SourceTextSegment[], limit: number): { shown: SourceTextSegment[]; folded: boolean } {
  const shown: SourceTextSegment[] = [];
  let left = limit;
  for (const segment of segments) {
    const chars = Array.from(segment.kind === 'link' ? segment.label : segment.value);
    if (chars.length <= left) {
      shown.push(segment);
      left -= chars.length;
      continue;
    }
    if (segment.kind === 'text' && left > 0) shown.push({ kind: 'text', value: chars.slice(0, left).join('') });
    return { shown, folded: true };
  }
  return { shown, folded: false };
}

const ICON_PROPS = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
} as const;

function EngagementReply() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M20 11.5a8.5 8.5 0 0 1-8.5 8.5H4l2-4A8.5 8.5 0 1 1 20 11.5Z" />
    </svg>
  );
}

function EngagementRepost() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M4 8h14l-4-4M20 16H6l4 4M18 8v5M6 16v-5" />
    </svg>
  );
}

function EngagementLike() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M12 20 3.8 12A5 5 0 0 1 12 6a5 5 0 0 1 8.2 6Z" />
    </svg>
  );
}

function EngagementViews() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M5 20V10M10 20V4M15 20v-8M20 20V7" />
    </svg>
  );
}

function EngagementBookmark() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M6 3h12v18l-6-4-6 4Z" />
    </svg>
  );
}

function EngagementShare() {
  return (
    <svg {...ICON_PROPS}>
      <path d="M12 16V3m-5 5 5-5 5 5M4 14v7h16v-7" />
    </svg>
  );
}

export function RoastTweet({
  post,
  profile,
  outcome,
  demoDisclosure = true,
}: {
  post: RoastPost;
  profile: RoastProfile;
  /** Assessed outcome for this post; undefined while still unreviewed. */
  outcome?: RoastOutcome;
  

  demoDisclosure?: boolean;
}) {
  const demoPost = demoDisclosure && !post.permalink;
  const stamp = outcome !== undefined ? STAMP_TEXT[outcome] : null;
  const reviewed = stamp !== null;
   
  // the media this card renders, then let the SHARED projection split the result into pieces.
  const bodySegments = toSourceTextSegments(
    stripMediaDuplicateUrls(
      decodeProviderText(post.text) ?? '',
      post.urlEntities,
      post.id,
      post.media !== undefined,
    ),
    post.urlEntities,
  );
  // A long post folds behind X's own "Show more", which opens the original - so only a post
  // with a real permalink folds; without one the full body stays readable in the card.
  const body = post.permalink
    ? foldSegments(bodySegments, SHOW_MORE_AFTER_CHARS)
    : { shown: bodySegments, folded: false };
  // The quote rides as data only: absent means the card renders no quote block at all.
  const quotedText = post.quotedPost ? decodeProviderText(post.quotedPost.text) ?? '' : '';
  const quotedHref = post.quotedPost?.url && /^https?:\/\//i.test(post.quotedPost.url)
    ? post.quotedPost.url
    : null;

  return (
    <article
      className={`${styles.tweet} ${reviewed ? styles.reviewed : ''}`}
      data-post-id={post.id}
      data-outcome={outcome}
      data-demo-post={demoPost}
    >
      {post.pinned && <div className={styles.pinned}>Pinned</div>}
      {
}
      {demoPost && (
        <div className={styles.demoTag} data-demo-tag="true">
          Demo
        </div>
      )}
      {/* eslint-disable-next-line @next/next/no-img-element -- static demo fixture asset, same pattern as the landing */}
      <img className={styles.tweetAvatar} src={profile.avatarUrl} alt="" />
      <div className={styles.tweetContent}>
        <div className={styles.tweetUser}>
          <TruncatedText as="b" text={profile.name}>
            {profile.name} {profile.verified && <span className={sharedStyles.verified} aria-label="Verified account">✓</span>}
          </TruncatedText>
          <TruncatedText as="span" text={`@${profile.handle}`} className={styles.tweetHandle}>@{profile.handle}</TruncatedText>
          <time>{post.timeLabel}</time>
          {post.permalink && (
            <a
              className={styles.tweetOriginal}
              href={post.permalink}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Open original post on X"
            >
              {/* Contract arrow: 16px, stroke 2.5, rounded caps, path M8 16 16 8M8 8h8v8. */}
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 16 16 8M8 8h8v8" />
              </svg>
            </a>
          )}
        </div>
        {body.shown.length > 0 && (
          <p>
            {body.shown.map((segment, index) =>
              segment.kind === 'link' && /^https?:\/\//i.test(segment.href) ? (
                <a key={index} href={segment.href} target="_blank" rel="noopener noreferrer">
                  {segment.label}
                </a>
              ) : (
                <span key={index}>{segment.kind === 'link' ? segment.label : segment.value}</span>
              ),
            )}
            {body.folded && post.permalink && (
              <>
                <br />
                <a className={styles.showMore} href={post.permalink} target="_blank" rel="noopener noreferrer">
                  Show more
                </a>
              </>
            )}
          </p>
        )}
        {
}
        {post.quotedPost && (
          <div className={styles.quotedPost}>
            <div className={styles.quotedHead}>
              {post.quotedPost.authorName !== null && <TruncatedText as="b" text={post.quotedPost.authorName}>{post.quotedPost.authorName}</TruncatedText>}
              {post.quotedPost.authorHandle !== null &&
                (quotedHref !== null ? (
                  <a href={quotedHref} target="_blank" rel="noopener noreferrer">
                    @{post.quotedPost.authorHandle}
                  </a>
                ) : (
                  <span>@{post.quotedPost.authorHandle}</span>
                ))}
            </div>
            {quotedText !== '' && <p className={styles.quotedText}>{quotedText}</p>}
          </div>
        )}
        {post.media && (
          <div className={styles.tweetMedia} aria-label={post.media.alt}>
            {post.media.kind === 'video' ? (
              <>
                {post.media.previewSrc ? (
                  // eslint-disable-next-line @next/next/no-img-element -- provider asset, not a Next-optimizable local file
                  <img src={post.media.previewSrc} alt="" crossOrigin="anonymous" />
                ) : (
                  <span className={styles.mediaPlaceholder} aria-hidden="true" />
                )}
                <span className={styles.videoPlay} aria-hidden="true">
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="m9 5 11 7-11 7Z" fill="currentColor" />
                  </svg>
                </span>
                {
}
                {post.media.duration !== undefined && (
                  <span className={styles.videoDuration}>{post.media.duration}</span>
                )}
              </>
            ) : (
              // eslint-disable-next-line @next/next/no-img-element -- provider asset, not a Next-optimizable local file
              <img src={post.media.src} alt="" crossOrigin="anonymous" />
            )}
          </div>
        )}
        <div className={styles.engagement}>
          <span><EngagementReply />{post.replies > 0 ? post.replies : ''}</span>
          <span><EngagementRepost />{post.reposts > 0 ? post.reposts : ''}</span>
          <span><EngagementLike />{post.likes > 0 ? post.likes : ''}</span>
          <span><EngagementViews />{post.views > 0 ? post.views : ''}</span>
          <span><EngagementBookmark /></span>
          <span><EngagementShare /></span>
        </div>
      </div>
      {stamp && (
        <span className={`${styles.verdictStamp} ${styles[`stamp_${outcome}`]}`} aria-hidden="true">
          {stamp}
        </span>
      )}
      { }
      <span className="sr-only">
        {reviewed ? `Reviewed: ${stamp}` : 'Not reviewed yet'}
      </span>
    </article>
  );
}
