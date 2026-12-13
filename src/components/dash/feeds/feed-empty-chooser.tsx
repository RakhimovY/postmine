'use client';

import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'next-intl';
import { Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PresetChip } from '@/components/ui/preset-chip';
import { notify } from '@/lib/toast';
import type { FeedPresetOption, NewFeedBody } from './feeds-api';
import { FEED_KEYWORD_MAX, FEED_NAME_MAX, codePointLength, keywordsValid, nameValid, withDraft, type FeedProductOption } from './feed-format';
import styles from './feeds.module.css';

const SELECTION_MAX = 8;
const INITIAL_PRESETS_MAX = 3;

export function FeedEmptyChooser({ presets, products = [], initialPresetSlugs, busy, onCreate }: {
  presets: FeedPresetOption[];
   
  products?: FeedProductOption[];
  initialPresetSlugs?: readonly string[];
  busy: boolean;
  onCreate: (bodies: NewFeedBody[]) => Promise<unknown>;
}) {
  const t = useTranslations('dashboard.feeds.chooser');
  const tDialog = useTranslations('dashboard.feeds.dialog');
  const headingId = useId();
  // Preset slugs and product ids share one selection. Defaults (the initial presets and the main product) derive from the
  // current props, so a product list that arrives after mount still preselects Main; only the user's own picks and drops are state.
  const [picks, setPicks] = useState<string[]>([]);
  const [drops, setDrops] = useState<string[]>([]);
  // The preset seed is read once at mount (later catalogue or seed updates do not reinitialize choices); the main product is derived,
  // so a product list that arrives after mount still preselects Main.
  const [seededPresets] = useState(() => {
    const requested = new Set(initialPresetSlugs);
    return presets.filter((preset) => requested.has(preset.slug)).slice(0, INITIAL_PRESETS_MAX).map((preset) => preset.slug);
  });
  const defaults = [...seededPresets, ...products.filter((product) => product.main).map((product) => product.id)];
  const selected = [...new Set([...defaults, ...picks])].filter((key) => !drops.includes(key));
  const toggle = (key: string) => {
    if (selected.includes(key)) {
      setPicks((current) => current.filter((item) => item !== key));
      setDrops((current) => (current.includes(key) ? current : [...current, key]));
    } else {
      setDrops((current) => current.filter((item) => item !== key));
      setPicks((current) => (current.includes(key) ? current : [...current, key]));
    }
  };
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);
  const hasCustom = draft.trim().length > 0;
  const count = selected.length + Number(hasCustom);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || count === 0) return;
    const bodies: NewFeedBody[] = products.filter((product) => selected.includes(product.id))
      .map((product) => ({ kind: 'topic', name: product.name, keywords: product.keywords, productId: product.id }));
    // Validate the whole custom intent before creating even the first selected preset.
    if (hasCustom) {
      const name = draft.trim();
      const keywords = withDraft([], draft);
      if (!nameValid(name) || !keywordsValid(keywords)) {
        setInvalid(true);
        const key = codePointLength(name) > FEED_NAME_MAX ? 'nameTooLong'
          : keywords.some((keyword) => codePointLength(keyword) > FEED_KEYWORD_MAX) ? 'keywordTooLong'
            : keywords.length === 0 ? 'keywordHelper' : 'keywordLimit';
        notify({ type: 'error', title: tDialog(key) });
        return;
      }
      bodies.push({ kind: 'topic', name, keywords });
    }
    const presetSlugs = selected.filter((key) => presets.some((preset) => preset.slug === key));
    if (presetSlugs.length > 0) bodies.unshift({ presetSlugs });
    void onCreate(bodies);
  };

  return (
    <section className={styles.chooser} aria-labelledby={headingId} aria-busy={busy || undefined}>
      <div className={styles.chooserIcon}><Search size={32} aria-hidden="true" /></div>
      <h2 id={headingId} className={styles.chooserTitle}>{t('title')}</h2>
      <p className={styles.chooserDescription}>{t('description')}</p>
      <div className={styles.chooserChips}>
        {products.map((product) => {
          const pressed = selected.includes(product.id);
          return <PresetChip key={product.id} label={product.name} selected={pressed}
            tooltip={t('productHint', { keywords: product.keywords.join(', ') })} disabled={busy || (count >= SELECTION_MAX && !pressed)}
            onClick={() => toggle(product.id)} />;
        })}
        {presets.map((preset) => {
          const pressed = selected.includes(preset.slug);
          return <PresetChip key={preset.slug} label={preset.name} selected={pressed}
            tooltip={preset.keywords.join(', ')} disabled={busy || (count >= SELECTION_MAX && !pressed)}
            onClick={() => toggle(preset.slug)} />;
        })}
      </div>
      <div className={styles.chooserDivider}>{t('divider')}</div>
      <form className={styles.chooserForm} onSubmit={submit}>
        <input type="text" className={styles.chooserInput} aria-label={t('searchLabel')}
          placeholder={t('placeholder')} value={draft} disabled={busy || selected.length >= SELECTION_MAX}
          data-custom={hasCustom || undefined} aria-invalid={invalid || undefined}
          onChange={(event) => { setDraft(event.target.value); setInvalid(false); }} />
        <Button type="submit" variant="cta" className={styles.chooserPrimary}
          disabled={busy || count === 0} aria-busy={busy || undefined}>
          <span>{selected.length > 0 ? t('create', { count }) : t('start')}</span>
        </Button>
      </form>
    </section>
  );
}
