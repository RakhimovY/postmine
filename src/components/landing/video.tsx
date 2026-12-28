'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Play } from 'lucide-react';
import { Logo } from '@/components/brand/logo';
import { Fit, Workspace } from './mocks';
import s from './video.module.css';

/** The tour video. The card shows a coded picture; the file is requested only after the click. */
export function Video() {
  const t = useTranslations('landing.video');
  const [playing, setPlaying] = useState(false);
  return (
    <section className={s.section} aria-labelledby="landing-video-title">
      <div className={s.card} data-playing={playing || undefined}>
        <div className={s.poster} inert={playing}>
          <span className={s.logo}><Logo markSize={30} /></span>
          <h2 id="landing-video-title" className={s.title}>{t.rich('title', { accent: (chunks) => <em>{chunks}</em> })}</h2>
          <div className={s.screen}><Fit width={980} height={600}><Workspace /></Fit></div>
          <button type="button" className={s.play} aria-label={t('play')} onClick={() => setPlaying(true)}>
            <span><Play size={30} /></span>
          </button>
        </div>
        {playing && <video className={s.video} src="/landing/tour/postmine-tour.mp4" controls autoPlay playsInline />}
      </div>
    </section>
  );
}
