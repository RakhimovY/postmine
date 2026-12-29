'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Play } from 'lucide-react';
import { Logo } from '@/components/brand/logo';
import { TOUR_POSTER } from '@/lib/public-image-variants';
import { ResponsiveShot } from './responsive-shot';
import { Screen } from './screens';
import s from './video.module.css';

/** The film. Its address carries the first eight characters of the file's sha256: a new film has a new address, so no browser plays an old copy from its cache. */
const FILM = '/landing/tour/postmine-tour.mp4?v=b7808286';

/** Called as the click mounts the video: phones refuse sound that was not started by a tap. The film takes the focus, so Space pauses it. */
const start = (video: HTMLVideoElement | null) => {
  void video?.play();
  video?.focus();
};

/**
 * The tour video. The card shows a still picture; the file is requested only after the click.
 * On a phone the picture is a frame of the film in the film's own shape, so the tap changes no size,
 * and the video carries no playsInline: an iPhone opens it in the system player, where it can be turned sideways.
 */
export function Video() {
  const t = useTranslations('landing.video');
  const [playing, setPlaying] = useState(false);
  return (
    <section className={s.section} aria-labelledby="landing-video-title">
      <div className={s.card} data-playing={playing || undefined}>
        <div className={s.poster}>
          <span className={s.logo}><Logo markSize={30} /></span>
          <h2 id="landing-video-title" className={s.title}>{t.rich('title', { accent: (chunks) => <em>{chunks}</em> })}</h2>
          <div className={s.screen}>
            <Screen className={s.desk} beats={[{ shot: 'app-home', at: [0, 0, 1440, 900] }]} beat={0} />
            <ResponsiveShot image={TOUR_POSTER} alt="" sizes="(max-width: 639px) calc(100vw - 32px), 1px" pictureClassName={s.phone} deferred />
          </div>
          <button type="button" className={s.play} aria-label={t('play')} inert={playing} onClick={() => setPlaying(true)}>
            <span><Play size={30} /></span>
          </button>
        </div>
        {playing && <video className={s.video} src={FILM} controls ref={start} />}
      </div>
    </section>
  );
}
