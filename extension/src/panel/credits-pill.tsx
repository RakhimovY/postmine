import { useState } from 'react';
import { CreditBalancePopover } from '../../../src/components/dash/credit-balance-popover';
import { CreditRulesModal } from '../../../src/components/dash/credit-rules-modal';
import { useAiCreditUsage } from '../../../src/components/dash/ai-credit-usage';
import { Coins01Icon } from '../../../src/components/ui/coins-01-icon';
import en from '../../../src/messages/en.json';
import type { PublicIdentity } from '../protocol';

/** The website sidebar's credits pill and popover (CreditsRow), in the panel's tab row: the same CreditBalancePopover and "How credits work" rules modal, with the notice the provider already read. Upgrade opens the panel's Pricing page. */
export function CreditsPill({ identity, onUpgrade }: { identity: PublicIdentity; onUpgrade: () => void }) {
  const { snapshot, refresh, notice } = useAiCreditUsage();
  const [rulesOpen, setRulesOpen] = useState(false);
  const initials = identity.name.trim().split(/\s+/, 2).map((word) => word[0] ?? '').join('').toUpperCase();
  return <>
    <div className="extension-credits">
      <CreditBalancePopover snapshot={snapshot} collapsed numberOnly lowCredits={null} upgradeLabel={en.dashboard.navigation.upgrade}
        identity={{ displayName: identity.name, handle: identity.handle, avatarUrl: identity.avatarUrl, initials }}
        coin={<Coins01Icon size={14} className="dash-glyph" />} howCreditsWorkLabel={en.dashboard.navigation.howCreditsWork}
        onHowCreditsWork={() => { setRulesOpen(true); void refresh(); }} onUpgrade={onUpgrade} />
    </div>
    {rulesOpen ? <CreditRulesModal tier={snapshot?.tier ?? null} notice={notice} onClose={() => setRulesOpen(false)} /> : null}
  </>;
}
