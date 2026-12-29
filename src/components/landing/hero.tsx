'use client';

import { useRef } from 'react';
import { useTranslations } from 'next-intl';
import { Link, useRouter } from '@/i18n/navigation';
import { isSelfHostOriginPair } from '@/lib/csp';
import { SELF_HOST_URL } from '@/components/public/socials';
import { IconArrowR, IconGithub } from '@/components/app/icons';
import { LocalXSetup } from '@/components/auth/local-x-setup';
import { LinkPendingSpinner } from '@/components/public/link-pending';
import { Button } from '@/components/ui/button';
import { LandingCta } from './landing-cta';
import { useLandingCtaState } from './landing-cta-state';
import { HeroBirds } from './hero-birds';
import { HeroTour } from './hero-tour';
import cta from './cta.module.css';
import s from './hero.module.css';

/** Hosted first screen: the cloud CTA (signed-in visitors keep the dashboard CTA) plus the free self-host pill. */
function HostedActions() {
  const t = useTranslations('landing.hero');
  return (
    <>
      <LandingCta cta={t('cloudCta')} plus />
      <a className={cta.quiet} href={SELF_HOST_URL} target="_blank" rel="noopener noreferrer">
        <IconGithub size={18} />
        {t('selfHost')}
      </a>
    </>
  );
}

function SelfHostActions() {
  const t = useTranslations('landing.hero');
  const state = useLandingCtaState();
  const router = useRouter();
  return (
    <>
      {state?.status === 'authenticated' || state?.status === 'unavailable' ? (
        <LandingCta plus />
      ) : (
        <LocalXSetup onConfigured={() => router.push('/login')}>
          {(check, busy) => (
            <Button asChild loading={busy} className="hero-url-go">
              <Link href="/login" onClick={(event) => { event.preventDefault(); check(); }}>
                {t('connectX')}<IconArrowR /><LinkPendingSpinner />
              </Link>
            </Button>
          )}
        </LocalXSetup>
      )}
      <a className={s.selfHost} href="https://postmine.tech/" rel="noreferrer">{t('tryHosted')}</a>
    </>
  );
}

const CORNERS = ['tl', 'tr', 'bl', 'br'] as const;
export function Corners({ className }: { className?: string }) {
  return CORNERS.map((at) => <span key={at} className={`${s.corner} ${className ?? ''}`} data-at={at} aria-hidden="true" />);
}

export function Hero() {
  const t = useTranslations('landing.hero');
  const selfHosted = isSelfHostOriginPair();
  const copy = useRef<HTMLDivElement>(null);
  const actions = useRef<HTMLDivElement>(null);

  return (
    <section className={s.hero} aria-labelledby="landing-hero-title">
      <div className={s.frame}>
        <div className={s.copy} ref={copy}>
          <Corners />
          <HeroBirds area={copy} target={actions} />
          <h1 id="landing-hero-title" className={s.title}>
            {t.rich('title', { line: (chunks) => <span>{chunks}</span>, accent: (chunks) => <em>{chunks}</em> })}
          </h1>
          <p className={s.caption}>{t.rich('caption', { strong: (chunks) => <strong>{chunks}</strong> })}</p>
          <div className={`${s.actions} ${cta.cta}`} ref={actions}>{selfHosted ? <SelfHostActions /> : <HostedActions />}</div>
          {!selfHosted && <p className={s.terms}>{t('terms')}</p>}
        </div>
        <HeroTour />
      </div>
    </section>
  );
}
