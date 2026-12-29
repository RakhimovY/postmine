'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { PublicContainer } from '@/components/ui/public-container';
import { CLOSING_BIRD, variantSrc, variantSrcSet } from '@/lib/public-image-variants';
import { Corners } from './corners';
import { LandingCta } from './landing-cta';
import cta from './cta.module.css';
import s from './closing.module.css';

const SIZES = '(max-width: 639px) 132px, 218px';

export const renderCopyAccent = (chunks: ReactNode) => <span className="rbp-copy-accent">{chunks}</span>;

/**
 * The one closing block of the public site: the hero's frame once more, and the paper bird with its lantern at the arches of the mine.
 * `href` and `onClick` replace the signed-out button's plain login link; `copy` replaces the title, the line under it and the button text.
 * `flush` is for a page whose own column already has the side padding.
 */
export function Closing({ href, onClick, copy, flush }: { href?: string; onClick?: () => void; copy?: { title: ReactNode; sub: string; cta: string }; flush?: boolean }) {
  const t = useTranslations('landing.finalCta');
  return (
    <PublicContainer as="section" width={flush ? 'flush' : 'standard'} className={s.section} aria-labelledby="landing-closing-title">
      <div className={s.frame}>
        <Corners />
        <div className={s.copy}>
          <h2 id="landing-closing-title">{copy?.title ?? t.rich('title', { accent: renderCopyAccent })}</h2>
          <p className={s.sub}>{copy?.sub ?? t('sub')}</p>
          <div className={`${s.action} ${cta.cta}`}><LandingCta cta={copy?.cta ?? t('cta')} href={href} onClick={onClick} plus /></div>
        </div>
        <div className={s.art} aria-hidden="true">
          <i /><i /><i /><i />
          <picture>
            <source type="image/avif" srcSet={variantSrcSet(CLOSING_BIRD, 'avif')} sizes={SIZES} />
            <img src={variantSrc(CLOSING_BIRD, 'webp')} srcSet={variantSrcSet(CLOSING_BIRD, 'webp')} sizes={SIZES} width={CLOSING_BIRD.width} height={CLOSING_BIRD.height} alt="" loading="lazy" decoding="async" />
          </picture>
        </div>
      </div>
    </PublicContainer>
  );
}
