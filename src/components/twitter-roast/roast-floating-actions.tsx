'use client';

import { useEffect, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import styles from './roast.module.css';

/** The sticky public header covers the top of the viewport; a hero button under it is out of reach. */
const HEADER_CLEARANCE = '-96px 0px 0px 0px';



export function RoastFloatingActions({
  heroButtonRef,
  inputRef,
  growthBlockRef,
  busy,
}: {
  heroButtonRef: RefObject<HTMLElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  growthBlockRef: RefObject<HTMLElement | null>;
  busy: boolean;
}) {
  const t = useTranslations('postAudit.floating');
  const locale = useLocale();
  const [showRoast, setShowRoast] = useState(false);
  const [showGrowth, setShowGrowth] = useState(false);

  useEffect(() => {
    const hero = heroButtonRef.current;
    const growth = growthBlockRef.current;
    if (!hero || !growth || typeof IntersectionObserver === 'undefined') return;
    const heroObserver = new IntersectionObserver(
      ([entry]) => setShowRoast(!entry!.isIntersecting),
      { rootMargin: HEADER_CLEARANCE },
    );
    // Visible only while the block is still BELOW the viewport: once it has entered, the pair
    // stays Roast-only through the footer, and returns when the block drops back below.
    const growthObserver = new IntersectionObserver(([entry]) =>
      setShowGrowth(!entry!.isIntersecting && entry!.boundingClientRect.top > 0),
    );
    heroObserver.observe(hero);
    growthObserver.observe(growth);
    return () => {
      heroObserver.disconnect();
      growthObserver.disconnect();
    };
  }, [heroButtonRef, growthBlockRef]);

  if (!showRoast && !showGrowth) return null;

  const backToForm = () => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
    inputRef.current?.focus({ preventScroll: true });
  };

  return (
    <nav className={styles.floatingActions} aria-label={t('label')}>
      {showRoast && (
        <Button
          type="button"
          className={`hero-url-go--shimmer ${styles.floatingRoast}`}
          onClick={backToForm}
          disabled={busy}
          loading={busy}
          aria-label={t('roastAria')}
        >
          {t('roast')}
        </Button>
      )}
      {showGrowth && (
        <a className={`hero-url-go--shimmer ${styles.floatingGrowth}`} href={`/${locale}/login`}>
          <span>{t('growth')}</span>
        </a>
      )}
    </nav>
  );
}
