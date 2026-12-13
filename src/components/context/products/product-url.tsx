'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Input } from '@/components/ui/input';
import { normalizeProductUrl, type ProductSite } from '@/lib/products/shared';
import styles from './products.module.css';

/** The product URL field's state: the typed value, and whether the last check rejected it (one inline hint, under the field). */
export interface ProductUrlState {
  value: string;
  invalid: boolean;
  change: (next: string) => void;
  /** The normalized site, or null after showing the hint. */
  check: () => ProductSite | null;
  reset: () => void;
}

export function useProductUrl(): ProductUrlState {
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState(false);
  return {
    value,
    invalid,
    change: (next) => { setValue(next); setInvalid(false); },
    check: () => {
      const site = normalizeProductUrl(value);
      setInvalid(site === null);
      return site;
    },
    reset: () => { setValue(''); setInvalid(false); },
  };
}

/** The one URL field of Context and onboarding: Enter submits, the hint sits under the field when it is rejected. */
export function ProductUrlInput({ url, onSubmit, onBlur, disabled = false, chooser = false, search = false }: {
  url: ProductUrlState;
  onSubmit: () => void;
  onBlur?: () => void;
  disabled?: boolean;
  /** The empty state's centred chooser field (Input size L) instead of the row field. */
  chooser?: boolean;
  /** The onboarding Creators-style search field: no size class, so the Creators field rules set its height and inset. */
  search?: boolean;
}) {
  const t = useTranslations('dashboard.context.products');
  const hintId = 'product-url-hint';
  return <div className={styles.urlField}>
    <Input size={search ? undefined : chooser ? 'L' : 'S'} type="url" inputMode="url" autoComplete="off" spellCheck={false} aria-label={t('urlLabel')} placeholder={t('urlPlaceholder')}
      value={url.value} disabled={disabled} aria-invalid={url.invalid || undefined} aria-describedby={url.invalid ? hintId : undefined}
      onChange={(event) => url.change(event.target.value)} onBlur={onBlur}
      onKeyDown={(event) => { if (event.key === 'Enter') onSubmit(); }} />
    {url.invalid ? <p id={hintId} className={styles.urlHint}>{t('urlInvalid')}</p> : null}
  </div>;
}
