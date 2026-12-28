'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ShieldCheck } from 'lucide-react';
import { AI_ICONS } from '@/components/dash/composer/ai/ai-icons';
import { QuillWrite01Icon } from '@/components/ui/quill-write-01-icon';
import { RssIcon } from '@/components/ui/rss-icon';
import { useClock, useLive } from './use-live';
import s from './proof.module.css';

const ITEMS = [
  { key: 'daily', Icon: QuillWrite01Icon },
  { key: 'feeds', Icon: RssIcon },
  { key: 'voice', Icon: AI_ICONS.dictate },
  { key: 'decide', Icon: ShieldCheck },
] as const;
const STATEMENT_MS = 5000;

export function Proof() {
  const t = useTranslations('landing.proof');
  const root = useRef<HTMLElement>(null);
  const live = useLive(root);
  const [index, setIndex] = useState(0);
  const [chosen, setChosen] = useState(false);
  useClock({
    running: live && !chosen,
    ms: STATEMENT_MS,
    turn: index,
    onProgress: (progress) => root.current?.style.setProperty('--progress', String(progress)),
    onEnd: () => setIndex((index + 1) % ITEMS.length),
  });
  return (
    <section className={s.section} ref={root} aria-labelledby="landing-proof-title">
      <h2 id="landing-proof-title">{t.rich('title', { accent: (chunks) => <em>{chunks}</em> })}</h2>
      <div className={s.stage}>
        {ITEMS.map(({ key, Icon }, i) => (
          <div key={key} className={s.item} data-shown={i === index || undefined}>
            <p className={s.statement}>{t(`items.${key}.text`)}</p>
            <p className={s.caption}><Icon size={18} />{t(`items.${key}.name`)}</p>
          </div>
        ))}
      </div>
      <div className={s.chips} role="group" aria-label={t('switcher')} data-chosen={chosen || undefined}>
        {ITEMS.map(({ key, Icon }, i) => (
          <button key={key} type="button" className={s.chip} aria-pressed={i === index} aria-label={t(`items.${key}.name`)} onClick={() => { setIndex(i); setChosen(true); }}>
            <span className={s.icon}><Icon size={18} /></span>
            <span className={s.name}><span>{t(`items.${key}.name`)}</span></span>
            <i className={s.bar} />
          </button>
        ))}
      </div>
    </section>
  );
}
