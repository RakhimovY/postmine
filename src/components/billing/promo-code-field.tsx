'use client';




import { useMemo, useState, useSyncExternalStore } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import type { PromoOffer } from './billing-state';
import { MONTHLY_PLANS, type CatalogPlanId } from './catalog';
import styles from './promo-code-field.module.css';

/** The applied code, kept per tab until purchase or Remove. */
export const PROMO_STORAGE_KEY = 'pm.billing.promo';
/** The typed draft, kept per tab so the modal shows it again on reopen. */
export const PROMO_DRAFT_KEY = 'pm.billing.promo.draft';

export interface AppliedPromo {
  code: string;
  offer: PromoOffer;
}

const promoListeners = new Set<() => void>();

function subscribePromo(listener: () => void): () => void {
  promoListeners.add(listener);
  return () => {
    promoListeners.delete(listener);
  };
}

/** The raw stored string: a stable snapshot for useSyncExternalStore (objects would loop). */
function readRaw(): string | null {
  return window.sessionStorage.getItem(PROMO_STORAGE_KEY);
}

/** Reads one field of untrusted JSON without a cast: the field, or undefined when the value is not an object with it. */
function fieldOf(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

function isMonthlyPlan(value: unknown): value is CatalogPlanId {
  return (MONTHLY_PLANS as readonly unknown[]).includes(value);
}

/** A stored or answered offer, validated: a whole percent 1 to 100 and one or more monthly plans. */
function offerOf(code: unknown, offer: unknown): AppliedPromo | null {
  const percent = fieldOf(offer, 'percent');
  const plans = fieldOf(offer, 'plans');
  if (typeof code !== 'string' || typeof percent !== 'number' || !Number.isInteger(percent) || percent < 1 || percent > 100) return null;
  if (!Array.isArray(plans) || plans.length === 0 || !plans.every(isMonthlyPlan)) return null;
  return { code, offer: { percent, plans } };
}

function parseApplied(raw: string | null): AppliedPromo | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return offerOf(fieldOf(parsed, 'code'), fieldOf(parsed, 'offer'));
  } catch {
    return null;
  }
}

/** The applied code, read from sessionStorage after hydration (server and first client render are both empty). */
export function usePromoCode(): readonly [AppliedPromo | null, (next: AppliedPromo | null) => void] {
  const raw = useSyncExternalStore(subscribePromo, readRaw, () => null);
  const applied = useMemo(() => parseApplied(raw), [raw]);
  const setApplied = (next: AppliedPromo | null) => {
    if (next) window.sessionStorage.setItem(PROMO_STORAGE_KEY, JSON.stringify(next));
    else {
      window.sessionStorage.removeItem(PROMO_STORAGE_KEY);
      window.sessionStorage.removeItem(PROMO_DRAFT_KEY);
    }
    for (const listener of promoListeners) listener();
  };
  return [applied, setApplied] as const;
}

function PromoModal({ onClose }: { onClose: () => void }) {
  const t = useTranslations('dashboard.billingUi.promo');
  // The draft is read on mount, so a reopened modal shows what was typed before.
  const [value, setValue] = useState(() => window.sessionStorage.getItem(PROMO_DRAFT_KEY) ?? '');
  const [, setApplied] = usePromoCode();
  const [busy, setBusy] = useState(false);
   
  const [refusal, setRefusal] = useState<'invalid' | 'unavailable' | null>(null);
  const submit = async () => {
    const code = value.trim();
    if (!code || busy) return;
    setBusy(true);
    setRefusal(null);
    try {
      const response = await fetch('/api/checkout/promo-code', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
      });
      if (response.status === 422) {
        setRefusal('invalid');
        return;
      }
      const answer: unknown = response.ok ? await response.json() : null;
      const offer = offerOf(code, { percent: fieldOf(answer, 'percentOff'), plans: fieldOf(answer, 'plans') });
      if (!offer) {
        setRefusal('unavailable');
        return;
      }
      setApplied(offer);
      onClose();
    } catch {
      setRefusal('unavailable');
    } finally {
      setBusy(false);
    }
  };
  const applyButton = (
    <Button type="button" variant="primary" className={styles.apply} disabled={busy || value.trim() === ''}
      onClick={() => void submit()}>{t('apply')}</Button>
  );
  return (
    <Modal
      open
      title={t('title')}
      onClose={onClose}
      footer={<>
        <Button type="button" variant="ghostDanger" onClick={onClose}>{t('cancel')}</Button>
        {applyButton}
      </>}
    >
      <Input
        aria-label={t('label')}
        value={value}
        placeholder={t('placeholder')}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={refusal === 'invalid' || undefined}
        onChange={(event) => {
          setValue(event.target.value);
          window.sessionStorage.setItem(PROMO_DRAFT_KEY, event.target.value);
        }}
      />
      {refusal ? <p className={styles.error} role="alert" data-promo-error>{t(refusal)}</p> : null}
    </Modal>
  );
}

/** The quiet link under the cards; it opens the modal. */
export function PromoCodeLink() {
  const t = useTranslations('dashboard.billingUi.promo');
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.link}>
      <Button type="button" variant="link" onClick={() => setOpen(true)}>{t('link')}</Button>
      {open ? <PromoModal onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

/** The chip near the billing toggle: the applied code, its discount and Remove. One plan names the plan; every plan says any. */
export function PromoChip({ applied, onRemove }: { applied: AppliedPromo; onRemove: () => void }) {
  const t = useTranslations('dashboard.billingUi.promo');
  const tUi = useTranslations('dashboard.billingUi');
  const format = useFormatter();
  const values = { code: applied.code, percent: format.number(applied.offer.percent) };
  const [only] = applied.offer.plans;
  return (
    <span className={styles.chip} data-promo-chip>
      <span>{applied.offer.plans.length === 1 && only ? t('appliedOne', { ...values, plan: tUi(`plans.${only}`) }) : t('appliedAny', values)}</span>
      <Button type="button" variant="link" onClick={onRemove}>{t('remove')}</Button>
    </span>
  );
}
