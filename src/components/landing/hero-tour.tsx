'use client';

import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { MousePointer2, Pause, Play } from 'lucide-react';
import { AI_ICONS } from '@/components/dash/composer/ai/ai-icons';
import { AirdropIcon } from '@/components/ui/airdrop-icon';
import { AtIcon } from '@/components/ui/at-icon';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { Corners } from './hero';
import { AnalyticsScene, FeedsScene, Fit, MentionsScene, StudioScene, VoiceScene } from './mocks';
import { useClock, useLive, useReducedMotion } from './use-live';
import s from './hero-tour.module.css';

const SCENES = [
  { key: 'feeds', Icon: RssIcon, Scene: FeedsScene },
  { key: 'mentions', Icon: AtIcon, Scene: MentionsScene },
  { key: 'voice', Icon: AI_ICONS.dictate, Scene: VoiceScene },
  { key: 'postStudio', Icon: QuillWrite01Icon, Scene: StudioScene },
  { key: 'analytics', Icon: AirdropIcon, Scene: AnalyticsScene },
] as const;
const SCENE_MS = 8000;
/** One scene: the cursor heads for the first target, clicks it, heads for the second one, clicks it. */
const BEATS = [0.12, 0.26, 0.56, 0.7];

export function HeroTour() {
  const t = useTranslations('landing.tour');
  const names = useTranslations('landing.features.items');
  const root = useRef<HTMLDivElement>(null);
  const pointer = useRef<HTMLSpanElement>(null);
  const live = useLive(root);
  const reduced = useReducedMotion();
  const [index, setIndex] = useState(0);
  const [turn, setTurn] = useState(0);
  const [beat, setBeat] = useState(0);
  const [paused, setPaused] = useState(false);
  const running = live && !paused;
  const step = reduced || beat >= 4 ? 2 : beat >= 2 ? 1 : 0;

  const show = (next: number) => {
    setIndex(next);
    setTurn((n) => n + 1);
    setBeat(0);
  };
  useClock({
    running,
    ms: SCENE_MS,
    turn,
    onProgress: (progress) => {
      root.current?.style.setProperty('--progress', String(progress));
      setBeat(BEATS.filter((at) => progress >= at).length);
    },
    onEnd: () => show((index + 1) % SCENES.length),
  });

  // The cursor follows its target inside the shown scene, in the scene's own box.
  useEffect(() => {
    const dot = pointer.current;
    const stage = dot?.parentElement;
    const goal = stage?.querySelector(`[data-shown] [data-cursor="${beat >= 3 ? 1 : 0}"]`);
    if (!dot || !stage || !goal || beat === 0) return;
    const box = goal.getBoundingClientRect();
    const frame = stage.getBoundingClientRect();
    dot.style.translate = `${box.left - frame.left + Math.min(box.width * 0.6, box.width - 12)}px ${box.top - frame.top + Math.min(box.height * 0.6, 90)}px`;
  }, [beat, index]);

  return (
    <div className={s.tour} ref={root} data-live={running}>
      <Corners className={s.mark} />
      <div className={s.stage} aria-hidden="true">
        {SCENES.map(({ key, Scene }, i) => (
          <div key={key} className={s.scene} data-shown={i === index || undefined}>
            <Fit width={540} height={590}><Scene step={i === index ? step : 0} /></Fit>
          </div>
        ))}
        <span className={s.pointer} ref={pointer} data-on={(beat > 0 && !reduced) || undefined} data-click={beat === 2 || beat === 4 || undefined}>
          <i /><MousePointer2 size={24} />
        </span>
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
