'use client';

import { useEffect, useRef, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { Check } from 'lucide-react';
import { BrandMark } from '@/components/brand/logo';
import { INPUT_SCENES, OUTPUT_SCENES, PART_SCENES } from './flow-scenes';
import { Screen, type Beat } from './screens';
import s from './flow.module.css';

/** The stage is drawn on a 1040 x 918 board; `x` is the centre of a card on it. */
const INPUTS = [{ key: 'posts', x: 127 }, { key: 'voice', x: 389 }, { key: 'topics', x: 651 }, { key: 'product', x: 913 }] as const;
const PARTS = ['finds', 'writes', 'plans', 'measures'] as const;
const OUTPUTS: ReadonlyArray<{ key: 'feeds' | 'composer' | 'studio' | 'analytics' | 'agents'; x: number; y: number; w: number; beat: Beat | null }> = [
  { key: 'feeds', x: 92, y: 600, w: 184, beat: { shot: 'feeds-reply-ready-phone', at: [0, 213, 360, 490] } },
  { key: 'composer', x: 292, y: 576, w: 184, beat: { shot: 'composer-recording-2-phone', at: [-3, 0, 366, 266], say: 'now' } },
  { key: 'studio', x: 520, y: 552, w: 240, beat: { shot: 'studio-review-phone', at: [-25, 0, 410, 444] } },
  { key: 'analytics', x: 748, y: 576, w: 184, beat: { shot: 'analytics-page-phone', at: [-14, 0, 388, 520] } },
  { key: 'agents', x: 948, y: 600, w: 184, beat: null },
];

/** The pulse runs along `d`; `twigs` are drawn with it in one stroke and stay still. */
type Wire = { d: string; twigs?: string; delay: number };
/** The pulse on an output's line and the ring of its card share this start. */
const outputDelay = (i: number) => i * -0.35;
const WIRES: Wire[] = [
  ...INPUTS.map(({ x }, i) => ({ d: `M${x} 172 C${x} 216 520 192 520 236`, delay: i * -0.45 })),
  { d: 'M520 320 V360', delay: -0.2 },
  ...OUTPUTS.map(({ x, y }, i) => ({ d: `M520 522 C520 ${y - 18} ${x} 522 ${x} ${y}`, delay: outputDelay(i) })),
];
/** The same scheme on a phone, one column drawn 358 wide: the inputs two by two, the mark, the four parts, then one stem that runs down the gutter of each pair of leaves to the last card, with a twig to every leaf. */
const SPINE: Wire[] = [
  { d: 'M179 227 V498', delay: 0 },
  { d: 'M87 454 C87 494 179 458 179 498', delay: -0.7 },
  { d: 'M271 454 C271 494 179 458 179 498', delay: -1.4 },
  { d: 'M179 582 V610', delay: -0.2 },
  {
    d: 'M179 1248 C179 1264 197 1260 197 1276 V1466 C197 1483 161 1471 161 1488 V1640 C161 1656 179 1650 179 1668',
    twigs: 'M197 1276 C197 1290 199 1298 206 1298 M197 1308 C197 1322 195 1330 188 1330 M161 1488 C161 1502 163 1510 170 1510 M161 1520 C161 1534 159 1542 152 1542',
    delay: 0,
  },
];

function Wires({ className, box, wires }: { className: string; box: string; wires: Wire[] }) {
  return (
    <svg className={className} viewBox={box} aria-hidden="true">
      {wires.map(({ d, twigs = '' }) => <path key={d} className={s.wire} d={d + twigs} />)}
      {wires.map(({ d, delay }) => <path key={d} className={s.comet} d={d} pathLength={1} style={{ '--delay': `${delay}s` } as CSSProperties} />)}
    </svg>
  );
}

/** Puts every loop inside `node` at the page's own time, so parts that stopped and came back are in step with each other again. */
function join(node: Element) {
  for (const animation of node.getAnimations({ subtree: true })) animation.currentTime = document.timeline.currentTime;
}

export function Flow() {
  const t = useTranslations('landing.flow');
  const stage = useRef<HTMLDivElement>(null);
  // The scheme is taller than a phone, so each card, the mark and each pulse stops by its own place on the screen.
  useEffect(() => {
    join(stage.current!);
    const observer = new IntersectionObserver((entries) => entries.forEach(({ target, isIntersecting }) => {
      target.setAttribute('data-live', String(isIntersecting));
      if (isIntersecting) join(target);
    }));
    stage.current!.querySelectorAll(`li, .${s.hub}, .${s.comet}`).forEach((part) => observer.observe(part));
    return () => observer.disconnect();
  }, []);
  return (
    <section className={s.section} aria-labelledby="landing-flow-title">
      <h2 id="landing-flow-title" className={s.title}>{t.rich('title', { line: (chunks) => <span>{chunks}</span>, accent: (chunks) => <em>{chunks}</em> })}</h2>
      <div className={s.stage} ref={stage}>
        <Wires className={s.wires} box="0 0 1040 918" wires={WIRES} />
        <Wires className={s.spine} box="0 0 358 1668" wires={SPINE} />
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
        {/* A phone shows the same five as leaves on the stem: one living moment each, no capture. */}
        <ul className={s.leaves}>
          {OUTPUTS.map(({ key }) => {
            const Scene = OUTPUT_SCENES[key];
            return <li key={key} data-key={key} className={key === 'agents' ? s.input : s.leaf}><span>{t(`outputs.${key}`)}</span><Scene /></li>;
          })}
        </ul>
      </div>
    </section>
  );
}
