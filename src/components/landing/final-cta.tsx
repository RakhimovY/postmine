'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { CLOSING_BIRD, CTA_TUNNEL } from '@/lib/public-image-variants';
import { LandingCta } from './landing-cta';
import { PixelReveal } from './pixel-reveal';
import { ResponsiveShot } from './responsive-shot';
import hero from './hero.module.css';
import s from './landing-page.module.css';

export const renderCopyAccent = (chunks: ReactNode) => <span className="rbp-copy-accent">{chunks}</span>;

/** The one closing CTA of the public site. `href` and `onClick` replace the signed-out button's plain login link. */
export function FinalCta({ href, onClick, landing = false }: { href?: string; onClick?: () => void; landing?: boolean }) {
  const t = useTranslations('landing.finalCta');
  return (
    <section className="wrap lsec lsec-cta">
      <div className={landing ? s.closing : 'lcta-panel'}>
        {landing
          ? <ResponsiveShot image={CLOSING_BIRD} alt="" sizes="(max-width: 639px) 49vw, (max-width: 1146px) 30vw, 320px" pictureClassName={s.perch} deferred />
          : <ResponsiveShot image={CTA_TUNNEL} alt="" sizes="(max-width: 760px) 190vw, 1100px" pictureClassName="lcta-art" deferred />}
        <div className={landing ? undefined : 'lcta-body'}>
          <h2 className={landing ? undefined : 'lcta-title'}>{t.rich('title', { accent: renderCopyAccent })}</h2>
          <p className={landing ? undefined : 'lcta-sub'}>{t('sub')}</p>
          <div className={landing ? hero.actions : 'lcta-form'}>
            <LandingCta cta={t('cta')} href={href} onClick={onClick} plus={landing} />
          </div>
        </div>
        {!landing && <PixelReveal />}
      </div>
    </section>
  );
}
