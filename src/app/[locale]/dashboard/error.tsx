'use client';




import { useEffect } from 'react';
import { useTranslations } from 'next-intl';
import { IconAlert } from '@/components/app/icons';
import { EmptyState } from '@/components/ui/empty-state';
import { logError } from '@/lib/log';
import { reportClientError } from '@/lib/telemetry/client-reporter';
import { dismissToast, notify } from '@/lib/toast';
import { Button } from '@/components/ui/button';

type Props = {
  error: Error & { digest?: string };
  reset: () => void;
  unstable_retry?: () => void;
};

export default function DashboardError({ error, reset, unstable_retry }: Props) {
  const t = useTranslations('appError');
  const toastId = `app-error:${error.digest ?? 'dashboard-page'}`;

  useEffect(() => {
    // Class name and digest only: the message, stack or payload can carry URLs or user data.
    logError('dashboard', 'page_load_failed', error.name, error.digest ? { digest: error.digest } : undefined);
    reportClientError(error);
    notify({
      type: 'error',
      title: t('title'),
      description: t('body'),
      id: toastId,
      duration: Infinity,
    });
    return () => dismissToast(toastId);
  }, [error, t, toastId]);

  const retry = () => {
    dismissToast(toastId);
    (unstable_retry ?? reset)();
  };

  return (
    <EmptyState
      tone="error"
      icon={<IconAlert size={20} />}
      title={t('title')}
      action={
        <Button type="button" variant="secondary" onClick={retry}>
          {t('retry')}
        </Button>
      }
    />
  );
}
