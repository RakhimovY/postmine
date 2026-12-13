import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ShieldCheck, Timer, UsersRound, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import styles from './feeds.module.css';



export const HOW_DISMISSED_STORAGE_KEY = 'pm.feeds.how-dismissed';

/** True unless this browser dismissed the card under `storageKey`. Storage that cannot be read keeps the card open. */
export function readHowOpen(storageKey: string): boolean {
  try {
    return window.localStorage.getItem(storageKey) !== '1';
  } catch {
    return true;
  }
}

const subscribeNothing = () => () => {};


export function useHowOpen(storageKey: string): boolean {
  return useSyncExternalStore(subscribeNothing, () => readHowOpen(storageKey), () => false);
}

export function writeHowOpen(storageKey: string, open: boolean): void {
  try {
    if (open) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, '1');
  } catch {
    // Storage can be unavailable; the card then stays open on the next visit.
  }
}

 
export function useHowState(storageKey: string): [boolean, (open: boolean) => void] {
  const stored = useHowOpen(storageKey);
  const [override, setOverride] = useState<boolean | null>(null);
  return [override ?? stored, (open) => {
    writeHowOpen(storageKey, open);
    setOverride(open);
  }];
}

/** The shared How card: a title, icon rows and the dismiss X. `onDismiss` is absent in a loading skeleton, where the card only holds its place. */
export function HowCard({ id, title, rows, dismissLabel, onDismiss, className }: {
  id: string;
  title: string;
  rows: ReadonlyArray<{ icon: ReactNode; text: string }>;
  dismissLabel: string;
  onDismiss?: () => void;
  /** Placement only: a host page sets the card's top edge (the shared `.how` margin is the Feeds default). */
  className?: string;
}) {
  return (
    <section className={`${styles.how} pm-appear ${className ?? ''}`} aria-labelledby={id}>
      <Button variant="icon" size="S" className={styles.howDismiss} aria-label={dismissLabel} onClick={onDismiss}>
        <X size={16} aria-hidden="true" />
      </Button>
      <h2 id={id} className={styles.howTitle}>{title}</h2>
      <ul className={styles.howList}>
        {rows.map((row) => (
          <li key={row.text} className={styles.howRow}>
            <span className={styles.howIcon}>{row.icon}</span>
            <p>{row.text}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

 
export function HowCollapse({ open, children }: { open: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  const [seen, setSeen] = useState(open);
  if (open !== seen) {
    setSeen(open);
    if (open) setMounted(true);
  }
  useEffect(() => {
    if (open) return;
    const id = window.setTimeout(() => setMounted(false), 310);
    return () => window.clearTimeout(id);
  }, [open]);
  if (!open && !mounted) return null;
  return <div className={styles.howCollapse} data-open={open ? 'true' : 'false'}>
    <div className={styles.howClip}>{children}</div>
  </div>;
}

/** The Feeds copy of the How card. */
export function FeedsHowCard({ onDismiss }: { onDismiss?: () => void }) {
  const t = useTranslations('dashboard.feeds');
  return (
    <HowCard
      id="feeds-how-title"
      title={t('howTitle')}
      dismissLabel={t('howDismiss')}
      onDismiss={onDismiss}
      rows={[
        { icon: <UsersRound size={16} aria-hidden="true" />, text: t('howNetwork') },
        { icon: <ShieldCheck size={16} aria-hidden="true" />, text: t('howQuality') },
        { icon: <Timer size={16} aria-hidden="true" />, text: t('howBlend') },
      ]}
    />
  );
}
