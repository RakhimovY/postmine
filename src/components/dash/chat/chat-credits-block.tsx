'use client';

import { useTranslations } from 'next-intl';
import { useLiveCreditSnapshot } from '@/components/dash/ai-credit-usage';
import { CreditUsageRows } from '@/components/dash/credit-usage-rows';
import { useOptionalDashModals } from '@/components/dash/dash-modals';

type Snapshot = Parameters<typeof CreditUsageRows>[0]['snapshot'];

/** The credits an answer is about: the account's own credits block (the balance popover's rows). It shows the snapshot the answer read, so the answer's number and the card's are one value; the live snapshot is the fallback. */
export function ChatCreditsBlock({ read }: { read?: Snapshot }) {
  const t = useTranslations('dashboard.navigation');
  const modals = useOptionalDashModals();
  const live = useLiveCreditSnapshot(modals?.creditSnapshot ?? null);
  const snapshot = read ?? live;
  return <div data-chat-credits>
    <CreditUsageRows snapshot={snapshot} howCreditsWorkLabel={t('howCreditsWork')} onHowCreditsWork={() => {}}
      onUpgrade={() => modals?.openPlans()} />
  </div>;
}
