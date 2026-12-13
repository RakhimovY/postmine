'use client';

import { useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { CircleAlert, CircleCheck, Info, LoaderCircle, TriangleAlert, X } from 'lucide-react';
import type { ToastAction, ToastType } from '@/lib/toast';



const TYPE_ICONS: Record<ToastType, typeof CircleCheck> = {
  success: CircleCheck,
  error: CircleAlert,
  warning: TriangleAlert,
  info: Info,
  loading: LoaderCircle,
};

export type ToastCardProps = {
  type: ToastType;
  title: string;
  description?: ReactNode;
  action?: ToastAction;
  /** Dismisses this exact toast. The adapter binds it to the vendor id it created. */
  onDismiss: () => void;
};

export function ToastCard({ type, title, description, action, onDismiss }: ToastCardProps) {
  const t = useTranslations('toast');
  // The guard is a REF, not state: two clicks inside one React batch both read the pre-update
  // value, so a state flag would let the second one through - which is exactly the double-revert
   
  const actedRef = useRef(false);
  const [acted, setActed] = useState(false);
  const Icon = TYPE_ICONS[type];
  return (
    <div className="pm-toast" data-pm-toast data-toast-type={type}>
      <Icon className={type === 'loading' ? 'pm-toast-icon pm-spin' : 'pm-toast-icon'} size={16} strokeWidth={1.75} aria-hidden="true" />
      <div className="pm-toast-copy">
        <p className="pm-toast-title">{title}</p>
        {description ? <p className="pm-toast-desc">{description}</p> : null}
      </div>
      {action ? (
        <button
          type="button"
          className="pm-toast-action"
          data-pm-toast-action
          disabled={acted}
          onClick={() => {
             
            // the same Retry or Undo cannot double-apply the mutation. Retiring the card is the
            // SERVICE's decision, not this component's: a recovery that fails fast re-raises the
            // same event, and dismissing here would erase the replacement the user must act on.
            if (actedRef.current) return;
            actedRef.current = true;
            setActed(true);
            action.onClick();
          }}
        >
          {action.label}
        </button>
      ) : null}
      {type === 'loading' ? null : (
        <button
          type="button"
          className="pm-toast-close"
          data-pm-toast-close
          aria-label={t('dismiss')}
          onClick={onDismiss}
        >
          <X size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
