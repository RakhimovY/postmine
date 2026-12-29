'use client';

import { useRef, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { Check } from 'lucide-react';
import { BrandMark } from '@/components/brand/logo';
import { INPUT_SCENES, PART_SCENES } from './flow-scenes';
import { Screen, type Beat } from './screens';
import { useLive } from './use-live';
import s from './flow.module.css';

/** The stage is drawn on a 1040 x 918 board; `x` is the centre of a card on it. */
const INPUTS = [{ key: 'posts', x: 127 }, { key: 'voice', x: 389 }, { key: 'topics', x: 651 }, { key: 'product', x: 913 }] as const;
const PARTS = ['finds', 'writes', 'plans', 'measures'] as const;
const OUTPUTS: ReadonlyArray<{ key: 'feeds' | 'composer' | 'studio' | 'analytics' | 'agents'; x: number; y: number; w: number; beat: Beat | null }> = [
  { key: 'feeds', x: 92, y: 600, w: 184, beat: { shot: 'feeds-reply-ready-phone', at: [0, 213, 360, 490] } },
  { key: 'composer', x: 292, y: 576, w: 184, beat: { shot: 'composer-recording-2-phone', at: [-3, 0, 366, 266], say: true } },
  { key: 'studio', x: 520, y: 552, w: 240, beat: { shot: 'studio-review-phone', at: [-25, 0, 410, 444] } },
  { key: 'analytics', x: 748, y: 576, w: 184, beat: { shot: 'analytics-page-phone', at: [-14, 0, 388, 520] } },
  { key: 'agents', x: 948, y: 600, w: 184, beat: null },
];

type Wire = { d: string; delay?: number };
/** The pulse on an output's line and the ring of its card share this start. */
const outputDelay = (i: number) => i * -0.35;
const WIRES: Wire[] = [
  ...INPUTS.map(({ x }, i) => ({ d: `M${x} 172 C${x} 216 520 192 520 236`, delay: i * -0.45 })),
  { d: 'M520 320 V360', delay: -0.2 },
  ...OUTPUTS.map(({ x, y }, i) => ({ d: `M520 522 C520 ${y - 18} ${x} 522 ${x} ${y}`, delay: outputDelay(i) })),
];
/** The same scheme on a phone, one column drawn 358 wide: the inputs two by two, the mark, the four parts, then the outputs as leaves on one stem. */
const SPINE: Wire[] = [
  { d: 'M179 227 V498', delay: 0 },
  { d: 'M87 454 C87 494 179 458 179 498', delay: -0.7 },
  { d: 'M271 454 C271 494 179 458 179 498', delay: -1.4 },
  { d: 'M179 582 V610', delay: -0.2 },
  { d: 'M179 1248 V1372', delay: -1 },
  ...[1293, 1331].flatMap((y) => [-1, 1].map((side) => ({ d: `M179 ${y - 20} C179 ${y - 6} ${179 + side * 2} ${y} ${179 + side * 10} ${y}` }))),
];

function Wires({ className, box, wires }: { className: string; box: string; wires: Wire[] }) {
  return (
    <svg className={className} viewBox={box} aria-hidden="true">
      {wires.map(({ d }) => <path key={d} className={s.wire} d={d} />)}
      {wires.map(({ d, delay }) => delay !== undefined && <path key={d} className={s.comet} d={d} pathLength={1} style={{ '--delay': `${delay}s` } as CSSProperties} />)}
    </svg>
  );
}

export function Flow() {
  const t = useTranslations('landing.flow');
  const root = useRef<HTMLElement>(null);
  const live = useLive(root);
  return (
    <section className={s.section} ref={root} data-live={live} aria-labelledby="landing-flow-title">
      <h2 id="landing-flow-title" className={s.title}>{t.rich('title', { line: (chunks) => <span>{chunks}</span>, accent: (chunks) => <em>{chunks}</em> })}</h2>
      <div className={s.stage}>
        <Wires className={s.wires} box="0 0 1040 918" wires={WIRES} />
        <Wires className={s.spine} box="0 0 358 1372" wires={SPINE} />
        <ul className={s.inputs}>
          {INPUTS.map(({ key, x }) => {
            const Scene = INPUT_SCENES[key];
            return <li key={key} className={s.input} style={{ '--x': x } as CSSProperties}><span>{t(`inputs.${key}`)}</span><Scene /></li>;
          })}
        </ul>
        <div className={s.hub} aria-hidden="true"><i /><span><BrandMark size={54} loading="lazy" /></span></div>
        <ul className={s.bar}>
          {PARTS.map((key) => {
            const Scene = PART_SCENES[key];
            return <li key={key}><span><b>{t(`parts.${key}.name`)}</b> <small>{t(`parts.${key}.text`)}</small></span><Scene /></li>;
          })}
        </ul>
        <ul className={s.outputs}>
          {OUTPUTS.map(({ key, x, y, w, beat }, i) => (
            <li key={key} data-key={key} className={s.output} style={{ '--x': x, '--y': y, '--w': w, '--delay': `${outputDelay(i)}s` } as CSSProperties}>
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
