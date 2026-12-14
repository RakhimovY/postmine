'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { preload } from 'react-dom';
import { Link, useRouter } from '@/i18n/navigation';
import { isSelfHostOriginPair } from '@/lib/csp';
import { SELF_HOST_URL } from '@/components/public/socials';
import { HERO_SHOT, variantSrc, variantSrcSet, type PublicImageVariant } from '@/lib/public-image-variants';
import { LandingCta } from './landing-cta';
import { useLandingCtaState } from './landing-cta-state';
import { LandingBadge } from './landing-badge';
import { IconArrowR, IconXLogo } from '@/components/app/icons';
import { LocalXSetup } from '@/components/auth/local-x-setup';
import { LinkPendingSpinner } from '@/components/public/link-pending';
import { Button } from '@/components/ui/button';
import { PublicContainer } from '@/components/ui/public-container';
import s from './landing-hero.module.css';

const PHRASE_KEYS = ['phraseBrand', 'phraseFollowing', 'phraseImpressions'] as const;
const PHRASE_MS = 3200;

function reducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function HeroBadge() {
  const t = useTranslations('landing.hero');

  return <LandingBadge icon={<IconXLogo size={16} />} label={t('badge')} />;
}

/** Hosted first screen: the primary CTA plus the free self-host action on the repository. */
function HostedActions() {
  const t = useTranslations('landing.hero');
  return (
    <div className={s.ctaActions}>
      <LandingCta align="center" shimmer />
      <Button variant="secondary" asChild>
        <a href={SELF_HOST_URL} target="_blank" rel="noopener noreferrer">{t('selfHost')}</a>
      </Button>
    </div>
  );
}

function SelfHostActions() {
  const t = useTranslations('landing.hero');
  const state = useLandingCtaState();
  const router = useRouter();
  return (
    <div className={s.ctaActions}>
      {state?.status === 'authenticated' || state?.status === 'unavailable' ? (
        <LandingCta align="center" shimmer />
      ) : (
        <LocalXSetup onConfigured={() => router.push('/login')}>
          {(check, busy) => (
            <Button asChild loading={busy}>
              <Link href="/login" onClick={(event) => { event.preventDefault(); check(); }}>
                {t('connectX')}<IconArrowR /><LinkPendingSpinner />
              </Link>
            </Button>
          )}
        </LocalXSetup>
      )}
      <Button variant="secondary" asChild>
        <a href="https://postmine.tech/" rel="noreferrer">{t('tryHosted')}</a>
      </Button>
    </div>
  );
}

/** The rotating phrase: the old word blurs out while the new one blurs in. Holds the first phrase under reduced motion. */
function MorphPhrase() {
  const t = useTranslations('landing.hero');
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (reducedMotion()) return;
    const id = window.setInterval(() => setStep((n) => n + 1), PHRASE_MS);
    return () => window.clearInterval(id);
  }, []);
  const phrase = (n: number) => t(PHRASE_KEYS[n % PHRASE_KEYS.length]);
  return (
    <span className={s.word}>
      {step > 0 && <span key={`out-${step}`} className={s.morphOut}>{phrase(step - 1)}</span>}
      <span key={`in-${step}`} className={step > 0 ? s.morphIn : undefined} data-phrase="current">{phrase(step)}</span>
    </span>
  );
}

const HERO_IMAGE_SIZES = '(min-width: 640px) 1100px, 100vw';

/** The first-screen hint: the active scheme's AVIF candidates, high fetch priority, the same candidates the picture uses. */
function preloadHero() {
  for (const [shot, scheme] of [[HERO_SHOT.dark, 'dark'], [HERO_SHOT.light, 'light']] as const) {
    preload(variantSrc(shot, 'avif'), {
      as: 'image',
      type: 'image/avif',
      fetchPriority: 'high',
      imageSrcSet: variantSrcSet(shot, 'avif'),
      imageSizes: HERO_IMAGE_SIZES,
      media: `(prefers-color-scheme: ${scheme})`,
    });
  }
}

function HeroPicture({ shot, scheme, alt, className }: { shot: PublicImageVariant; scheme: 'dark' | 'light'; alt: string; className: string }) {
  const media = `(prefers-color-scheme: ${scheme})`;
  return (
    <picture className={className} data-hero-scheme={scheme}>
      <source type="image/avif" media={media} srcSet={variantSrcSet(shot, 'avif')} sizes={HERO_IMAGE_SIZES} />
      <source type="image/webp" media={media} srcSet={variantSrcSet(shot, 'webp')} sizes={HERO_IMAGE_SIZES} />
      <img alt={alt} fetchPriority="high" width={shot.width} height={shot.height} />
    </picture>
  );
}

function HeroHome() {
  const t = useTranslations('landing.hero');
  const stage = useRef<HTMLDivElement>(null);
  preloadHero();

  useEffect(() => {
    const root = stage.current?.closest('[data-app-scope]');
    if (!root) return;
    const syncTheme = () => {
      for (const picture of stage.current?.querySelectorAll('picture') ?? []) {
        if (!picture.getClientRects().length) continue;
        const img = picture.querySelector('img');
        if (!img || img.currentSrc || img.hasAttribute('src')) continue;
        const shot = picture.dataset.heroScheme === 'light' ? HERO_SHOT.light : HERO_SHOT.dark;
        img.sizes = HERO_IMAGE_SIZES;
        img.srcset = variantSrcSet(shot, 'webp');
        img.src = variantSrc(shot, 'webp');
      }
    };
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(root, { attributes: true, attributeFilter: ['data-app-theme'] });
    const scheme = window.matchMedia('(prefers-color-scheme: light)');
    scheme.addEventListener('change', syncTheme);
    return () => {
      observer.disconnect();
      scheme.removeEventListener('change', syncTheme);
    };
  }, []);

  const alt = t('screenshotAlt');
  return (
    <div className={s.window} ref={stage} data-reveal="scale">
      <HeroPicture shot={HERO_SHOT.dark} scheme="dark" alt={alt} className={s.shotDark} />
      <HeroPicture shot={HERO_SHOT.light} scheme="light" alt={alt} className={s.shotLight} />
    </div>
  );
}

/**
 * The landing hero (product stage): badge, the crawlable static tagline (sr-only H1), the decorative lockup
 * ("Grow your", X logo, morphing phrase), sub, CTA and the product screenshot.
 */
export function LandingHero() {
  const t = useTranslations('landing.hero');

  return (
    <section className={s.hero} aria-labelledby="landing-hero-title">
      <PublicContainer className={s.inner}>
        <div className={s.copy} data-reveal="up">
          <HeroBadge />
          { }
          <h1 id="landing-hero-title" className="sr-only">{t('title')}</h1>
          <div className={s.title} aria-hidden="true" data-hero-lockup>
            {t('titleLead')} <IconXLogo className={s.xLogo} /> <MorphPhrase />
          </div>
          <p className={s.sub}>{t('sub')}</p>
          <p className={s.note}>{t('selfHostNote')}</p>
          <div className={s.cta}>
            {isSelfHostOriginPair() ? <SelfHostActions /> : <HostedActions />}
          </div>
        </div>
        <HeroHome />
      </PublicContainer>
    </section>
  );
}
