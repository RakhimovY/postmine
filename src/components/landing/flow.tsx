'use client';

import { useRef, type CSSProperties } from 'react';
import { useTranslations } from 'next-intl';
import { Heart, Link2, MessagesSquare } from 'lucide-react';
import { IconXLogo } from '@/components/app/icons';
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
import { MiniAgents, MiniAnalytics, MiniComposer, MiniFeeds, MiniStudio } from './mocks';
import { useLive } from './use-live';
import s from './flow.module.css';

/** The stage is drawn on a 1040 x 780 board; `x` is the centre of a card on it. */
const INPUTS = [
  { key: 'posts', x: 170, icons: [IconXLogo, Heart] },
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
const OUTPUTS = [
  { key: 'feeds', x: 92, y: 462, w: 184, Card: MiniFeeds },
  { key: 'composer', x: 292, y: 438, w: 184, Card: MiniComposer },
  { key: 'studio', x: 520, y: 414, w: 240, Card: MiniStudio },
  { key: 'analytics', x: 748, y: 438, w: 184, Card: MiniAnalytics },
  { key: 'agents', x: 948, y: 462, w: 184, Card: MiniAgents },
] as const;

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
      <h2 id="landing-flow-title" className={s.title}>{t('title')}</h2>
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
          {OUTPUTS.map(({ key, x, y, w, Card }) => (
            <li key={key} className={s.output} style={{ '--x': x, '--y': y, '--w': w } as CSSProperties}>
              <span>{t(`outputs.${key}`)}</span>
              <div aria-hidden="true"><Card /></div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
