'use client';

import { useEffect, useRef, useState, type CSSProperties, type FocusEvent } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronRight, MousePointerClick } from 'lucide-react';
import { Link } from '@/i18n/navigation';
import { extensionInstallUrl } from '@/lib/extension-availability';
import { DECK_ART } from '@/lib/public-image-variants';
import { AI_ICONS } from '@/components/dash/composer/ai/ai-icons';
import { Appointment01Icon } from '@/components/ui/appointment-01-icon';
import { Award05Icon } from '@/components/ui/award-05-icon';
import { BarChartIcon } from '@/components/ui/bar-chart-icon';
import { PanelToggleIcon } from '@/components/ui/panel-toggle-icon';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { ReplyIcon } from '@/components/ui/reply-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { UserGroupIcon } from '@/components/ui/user-group-icon';
import { LandingCta } from './landing-cta';
import { useLandingCtaState } from './landing-cta-state';
import { ResponsiveShot } from './responsive-shot';
import { DESK_SCENES, PHONE_SCENES, Screen } from './screens';
import { TextArt } from './text-art';
import { useClock, useLive, useReducedMotion } from './use-live';
import cta from './cta.module.css';
import s from './deck.module.css';

const PanelIcon = ({ size }: { size?: number }) => <PanelToggleIcon side="right" size={size} />;
const CARDS = [
  { key: 'feeds', art: 'bubble', image: DECK_ART.valley, icons: [RssIcon, ReplyIcon, BarChartIcon] },
  { key: 'studio', art: 'feather', image: DECK_ART.entrance, icons: [QuillWrite01Icon, UserGroupIcon, Appointment01Icon] },
  { key: 'voice', art: 'mic', image: DECK_ART.lake, icons: [AI_ICONS.dictate, AI_ICONS.improve, Appointment01Icon] },
  { key: 'analytics', art: 'chart', image: DECK_ART.ridge, icons: [UserGroupIcon, Award05Icon, Appointment01Icon] },
  { key: 'x', art: 'arch', image: DECK_ART.rails, icons: [PanelIcon, AI_ICONS.generate, MousePointerClick] },
] as const;
const BEAT_MS = 1500;
/** The same condition as the stacked layout in deck.module.css: a computer or a tablet, and a phone tall enough for a whole card under the header. */
const STACKED = '(min-width: 600px) and (min-height: 740px) and (prefers-reduced-motion: no-preference), (max-width: 599px) and (min-height: 600px) and (prefers-reduced-motion: no-preference)';

function CardAction({ extension }: { extension: boolean }) {
  const t = useTranslations('landing');
  const state = useLandingCtaState();
  const installUrl = extension ? extensionInstallUrl() : null;
  if (installUrl) {
    return <a className={s.action} href={installUrl} target="_blank" rel="noopener noreferrer">{t('deck.items.x.cta')}<ChevronRight size={16} /></a>;
  }
  const signedIn = state?.status === 'authenticated' || state?.status === 'unavailable';
  return <Link className={s.action} href={signedIn ? '/dashboard' : '/login'} prefetch={false}>{signedIn ? t('nav.dashboard') : t('deck.start')}<ChevronRight size={16} /></Link>;
}

function DeckCard({ card, front }: { card: (typeof CARDS)[number]; front: boolean }) {
  const { key, art, image, icons } = card;
  const t = useTranslations('landing.deck');
  const root = useRef<HTMLElement>(null);
  const live = useLive(root) && front;
  const reduced = useReducedMotion();
  const [step, setStep] = useState(0);
  const [beat, setBeat] = useState(0);
  const [turn, setTurn] = useState(0);
  const steps = t.raw(`items.${key}.steps`) as string[];
  const StepIcon = icons[step];
  const go = (next: number) => {
    setStep(next);
    setBeat(0);
    setTurn((n) => n + 1);
  };
  // The whole scene is one list of beats, so the captures of the next step are already there when it starts.
  const lengths = DESK_SCENES[key].map((part) => part.length);
  const at = lengths.slice(0, step).reduce((sum, length) => sum + length, 0) + (reduced ? lengths[step] - 1 : beat);
  useClock({
    running: live,
    ms: lengths[step] * BEAT_MS,
    turn,
    onProgress: (progress) => {
      root.current?.style.setProperty('--progress', String(progress));
      setBeat(Math.min(lengths[step] - 1, Math.floor(progress * lengths[step])));
    },
    onEnd: () => go((step + 1) % steps.length),
  });
  return (
    <article className={s.card} ref={root} data-key={key} data-live={live} aria-labelledby={`deck-${key}`}>
      <div className={s.side}>
        <p className={s.name}>{t(`items.${key}.name`)}</p>
        <CardAction extension={key === 'x'} />
        <p className={s.seeIt}>{t('seeIt')}</p>
        <div className={s.steps} role="group" aria-label={t('seeIt')}>
          {steps.map((label, i) => {
            const Icon = icons[i];
            return (
              <button key={label} type="button" className={s.step} aria-pressed={i === step} onClick={() => go(i)}>
                <Icon size={18} /><span>{label}</span><ChevronRight size={16} />
                <i data-still={reduced || undefined} />
              </button>
            );
          })}
        </div>
        {/* On a phone the steps are bare progress bars, so the open step is named on its own line. */}
        <p className={s.now} aria-hidden="true"><StepIcon size={18} /><span key={step}>{steps[step]}</span></p>
        <TextArt shape={art} live={live} />
      </div>
      <div className={s.main}>
        <h3 id={`deck-${key}`} className={s.heading}>{t(`items.${key}.title`)}</h3>
        <p className={s.text}>{t(`items.${key}.text`)}</p>
        <div className={s.screen}>
          <ResponsiveShot image={image} alt="" sizes="(max-width: 999px) 100vw, 860px" pictureClassName={s.backdrop} deferred />
          <div className={s.window}>
            <Screen className={s.desk} beats={DESK_SCENES[key].flat()} beat={at} />
            <Screen className={s.phone} beats={PHONE_SCENES[key].flat()} beat={at} />
          </div>
          {/* A tap on the picture opens the next step. The step buttons do the same for keyboards and readers. */}
          <button type="button" className={s.next} tabIndex={-1} aria-hidden="true" onClick={() => go((step + 1) % steps.length)} />
        </div>
      </div>
    </article>
  );
}

