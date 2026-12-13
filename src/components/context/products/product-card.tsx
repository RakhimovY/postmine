'use client';

import { useTranslations } from 'next-intl';
import { Skeleton } from '@/components/ui/skeleton';
import { SwitchRow } from '@/components/ui/switch-row';
import { Textarea } from '@/components/ui/textarea';
import { TEXT_LIMITS, UPDATE_LIMIT, UPDATES_CHAR_LIMIT, type Product } from '@/lib/products/shared';
import { editProduct, type ProductPatch } from './product-model';
import contextStyles from '../onboarding-context.module.css';
import styles from './products.module.css';

/** Counted in characters, as the Style Guide counts its fields; an edit past the limit is cut, not refused. */
const chars = (value: string) => Array.from(value).length;
const clip = (value: string, limit: number) => Array.from(value).slice(0, limit).join('');

/**
 * The Style Guide field head: the label (an optional field says so after it), and at the right `N/limit`. While the field
 * reads, the count keeps its slot so the head does not shift when the text arrives.
 */
function FieldHead({ id, label, optional, count, limit, ready }: { id: string; label: string; optional?: string; count: number; limit: number; ready: boolean }) {
  return <div className={contextStyles.fieldHead}>
    <label htmlFor={id} className={contextStyles.label}>{label}{optional ? <span className={styles.optional}> {optional}</span> : null}</label>
    {ready ? <span className={contextStyles.counter}>{count}/{limit}</span> : <span className={contextStyles.counterSlot} />}
  </div>;
}

/** A full text area in the Style Guide size; while its value reads it keeps the same height as a skeleton. */
function TextFieldRow({ id, label, optional, value, limit, placeholder, pending, onChange }: {
  id: string;
  label: string;
  optional?: string;
  value: string;
  limit: number;
  placeholder: string;
  pending: boolean;
  onChange: (value: string) => void;
}) {
  return <div className={styles.field}>
    <FieldHead id={id} label={label} optional={optional} count={chars(value)} limit={limit} ready={!pending} />
    {pending ? <Skeleton height={120} radius={8} /> : <div className="pm-appear">
      <Textarea id={id} variant="panel" rows={3} value={value} placeholder={placeholder} onChange={(event) => onChange(clip(event.target.value, limit))} />
    </div>}
  </div>;
}

const EDITABLE_FIELDS = ['description', 'audience', 'problem'] as const;

/**
 * The always-open product card: Description, Who it's for, Problem it solves and Recent updates as full text areas (the
 * Style Guide size) and the link switch. The header, with Refresh, Main and Delete, is the row's.
 */
export function ProductCard({ product }: { product: Product }) {
  const t = useTranslations('dashboard.context.products');
  const reading = product.readStatus === 'reading';
  const updates = product.updates ?? '';
  const set = (patch: ProductPatch) => editProduct(product.id, patch);
  const optional = (field: (typeof EDITABLE_FIELDS)[number]) => (field === 'description' ? undefined : t('optional'));
  return <div className={styles.card}>
    {reading ? <p className={styles.readingLine} role="status">{t('reading')}</p> : null}
    {product.readStatus === 'failed' ? <p className={styles.readFailedLine} role="status">{t('readFailed')}</p> : null}
    {EDITABLE_FIELDS.map((field) => <TextFieldRow key={field} id={`product-${product.id}-${field}`} label={t(`fields.${field}`)}
      optional={optional(field)} value={product[field] ?? ''} limit={TEXT_LIMITS[field]} placeholder={t(`${field}Placeholder`)} pending={reading}
      onChange={(value: string) => set({ [field]: value })} />)}
    <div className={styles.field}>
      <FieldHead id={`product-${product.id}-updates`} label={t('fields.updates')} optional={t('optional')} count={chars(updates)}
        limit={UPDATES_CHAR_LIMIT} ready={!reading} />
      {reading ? <Skeleton height={120} radius={8} /> : <div className="pm-appear">
        <Textarea id={`product-${product.id}-updates`} variant="panel" rows={UPDATE_LIMIT} value={updates} placeholder={t('updatesPlaceholder')}
          onChange={(event) => set({ updates: clip(event.target.value, UPDATES_CHAR_LIMIT) })} />
      </div>}
    </div>
    <SwitchRow label={t('alwaysLink')} hint={t('alwaysLinkHint')} checked={product.alwaysLink} onChange={(alwaysLink) => set({ alwaysLink })} />
  </div>;
}
