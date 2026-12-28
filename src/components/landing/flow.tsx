'use client';

import { useRef, useState, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { Check } from 'lucide-react';
import { BrandMark } from '@/components/brand/logo';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import { INPUT_SCENES, PART_SCENES } from './flow-scenes';
import { Screen, type Beat } from './screens';
import { useLive } from './use-live';
import s from './flow.module.css';

/** The stage is drawn on a 1040 x 918 board; `x` is the centre of a card on it. */
const INPUTS = [{ key: 'posts', x: 127 }, { key: 'voice', x: 389 }, { key: 'topics', x: 651 }, { key: 'product', x: 913 }] as const;
const PARTS = ['finds', 'writes', 'plans', 'measures'] as const;
const OUTPUTS: ReadonlyArray<{ key: 'feeds' | 'composer' | 'studio' | 'analytics' | 'agents'; x: number; y: number; w: number; beat: Beat | null }> = [
  { key: 'feeds', x: 92, y: 600, w: 184, beat: { shot: 'feeds-reply-ready-phone', at: [0, 212, 360, 494] } },
  { key: 'composer', x: 292, y: 576, w: 184, beat: { shot: 'composer-recording-2-phone', at: [0, 0, 360, 262], say: true } },
  { key: 'studio', x: 520, y: 552, w: 240, beat: { shot: 'studio-review-phone', at: [-25, 0, 410, 444] } },
  { key: 'analytics', x: 748, y: 576, w: 184, beat: { shot: 'analytics-page-phone', at: [0, 0, 360, 516] } },
  { key: 'agents', x: 948, y: 600, w: 184, beat: null },
];

const WIRES = [
  ...INPUTS.map(({ x }, i) => ({ d: `M${x} 172 C${x} 216 520 192 520 236`, delay: i * -0.45 })),
  { d: 'M520 320 V360', delay: -0.2 },
  ...OUTPUTS.map(({ x, y }, i) => ({ d: `M520 522 C520 ${y - 18} ${x} 522 ${x} ${y}`, delay: i * -0.35 })),
];

export function Flow() {
  const t = useTranslations('landing.flow');
  const root = useRef<HTMLElement>(null);
  const live = useLive(root);
  const [part, setPart] = useState<(typeof PARTS)[number]>('finds');
  return (
    <section className={s.section} ref={root} data-live={live} aria-labelledby="landing-flow-title">
      <h2 id="landing-flow-title" className={s.title}>{t.rich('title', { line: (chunks) => <span>{chunks}</span> })}</h2>
      <div className={s.stage}>
        <svg className={s.wires} viewBox="0 0 1040 918" aria-hidden="true">
          {WIRES.map(({ d }) => <path key={d} className={s.wire} d={d} />)}
          {WIRES.map(({ d, delay }) => <path key={d} className={s.comet} d={d} pathLength={1} style={{ '--delay': `${delay}s` } as CSSProperties} />)}
        </svg>
        <ul className={s.inputs}>
          {INPUTS.map(({ key, x }) => {
            const Scene = INPUT_SCENES[key];
            return <li key={key} className={s.input} style={{ '--x': x } as CSSProperties}><span>{t(`inputs.${key}`)}</span><Scene /></li>;
          })}
        </ul>
        <div className={s.hub} aria-hidden="true">
          <svg className={s.fork} viewBox="0 0 100 24" preserveAspectRatio="none">
            {[0, 100].map((x) => (
              <g key={x}>
                <path className={s.wire} d={`M${x} 0 C${x} 15 50 6 50 24`} />
                <path className={s.comet} pathLength={1} d={`M${x} 0 C${x} 15 50 6 50 24`} />
              </g>
            ))}
          </svg>
          <i /><span><BrandMark size={54} loading="lazy" /></span>
        </div>
        <SegmentedToggle
          className={s.switcher}
          ariaLabel={t('switcher')}
          options={PARTS.map((key) => ({ value: key, label: t(`parts.${key}.name`) }))}
          value={part}
          onChange={setPart}
          variant="accent"
        />
        <ul className={s.bar}>
          {PARTS.map((key) => {
            const Scene = PART_SCENES[key];
            return <li key={key} data-selected={key === part || undefined}><span><b>{t(`parts.${key}.name`)}</b> <small>{t(`parts.${key}.text`)}</small></span><Scene /></li>;
          })}
        </ul>
        <ul className={s.outputs}>
          {OUTPUTS.map(({ key, x, y, w, beat }, i) => (
            <li key={key} data-key={key} data-selected={PARTS[i] === part || undefined} className={s.output} style={{ '--x': x, '--y': y, '--w': w } as CSSProperties}>
              <span>{t(`outputs.${key}`)}</span>
              <div aria-hidden="true">
                {beat ? <Screen beats={[beat]} beat={0} /> : (
                  <div className={s.chat}><p>{t('agents.ask')}</p><span><BrandMark size={18} loading="lazy" />PostMine<Check size={14} /></span><p>{t('agents.done')}</p><Screen className={s.draft} beats={[{ shot: 'studio-review-phone', at: [8, 47, 344, 197] }]} beat={0} /></div>
                )}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
