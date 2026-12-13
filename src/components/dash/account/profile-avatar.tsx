'use client';

import { useState } from 'react';
import styles from './profile-avatar.module.css';

/** The author's X profile opens in a new tab; never leak the referrer or the opener. */
const PROFILE_REL = 'noopener noreferrer nofollow';

export function ProfileAvatar({
  avatarUrl,
  fallback,
  className,
  href,
  label,
}: {
  avatarUrl: string | null;
  fallback: string;
  className?: string;
  /** When set, the avatar is a link to this profile (a new tab). Absent or null renders the avatar alone. */
  href?: string | null;
  /** The accessible name of the profile link (used with href). */
  label?: string;
}) {
  const [failed, setFailed] = useState(false);

  // The fallback is a real ELEMENT, not a bare text node: a fragment silently dropped the
  // caller's avatar class, which is exactly how the Calendar empty state ended up rendering a
  // naked initial. Centring is intrinsic so the glyph is balanced at every call site, whose
  // classes only carry sizing (`width/height/object-fit`) for the image case.
  const image = !avatarUrl || failed ? (
    <span
      className={className}
      data-avatar-fallback
      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
    >
      {fallback}
    </span>
  ) : (
    // Session/provider avatars are already small account thumbnails; retain a local text fallback.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={avatarUrl}
      alt=""
      className={className}
      onError={() => setFailed(true)}
    />
  );

  if (!href) return image;
  return (
    <a href={href} target="_blank" rel={PROFILE_REL} aria-label={label} className={styles.link} data-avatar-link>
      {image}
    </a>
  );
}
