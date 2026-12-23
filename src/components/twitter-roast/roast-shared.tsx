'use client';

import { useState, type ReactNode, type Ref, type RefObject } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IconArrowR } from '@/components/app/icons';
import { normalizeHandleInput, toHandleFieldValue } from '@/lib/twitter-roast/handle';
import { Button } from '@/components/ui/button';
import styles from './roast-shared.module.css';
import { BrandMark } from '@/components/brand/logo';
import { ResponsiveShot } from '@/components/landing/responsive-shot';
import { CANARY_EDITOR } from '@/lib/public-image-variants';



export function RoastHero({
  title,
  lead,
  cta,
  busy,
  disabledWhileBusy = true,
  inputRef,
  buttonRef,
  onSubmit,
  children,
}: {
  title: ReactNode;
  lead: ReactNode;
  cta: string;
  busy: boolean;
  /** Jev blocks a second run while one is in flight; X Circle lets a new submit replace it. */
  disabledWhileBusy?: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  buttonRef?: Ref<HTMLButtonElement>;
  /** The canonical handle, or null when the field holds nothing acceptable yet. */
  onSubmit: (handle: string | null, raw: string) => void;
  children?: ReactNode;
}) {
  const t = useTranslations('postAudit');
  const [handle, setHandle] = useState('');
  return (
    <section className={styles.hero}>
      <h1 className={styles.heroTitle}>
        <BrandMark size={56} alt="PostMine" variant="hero" />
        <span>{title}</span>
      </h1>
      <p>{lead}</p>
      <form
        className={styles.roastForm}
        onSubmit={(event) => {
          event.preventDefault();
           
          // URL with or without its scheme - the run receives the canonical handle the route
          // accepts, or null when the field holds nothing acceptable yet. A raw string the
          // parser rejects is never submitted as a handle.
          onSubmit(normalizeHandleInput(handle), handle);
        }}
      >
        <div className={styles.inputWrap}>
          <span className={styles.inputAt} aria-hidden="true">@</span>
          <input
            ref={inputRef}
            value={handle}
             
            // never be doubled: an accepted value collapses to its canonical handle, and any
            // other value loses its leading '@' run, leaving the field empty while there is
            // nothing valid yet instead of rendering a second '@'.
            onChange={(event) => setHandle(toHandleFieldValue(event.target.value))}
            aria-label="X handle or profile link"
            placeholder={t('handlePlaceholder')}
            spellCheck={false}
            autoCapitalize="none"
            autoComplete="off"
            required
          />
        </div>
        {
}
        <div className={`hero-url-form is-cta is-start ${styles.roastCta}`}>
          <div className="hero-url-pill is-collapsed">
            <Button
              ref={buttonRef}
              type="submit"
              className="hero-url-go hero-url-go--shimmer"
              disabled={busy && disabledWhileBusy}
              loading={busy}
            >
              {cta}
            </Button>
          </div>
        </div>
      </form>
      {children}
    </section>
  );
}

 
export function RoastGrowthBlock({
  sectionRef,
  href,
  onCtaClick,
}: {
  sectionRef?: Ref<HTMLElement>;
  /** Sign-in link; the plain locale login page when absent. */
  href?: string;
  onCtaClick?: () => void;
}) {
  const t = useTranslations('postAudit');
  const locale = useLocale();
  return (
    <section ref={sectionRef} className={styles.comeback}>
      <div className={styles.comebackCopy}>
        <h2>
          {t('growth.titleLead')}
          <br />
          <em>{t('growth.titleAccent')}</em>
        </h2>
        <p>{t('growth.body')}</p>
        {
}
        <div className={styles.comebackCta}>
          <div className="hero-url-form is-cta is-start">
            <div className="hero-url-pill is-collapsed">
              <a className="btn btn-primary hero-url-go hero-url-go--shimmer" href={href ?? `/${locale}/login`} onClick={onCtaClick}>
                {t('growth.cta')}
                <IconArrowR size={16} />
              </a>
            </div>
          </div>
        </div>
      </div>
      <div className={styles.comebackArt} aria-hidden="true">
        <ResponsiveShot image={CANARY_EDITOR} alt="" sizes="(max-width: 760px) 230px, 370px" pictureClassName={styles.comebackPicture} deferred />
      </div>
    </section>
  );
}
