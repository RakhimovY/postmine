'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { CTA_TUNNEL } from '@/lib/public-image-variants';
import { LandingCta } from './landing-cta';
import { PixelReveal } from './pixel-reveal';
import { ResponsiveShot } from './responsive-shot';

export const renderCopyAccent = (chunks: ReactNode) => <span className="rbp-copy-accent">{chunks}</span>;

/**
 * The one closing CTA of the public site. `href` and `onClick` replace the signed-out button's plain
 * login link; `copy` replaces the landing's title, line under it and signed-out button text.
 */
export function FinalCta({ href, onClick, copy }: { href?: string; onClick?: () => void; copy?: { title: ReactNode; sub: string; cta: string } }) {
  const t = useTranslations('landing.finalCta');
  return (
    <section className="wrap lsec lsec-cta">
      <div className="lcta-panel">
        {/* On a phone only the right part shows, so the picture is drawn about 1.9 screens wide. */}
        <ResponsiveShot image={CTA_TUNNEL} alt="" sizes="(max-width: 760px) 190vw, 1100px" pictureClassName="lcta-art" deferred />
        <div className="lcta-body">
          <h2 className="lcta-title">{copy?.title ?? t.rich('title', { accent: renderCopyAccent })}</h2>
          <p className="lcta-sub">{copy?.sub ?? t('sub')}</p>
          <div className="lcta-form">
            <LandingCta cta={copy?.cta ?? t('cta')} href={href} onClick={onClick} />
          </div>
        </div>
        <PixelReveal />
      </div>
    </section>
  );
}
