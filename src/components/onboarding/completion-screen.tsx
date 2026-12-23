'use client';

import { useEffect, useState, useSyncExternalStore, type CSSProperties, type MouseEvent } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { ArrowRight, Check } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { BrandMark } from '@/components/brand/logo';
import { useProducts } from '@/components/context/products/product-model';
import styles from './onboarding.module.css';



const FADE_MS = 220;
const REVEAL = {
  logo: 0,
  title: 150,
  items: [500, 750, 1000],
  noteStart: 1300,
  noteTypingMs: 900,
  cta: 2200,
} as const;
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';
const reveal = (ms: number): CSSProperties => ({ animationDelay: `${ms}ms` });

function subscribeReducedMotion(onChange: () => void) {
  const media = window.matchMedia(REDUCED_MOTION);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

/** Mounted once when the server acknowledges completion; the timeline starts on mount and never restarts on re-render. */
export function CompletionScreen({ productIds }: { productIds: string[] }) {
  const t = useTranslations('onboarding');
  const note = t('completeNote');
  const reduced = useSyncExternalStore(subscribeReducedMotion, () => window.matchMedia(REDUCED_MOTION).matches, () => false);
  const [typedChars, setTypedChars] = useState(0);
  const [ctaTimerDone, setCtaTimerDone] = useState(false);
  const typed = reduced ? note.length : typedChars;
  const typing = typed < note.length;
  const released = reduced || ctaTimerDone;
  // Both dashboard links are full page loads: a client navigation could replay a stored redirect back to onboarding.
  const dashboard = `/${useLocale()}/dashboard`;
  const [leaving, setLeaving] = useState<string | null>(null);
  const press = (id: string) => (event: MouseEvent) => {
    if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) setLeaving(id);
  };
  // Back can restore this page from the browser cache: clear the pressed state.
  useEffect(() => {
    const restore = () => setLeaving(null);
    window.addEventListener('pageshow', restore);
    return () => window.removeEventListener('pageshow', restore);
  }, []);
  // One product line per product this onboarding added: reading until its read finishes, then the read or the failure line.
  const products = useProducts();
  const productLines = productIds.flatMap((id) => {
    const product = products.find((item) => item.id === id);
    if (!product) return [];
    const key = product.readStatus === 'reading' ? 'completeProductReading' : product.readStatus === 'failed' ? 'completeProductFailed' : 'completeProduct';
    return [{ id, text: t(key, { host: product.host }) }];
  });

  useEffect(() => {
    if (reduced) return;
    const perChar = REVEAL.noteTypingMs / note.length;
    const timers = Array.from({ length: note.length }, (_, index) =>
      window.setTimeout(() => setTypedChars(index + 1), REVEAL.noteStart + perChar * (index + 1)));
    timers.push(window.setTimeout(() => setCtaTimerDone(true), REVEAL.cta + FADE_MS));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [note, reduced]);


  return <main className={`${styles.root} ${styles.completion}`}>
    <div className="pm-appear" style={reveal(REVEAL.logo)}><div className={styles.orbit} aria-hidden="true"><span className={styles.orbitRing} /><span className={`${styles.orbitRing} ${styles.innerRing}`} /><i className={styles.orbitDot} /><i className={styles.orbitDot} /><i className={styles.orbitDot} /><i className={styles.orbitDot} /><span className={styles.orbitBrand}><BrandMark size={29} /></span></div></div>
    <h1 className="pm-appear" style={reveal(REVEAL.title)}>{t('completeTitle')}</h1>
    <div className={styles.completionList}>{['picks', 'creators', 'context'].map((item, index) => <div key={item} className={`${styles.completionItem} pm-appear`} style={reveal(REVEAL.items[index])}><span><Check size={14} aria-hidden="true" /></span>{t(`completeItems.${item}`)}</div>)}</div>
    {productLines.map((line) => <p key={line.id} className={`${styles.completionProduct} pm-appear`} style={reveal(REVEAL.items[2])}>
      <a href={`${dashboard}?view=website#products`} aria-busy={leaving === line.id || undefined} onClick={press(line.id)}>{line.text}</a>
    </p>)}
    <p className={styles.completionNote}><span className={`${styles.noteDot} pm-appear`} style={reveal(REVEAL.noteStart)} />
      <span className={styles.noteBody}>
        <span className={typing ? styles.notePending : undefined}>{note}</span>
        {typing ? <span className={styles.noteTyped} aria-hidden="true">{note.slice(0, typed)}</span> : null}
      </span>
    </p>
    <div className={`${styles.ctaGate} pm-appear`} style={reveal(REVEAL.cta)} inert={!released}>
      <Button asChild loading={leaving === 'cta'} className={styles.completeCta}><a href={dashboard} onClick={press('cta')}><span>{t('goDashboard')}</span><ArrowRight aria-hidden="true" /></a></Button>
    </div>
  </main>;
}
