'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Pause, Play } from 'lucide-react';
import { AI_ICONS } from '@/components/dash/composer/ai/ai-icons';
import { AirdropIcon } from '@/components/ui/airdrop-icon';
import { AtIcon } from '@/components/ui/at-icon';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { Corners } from './corners';
import { Screen, TOUR_SCENES } from './screens';
import { useClock, useLive, useReducedMotion } from './use-live';
import s from './hero-tour.module.css';

const SCENES = [
  { key: 'feeds', Icon: RssIcon, beats: TOUR_SCENES.feeds },
  { key: 'mentions', Icon: AtIcon, beats: TOUR_SCENES.mentions },
  { key: 'voice', Icon: AI_ICONS.dictate, beats: TOUR_SCENES.voice },
  { key: 'postStudio', Icon: QuillWrite01Icon, beats: TOUR_SCENES.studio },
  { key: 'analytics', Icon: AirdropIcon, beats: TOUR_SCENES.analytics },
] as const;
const BEAT_MS = 1500;
/** Where each width of the tour is the one on screen (the phone layout of hero-tour.module.css): the page's first product picture is fetched there at once. */
const FIRST = { wide: '(min-width: 640px)', phone: '(max-width: 639px)' } as const;

export function HeroTour() {
  const t = useTranslations('landing.tour');
  const names = useTranslations('landing.features.items');
  const root = useRef<HTMLDivElement>(null);
  const live = useLive(root);
  const reduced = useReducedMotion();
  const [index, setIndex] = useState(0);
  const [turn, setTurn] = useState(0);
  const [beat, setBeat] = useState(0);
  const [paused, setPaused] = useState(false);
  const running = live && !paused;
  const length = SCENES[index].beats.wide.length;
  const { key: nowKey, Icon: NowIcon } = SCENES[index];

  const show = (next: number) => {
    setIndex(next);
    setTurn((n) => n + 1);
    setBeat(0);
  };
  useClock({
    running,
    ms: length * BEAT_MS,
    turn,
    onProgress: (progress) => {
      root.current?.style.setProperty('--progress', String(progress));
      setBeat(Math.min(length - 1, Math.floor(progress * length)));
    },
    onEnd: () => show((index + 1) % SCENES.length),
  });

  return (
    <div className={s.tour} ref={root} data-live={running}>
      <Corners className={s.mark} />
      <div className={s.stage} aria-hidden="true">
        {SCENES.map((scene, i) => (
          <div key={scene.key} className={s.scene} data-shown={i === index || undefined}>
            {/* The shown scene, the one before it (it fades out) and the next one: nothing else is downloaded yet. */}
            {[0, 1, SCENES.length - 1].includes((i - index + SCENES.length) % SCENES.length) && (['wide', 'phone'] as const).map((width) => (
              <Screen key={width} className={s[width]} beats={scene.beats[width]} beat={i === index ? (reduced ? scene.beats[width].length - 1 : beat) : 0} eager={i === 0 ? FIRST[width] : undefined} />
            ))}
          </div>
        ))}
        {/* A tap on the picture opens the next scene, as in any story player. The tabs do the same for keyboards and readers. */}
        <button type="button" className={s.next} tabIndex={-1} onClick={() => show((index + 1) % SCENES.length)} />
      </div>
      <div className={s.controls}>
        <div className={s.tabs} role="group" aria-label={t('label')}>
          {SCENES.map(({ key, Icon }, i) => (
            <button key={key} type="button" className={s.tab} aria-pressed={i === index} aria-label={names(`${key}.title`)} onClick={() => show(i)}>
              <Icon size={18} />
              <span className={s.name}><span>{names(`${key}.title`)}</span></span>
              <span className={s.progress} />
            </button>
          ))}
        </div>
        {/* On a phone the tabs are bare progress bars, so the open scene is named on its own line. */}
        <p className={s.now} aria-hidden="true"><NowIcon size={18} /><span key={nowKey}>{names(`${nowKey}.title`)}</span></p>
        {!reduced && (
          <button type="button" className={s.hold} aria-label={paused ? t('play') : t('pause')} onClick={() => setPaused(!paused)}>
            {paused ? <Play size={16} /> : <Pause size={16} />}
          </button>
        )}
      </div>
    </div>
  );
}
