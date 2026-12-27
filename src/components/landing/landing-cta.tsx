'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Link, useRouter } from '@/i18n/navigation';
import { normalizeDomain } from '@/lib/url';
import { IconArrowR, IconGlobe } from '@/components/app/icons';
import { LinkPendingSpinner } from '@/components/public/link-pending';
import { useLandingCtaState } from './landing-cta-state';
import { Button } from '@/components/ui/button';



export function LandingCta({
  cta,
  align = 'start',
  shimmer = false,
  href,
  onClick,
}: {
  cta?: string;
  align?: 'start' | 'center';
  /** Hero-only perimeter shimmer; the final CTA stays visually quiet. */
  shimmer?: boolean;
  /** A sign-in link other than the plain login page, locale included. */
  href?: string;
  onClick?: () => void;
}) {
  const t = useTranslations('landing.hero');
  const landingCtaState = useLandingCtaState();
  if (landingCtaState?.status === 'authenticated' || landingCtaState?.status === 'unavailable') {
    return (
      <HeroDashboardCta
        url={landingCtaState.status === 'authenticated' ? landingCtaState.projectUrl : null}
        align={align}
        shimmer={shimmer}
      />
    );
  }

  const className = `btn btn-primary hero-url-go${shimmer ? ' hero-url-go--shimmer' : ''}`;
  const label = (
    <>
      {cta ?? t('cta')}
      <IconArrowR size={16} />
    </>
  );
  return (
    <div className={`hero-url-form is-cta is-${align}`}>
      <div className="hero-url-pill is-collapsed">
        {href ? (
          <a className={className} href={href} onClick={onClick}>
            {label}
          </a>
        ) : (
          // The i18n router prefixes the locale itself; keep this path locale-less.
          <Link className={className} href="/login">
            {label}
            <LinkPendingSpinner />
          </Link>
        )}
      </div>
    </div>
  );
}

/**
 * HeroDashboardCta - an authenticated visitor opens the dashboard. An existing project URL
 * remains read-only in both landing mounts.
 */
function HeroDashboardCta({
  url,
  align,
  shimmer,
}: {
  url: string | null;
  align: 'start' | 'center';
  shimmer: boolean;
}) {
  const tNav = useTranslations('landing.nav');
  const tHero = useTranslations('landing.hero');
  const router = useRouter();
  const [navigating, setNavigating] = useState(false);
  const [faviconError, setFaviconError] = useState(false);
  const domain = url ? normalizeDomain(url) : null;
  const faviconSrc = domain ? `https://icons.duckduckgo.com/ip3/${domain}.ico` : null;

  const go = () => {
    if (navigating) return;
    setNavigating(true);
    router.push('/dashboard');
  };
  const label = tNav('dashboard');

  if (!url) {
    return (
      <div className={`hero-url-form is-${align}`}>
        <Button
          type="button"
          className={`hero-url-busy-icon${shimmer ? ' hero-url-go--shimmer' : ''}${
            navigating ? ' is-loading' : ''
          }`}
          onClick={go}
          disabled={navigating}
          aria-busy={navigating || undefined}
        >
          {label}
          <IconArrowR size={16} />
        </Button>
      </div>
    );
  }

  return (
    <div className={`hero-url-form is-${align}`}>
      <div className="hero-url-pill has-icon">
        <span className="hero-url-ic" aria-hidden="true">
          {faviconSrc && !faviconError ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={faviconSrc} alt="" width={18} height={18} onError={() => setFaviconError(true)} />
          ) : (
            <IconGlobe size={16} />
          )}
        </span>
        {/* Display form: drop the scheme + any trailing slash (the favicon carries the site
            identity; the pill shows a clean, recognizable address). */}
        <span className="hero-url-input hero-url-static" title={url} aria-label={tHero('urlAria')}>
          {url.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}
        </span>
        <Button
          type="button"
          className={`hero-url-busy-icon hero-url-go${shimmer ? ' hero-url-go--shimmer' : ''}${
            navigating ? ' is-loading' : ''
          }`}
          onClick={go}
          disabled={navigating}
          aria-busy={navigating || undefined}
        >
          {label}
          <IconArrowR size={16} />
        </Button>
      </div>
    </div>
  );
}