export function Deck() {
  const t = useTranslations('landing.deck');
  const root = useRef<HTMLDivElement>(null);
  const pin = useRef<HTMLDivElement>(null);
  const [front, setFront] = useState<number | null>(null);

  // Stacked layout: scrolling lifts the front card away and brings the next one forward.
  useEffect(() => {
    const deck = root.current;
    const stack = pin.current;
    if (!deck || !stack) return;
    const cards = [...stack.children] as HTMLElement[];
    const query = window.matchMedia(STACKED);
    let frame = 0;
    const place = () => {
      frame = 0;
      if (!query.matches) {
        setFront(null);
        for (const card of cards) card.removeAttribute('style');
        return;
      }
      const style = getComputedStyle(stack);
      const top = parseFloat(style.top);
      const step = parseFloat(style.getPropertyValue('--step'));
      const travel = deck.offsetHeight - stack.offsetHeight;
      const place = Math.max(0, Math.min(1, (top - deck.getBoundingClientRect().top) / travel)) * (cards.length - 0.55);
      const current = Math.min(cards.length - 1, Math.floor(place));
      const leaving = current === cards.length - 1 ? 0 : Math.max(0, (place - current - 0.15) / 0.85);
      cards.forEach((card, i) => {
        const depth = i - current - leaving;
        card.style.zIndex = String(cards.length - i);
        // A card that is gone or deep in the stack is transparent, not hidden: Tab and Shift+Tab still reach it, and its focus brings it forward.
        card.style.opacity = depth <= -1 || depth > 2.6 ? '0' : '1';
        card.style.transform = depth < 0
          ? `translateY(${(depth * (card.offsetHeight + top + 40)).toFixed(1)}px)`
          : `translateY(${(Math.min(depth, 2.4) * step).toFixed(1)}px) scale(${(1 - Math.min(depth, 3) * 0.047).toFixed(4)})`;
      });
      setFront(leaving > 0.5 ? current + 1 : current);
    };
    const queue = () => { frame ||= requestAnimationFrame(place); };
    place();
    window.addEventListener('scroll', queue, { passive: true });
    window.addEventListener('resize', queue, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', queue);
      window.removeEventListener('resize', queue);
    };
  }, []);

  // Keyboard focus inside a covered card scrolls the stack to that card.
  const reveal = (event: FocusEvent<HTMLDivElement>) => {
    const deck = root.current;
    const stack = pin.current;
    if (!deck || !stack || front === null) return;
    const index = [...stack.children].findIndex((card) => card.contains(event.target));
    if (index < 0 || index === front) return;
    const travel = deck.offsetHeight - stack.offsetHeight;
    window.scrollTo({ top: deck.getBoundingClientRect().top + window.scrollY - parseFloat(getComputedStyle(stack).top) + (travel * (index + 0.1)) / (CARDS.length - 0.55) });
  };

  return (
    <section id="features" className={s.deck} style={{ '--count': CARDS.length } as CSSProperties}>
      {/* The track is the road the pinned stack travels; the button below it stays clear of the stack. */}
      <div className={s.track} ref={root}>
        <div className={s.pin} ref={pin} onFocus={reveal}>
          {CARDS.map((card, i) => <DeckCard key={card.key} card={card} front={front === null || front === i} />)}
        </div>
      </div>
      {/* Below 1000px the cards carry no button of their own: one "start" closes the five. */}
      <div className={`${s.start} ${cta.cta}`}><LandingCta cta={t('start')} plus /></div>
    </section>
  );
}
