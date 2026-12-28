'use client';

import { useTranslations } from 'next-intl';
import { CLOSING_BIRD, variantSrc, variantSrcSet } from '@/lib/public-image-variants';
import { renderCopyAccent } from './final-cta';
import { Corners } from './hero';
import { LandingCta } from './landing-cta';
import cta from './cta.module.css';
import s from './closing.module.css';

const SIZES = '(max-width: 639px) 132px, 218px';

/** The landing's last block: the hero's frame once more, and the paper bird with its lantern at the arches of the mine. Other pages keep FinalCta. */
export function Closing() {
  const t = useTranslations('landing.finalCta');
  return (
    <section className={`wrap ${s.section}`} aria-labelledby="landing-closing-title">
      <div className={s.frame}>
        <Corners />
        <div className={s.copy}>
          <h2 id="landing-closing-title">{t.rich('title', { accent: renderCopyAccent })}</h2>
          <p className={s.sub}>{t('sub')}</p>
          <div className={`${s.action} ${cta.cta}`}><LandingCta cta={t('cta')} plus /></div>
        </div>
        <div className={s.art} aria-hidden="true">
          <i /><i /><i /><i />
          <picture>
            <source type="image/avif" srcSet={variantSrcSet(CLOSING_BIRD, 'avif')} sizes={SIZES} />
            <img src={variantSrc(CLOSING_BIRD, 'webp')} srcSet={variantSrcSet(CLOSING_BIRD, 'webp')} sizes={SIZES} width={CLOSING_BIRD.width} height={CLOSING_BIRD.height} alt="" loading="lazy" decoding="async" />
          </picture>
        </div>
      </div>
    </section>
  );
}
