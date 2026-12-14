'use client';

import { isSelfHostOriginPair } from '@/lib/csp';
import { useTranslations } from 'next-intl';
import { ColumnTabs } from '@/components/ui/column-tabs';
import { DashPageSlot, type AccountPane } from '../dash-app-shell';

/** The Account destinations share geometry, not a route or feature controller. The page title is the shared DashPage header. */
export function AccountTabs({ active, onGeneral, onBilling, onContext, onMcp }: {
  active: AccountPane | 'context';
  onGeneral: () => void;
  onBilling: () => void;
  onContext: () => void;
  onMcp: () => void;
}) {
  const t = useTranslations('dashboard.account');
  const tm = useTranslations('dashboard.account.mcp');
  const onChange = (id: AccountPane | 'context') => {
    if (id === 'general') onGeneral();
    else if (id === 'billing') onBilling();
    else if (id === 'mcp') onMcp();
    else onContext();
  };
  return <DashPageSlot name="toolbar">
    <ColumnTabs ariaLabel={t('tabsLabel')} value={active} onChange={onChange}
      tabs={[{ id: 'general', label: t('general') }, ...(isSelfHostOriginPair() ? [] : [{ id: 'billing' as const, label: t('billing') }]), { id: 'context', label: t('context') },
        { id: 'mcp', label: tm('navLabel') }]} />
  </DashPageSlot>;
}
