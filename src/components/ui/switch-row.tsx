'use client';

import type { HTMLAttributes } from 'react';
import contextStyles from '@/components/context/onboarding-context.module.css';
import { Skeleton } from './skeleton';
import { Switch } from './switch';

/**
 * The Context switch row (Reply Settings "Include author's name"): the label, a small hint directly under it, and the
 * toggle at the right, in one compact row. `loading` keeps the row's shape while its value reads. The row's own
 * attributes (data-*) pass through to the row element.
 */
export function SwitchRow({ label, hint, checked, disabled = false, loading = false, onChange, ...rowProps }: Omit<HTMLAttributes<HTMLDivElement>, 'onChange'> & {
  label: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  loading?: boolean;
  onChange: (next: boolean) => void;
}) {
  return <div className={contextStyles.switchRow} {...rowProps}>
    <div className={contextStyles.switchText}><span>{label}</span><span>{hint}</span></div>
    {loading ? <Skeleton width={30} height={17} radius={8} />
      : <Switch hideLabel checked={checked} label={label} disabled={disabled} onChange={onChange} />}
  </div>;
}
