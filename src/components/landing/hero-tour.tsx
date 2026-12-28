'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Pause, Play } from 'lucide-react';
import { AI_ICONS } from '@/components/dash/composer/ai/ai-icons';
import { AirdropIcon } from '@/components/ui/airdrop-icon';
import { AtIcon } from '@/components/ui/at-icon';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { Corners } from './hero';
import { PHONE_SCENES, Screen } from './screens';
import { useClock, useLive, useReducedMotion } from './use-live';
import s from './hero-tour.module.css';

const SCENES = [
  { key: 'feeds', Icon: RssIcon, beats: PHONE_SCENES.feeds.slice(0, 2).flat() },
  { key: 'mentions', Icon: AtIcon, beats: PHONE_SCENES.mentions.flat() },
  { key: 'voice', Icon: AI_ICONS.dictate, beats: PHONE_SCENES.voice.flat() },
  { key: 'postStudio', Icon: QuillWrite01Icon, beats: [...PHONE_SCENES.studio[0], ...PHONE_SCENES.studio[2]] },
  { key: 'analytics', Icon: AirdropIcon, beats: PHONE_SCENES.analytics.slice(0, 2).flat() },
] as const;
const BEAT_MS = 1500;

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
  const { beats } = SCENES[index];

  const show = (next: number) => {
    setIndex(next);
    setTurn((n) => n + 1);
    setBeat(0);
  };
  useClock({
    running,
    ms: beats.length * BEAT_MS,
    turn,
    onProgress: (progress) => {
      root.current?.style.setProperty('--progress', String(progress));
      setBeat(Math.min(beats.length - 1, Math.floor(progress * beats.length)));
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
            {[0, 1, SCENES.length - 1].includes((i - index + SCENES.length) % SCENES.length) && (
              <Screen phone beats={scene.beats} beat={i === index ? (reduced ? scene.beats.length - 1 : beat) : 0} say={scene.key === 'voice' ? t('spoken') : undefined} />
            )}
          </div>
        ))}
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
        {!reduced && (
          <button type="button" className={s.hold} aria-label={paused ? t('play') : t('pause')} onClick={() => setPaused(!paused)}>
            {paused ? <Play size={16} /> : <Pause size={16} />}
          </button>
        )}
      </div>
    </div>
  );
}
