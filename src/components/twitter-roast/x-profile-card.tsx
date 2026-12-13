'use client';

import { useTranslations } from 'next-intl';
import { toSourceTextSegments } from '@/lib/replies/display-text';
import type { RoastProfile } from '@/lib/twitter-roast/types';
import styles from './roast-shared.module.css';



export type XCardProfile = Omit<RoastProfile, 'following' | 'followers'> & { following?: number; followers?: number };

export function XProfileCard({
  profile,
  idleProfile,
  loading = false,
  variant = 'audit',
}: {
  profile: XCardProfile | null;
  /** Sample content rendered (hidden) while loading so geometry matches loaded. */
  idleProfile: RoastProfile;
  /** A run is in flight: without a profile yet, show the loading placeholder, not the idle hint. */
  loading?: boolean;
  variant?: 'audit' | 'circle';
}) {
  if (!profile && !loading) return <IdleProfilePreview namespace={variant === 'circle' ? 'xCircle.profilePreview' : 'postAudit.profilePreview'} />;
  const display: XCardProfile = profile ?? idleProfile;
  // X Circle hides what the source did not provide; the loading sample keeps full geometry.
  const sparse = variant === 'circle' && profile !== null;
  // Entities ride from the provider through the reader and the DTO; with none, this returns the
  // authored text unchanged - an expansion is never invented from the text itself.
  const bioSegments = toSourceTextSegments(display.bio, profile ? display.bioUrlEntities : null);
  return (
    <div className={styles.xProfile} data-loading={!profile || undefined}>
      <div className={styles.xCoverSlot}>
        {profile && display.coverUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- provider asset, not a Next-optimizable local file
          <img className={styles.xCover} src={display.coverUrl} alt="" crossOrigin="anonymous" />
        ) : (
          /* Loading, or an account with no banner: placeholder shape of identical geometry. */
          <div className={styles.xCoverGradient} aria-hidden="true" />
        )}
      </div>
      <div className={styles.xProfileBody}>
        <div className={styles.xAvatarRow}>
          {profile ? (
            // eslint-disable-next-line @next/next/no-img-element -- provider asset, not a Next-optimizable local file
            <img className={styles.xAvatar} src={display.avatarUrl} alt={display.name} crossOrigin="anonymous" />
          ) : (
            <span className={`${styles.xAvatar} ${styles.xAvatarIdle}`} aria-hidden="true" />
          )}
          {profile && display.profileUrl ? (
            <a
              className={`btn btn-secondary ${styles.openProfile}`}
              href={display.profileUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open profile
            </a>
          ) : (
            /* Loading or demo persona: an INERT control shape - never a real or
               fabricated x.com link, never focusable. While loading it is a blank shape. */
            <span
              className={`btn btn-secondary ${styles.openProfile}`}
              data-placeholder={!profile || undefined}
              aria-hidden={profile ? undefined : true}
            >
              {display.profileUrl ? 'Open profile' : 'Demo profile'}
            </span>
          )}
        </div>
        <div className={styles.xHiddenWhenIdle} data-hidden={!profile}>
          {!profile && (
            /* Loading: placeholder lines laid over the hidden sample text, in its own rhythm. */
            <div className={styles.profileSkeleton} role="img" aria-label="Profile awaiting audit">
              <i /><i /><i /><i />
              <div className={styles.skStats}><i /><i /></div>
            </div>
          )}
          <h3>
            {display.name}{' '}
            {profile?.verified && <span className={styles.verified} aria-label="Verified account">✓</span>}
          </h3>
          <p className={styles.xHandle}>
            {profile && display.profileUrl ? (
              <a href={display.profileUrl} target="_blank" rel="noopener noreferrer">@{display.handle}</a>
            ) : (
              `@${display.handle}`
            )}
          </p>
          {(!sparse || display.bio !== '' || profile?.bioLink) && (
            <p className={styles.xBio}>
              {bioSegments.map((segment, index) =>
                segment.kind === 'link' && /^https?:\/\//i.test(segment.href) ? (
                  <a key={index} href={segment.href} target="_blank" rel="noopener noreferrer">
                    {segment.label}
                  </a>
                ) : (
                  <span key={index}>{segment.kind === 'link' ? segment.label : segment.value}</span>
                ),
              )}
              {profile?.bioLink && (
                <>
                  {' '}
                  <a href={profile.bioLink} target="_blank" rel="noopener noreferrer">{profile.bioLink.replace(/^https?:\/\//, '')}</a>
                </>
              )}
            </p>
          )}
          {(!sparse || display.metaLines.length > 0) && (
            <div className={styles.xMeta}>
              {display.metaLines.map((line) => (
                <span key={line}>{line}</span>
              ))}
            </div>
          )}
          {(!sparse || display.following !== undefined || display.followers !== undefined) && (
            <div className={styles.xStats}>
              {(!sparse || display.following !== undefined) && <span><b>{display.following}</b> Following</span>}
              {(!sparse || display.followers !== undefined) && <span><b>{display.followers}</b> Followers</span>}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The pre-run explainer (idle mock): what this card will show once a handle is entered. */
function IdleProfilePreview({ namespace }: { namespace: 'postAudit.profilePreview' | 'xCircle.profilePreview' }) {
  const t = useTranslations(namespace);
  return (
    <div className={styles.idleProfile} role="group" aria-label={t('label')}>
      <div className={styles.idleCover} aria-hidden="true" />
      <div className={styles.idleProfileBody}>
        <div className={styles.idleProfileHead}>
          <span className={styles.idleAvatar} aria-hidden="true">@</span>
          <span className={styles.idleProfileTag}>{t('tag')}</span>
        </div>
        <h2>{t('title')}</h2>
        <p>{t('body')}</p>
        <div className={styles.idleProfileSteps} aria-hidden="true">
          <span>{t('stepProfile')}</span>
          <span>{t('stepPosts')}</span>
          <span>{t('stepRoast')}</span>
        </div>
      </div>
    </div>
  );
}
