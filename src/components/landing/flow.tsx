'use client';

import { useRef, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Heart, Link2, MessagesSquare } from 'lucide-react';
import { BrandMark } from '@/components/brand/logo';
import { AI_ICONS } from '@/components/dash/composer/ai/ai-icons';
import { AirdropIcon } from '@/components/ui/airdrop-icon';
import { Appointment01Icon } from '@/components/ui/appointment-01-icon';
import { TypewriterGlyph } from '@/components/ui/composer-icons';
import { PackageIcon } from '@/components/ui/package-icon';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { UserGroupIcon } from '@/components/ui/user-group-icon';
import { ViewIcon } from '@/components/ui/view-icon';
import { Screen, type Beat } from './screens';
import { useLive } from './use-live';
import s from './flow.module.css';

const XLogo = ({ size }: { size: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" /></svg>
);

/** The stage is drawn on a 1040 x 780 board; `x` is the centre of a card on it. */
const INPUTS = [
  { key: 'posts', x: 170, icons: [XLogo, Heart] },
  { key: 'voice', x: 403, icons: [AI_ICONS.dictate] },
  { key: 'topics', x: 637, icons: [RssIcon, UserGroupIcon] },
  { key: 'product', x: 870, icons: [PackageIcon, Link2] },
] as const;
const PARTS = [
  { key: 'finds', icons: [RssIcon, MessagesSquare] },
  { key: 'writes', icons: [QuillWrite01Icon, AI_ICONS.dictate] },
  { key: 'plans', icons: [TypewriterGlyph, Appointment01Icon] },
  { key: 'measures', icons: [ViewIcon, AirdropIcon] },
] as const;
const OUTPUTS: ReadonlyArray<{ key: 'feeds' | 'composer' | 'studio' | 'analytics' | 'agents'; x: number; y: number; w: number; beat: Beat | null }> = [
  { key: 'feeds', x: 92, y: 462, w: 184, beat: { shot: 'feeds-reply-ready-phone', at: [0, 212, 360, 494] } },
  { key: 'composer', x: 292, y: 438, w: 184, beat: { shot: 'composer-recording-2-phone', at: [0, 0, 360, 262], say: true } },
  { key: 'studio', x: 520, y: 414, w: 240, beat: { shot: 'studio-review-phone', at: [-25, 0, 410, 444] } },
  { key: 'analytics', x: 748, y: 438, w: 184, beat: { shot: 'analytics-page-phone', at: [0, 0, 360, 516] } },
  { key: 'agents', x: 948, y: 462, w: 184, beat: null },
];

const WIRES = [
  ...INPUTS.map(({ x }, i) => ({ d: `M${x} 106 C${x} 150 520 128 520 172`, delay: i * -0.45 })),
  { d: 'M520 256 V300', delay: -0.2 },
  ...OUTPUTS.map(({ x, y }, i) => ({ d: `M520 384 C520 ${y - 18} ${x} 384 ${x} ${y}`, delay: i * -0.35 })),
];

export function Flow() {
  const t = useTranslations('landing.flow');
  const root = useRef<HTMLElement>(null);
  const live = useLive(root);
  return (
    <section className={s.section} ref={root} data-live={live} aria-labelledby="landing-flow-title">
      <h2 id="landing-flow-title" className={s.title}>{t.rich('title', { line: (chunks) => <span>{chunks}</span> })}</h2>
      <div className={s.stage}>
        <svg className={s.wires} viewBox="0 0 1040 780" aria-hidden="true">
          {WIRES.map(({ d }) => <path key={d} className={s.wire} d={d} />)}
          {WIRES.map(({ d, delay }) => <path key={d} className={s.comet} d={d} pathLength={1} style={{ '--delay': `${delay}s` } as CSSProperties} />)}
        </svg>
        <ul className={s.inputs}>
          {INPUTS.map(({ key, x, icons }) => (
            <li key={key} className={s.input} style={{ '--x': x } as CSSProperties}>
              <span>{t(`inputs.${key}`)}</span>
              <i aria-hidden="true">{icons.map((Icon, i) => <Icon key={i} size={24} />)}</i>
            </li>
          ))}
        </ul>
        <div className={s.hub} aria-hidden="true"><i /><span><BrandMark size={54} loading="lazy" /></span></div>
        <ul className={s.bar}>
          {PARTS.map(({ key, icons }) => (
            <li key={key}>
              <i aria-hidden="true">{icons.map((Icon, i) => <span key={i}><Icon size={15} /></span>)}</i>
              <span><b>{t(`parts.${key}.name`)}</b> <small>{t(`parts.${key}.text`)}</small></span>
            </li>
          ))}
        </ul>
        <ul className={s.outputs}>
          {OUTPUTS.map(({ key, x, y, w, beat }) => (
            <li key={key} data-key={key} className={s.output} style={{ '--x': x, '--y': y, '--w': w } as CSSProperties}>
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
