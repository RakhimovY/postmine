'use client';

import { useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Popover } from '@/components/ui/popover';
import { Hint } from '@/components/ui/tooltip';
import type { AiCreditSnapshot } from '@/lib/ai-credits/snapshot';
import { ProfileAvatar } from './account/profile-avatar';
import { useAiCreditUnitsFormatter } from './ai-credit-usage';
import { CreditUsageRows, useCreditUsage } from './credit-usage-rows';
import { Button } from '@/components/ui/button';
import { CrownIcon } from '@/components/ui/crown-icon';
import styles from './ai-credit-usage.module.css';

export function CreditBalancePopover({ snapshot, collapsed, identity, coin, howCreditsWorkLabel, onHowCreditsWork, onUpgrade, lowCredits = null, numberOnly = false, upgradeLabel }: {
  snapshot: AiCreditSnapshot | null;
  collapsed: boolean;
  identity: { displayName: string; handle: string; avatarUrl: string | null; initials: string };
  coin: ReactNode;
  howCreditsWorkLabel: string;
  onHowCreditsWork: () => void;
  onUpgrade: () => void;
   
  lowCredits?: 'low' | 'zero' | null;
   
  numberOnly?: boolean;
   
  upgradeLabel?: string;
}) {
  const t = useTranslations('dashboard.aiCredits');
  const accountT = useTranslations('dashboard.account');
  const formatUnits = useAiCreditUnitsFormatter();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<{ getBoundingClientRect: () => DOMRect; inset: number } | null>(null);
  const { ledger, ai, measured, insufficient } = useCreditUsage(snapshot);
  const text = ai?.kind === 'metered' ? `${formatUnits(ai.availableUnits)} ${t('usage.label')}` : t('usage.label');
  const changeOpen = (next: boolean) => {
    if (next) {
      const element = trigger.current;
      if (!element) return;
      const bounds = element.getBoundingClientRect();
      const inset = Number.parseFloat(getComputedStyle(element).getPropertyValue('--dash-inset'));
      // Retain only UI geometry if a failed read removes the approved known-only sidebar row.
      setAnchor({ getBoundingClientRect: () => trigger.current?.getBoundingClientRect() ?? bounds, inset: Number.isFinite(inset) ? inset : 8 });
    }
    setOpen(next);
  };
  return <Popover.Root open={open} onOpenChange={changeOpen}>
    {measured ? <Hint label={text} side="right" disabled={!collapsed || open}>
      <Popover.Trigger ref={trigger} className={`dash-credits-row${insufficient ? ` ${styles.balanceWarningTrigger}` : ''}${lowCredits ? ` ${styles.lowCredit}` : ''}`} data-ai-credit-control data-credit-state={snapshot?.state} data-low-credits={lowCredits ?? undefined} aria-label={text}>
        <span className="dash-nav-icon">{coin}</span><span className="dash-nav-label dash-credits-text">{numberOnly && ai?.kind === 'metered' ? formatUnits(ai.availableUnits) : text}</span>
      </Popover.Trigger>
    </Hint> : null}
      <Popover.Panel anchor={anchor} side="top" align="start" sideOffset={8} collisionPadding={anchor?.inset ?? 8} sticky layer="sidebar" width="compact" ref={popup} initialFocus={popup} tabIndex={-1} aria-label={t('popover.title')} onKeyDown={(event) => {
          if (event.key !== 'Tab') return;
          const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), a[href]');
          const first = controls[0];
          const last = controls[controls.length - 1];
          if (!first || !last) return;
          if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === event.currentTarget)) {
            event.preventDefault();
            first.focus();
          }
        }}>
          <div className={styles.balanceBody}>
          <div className={styles.balanceIdentity}>
            <span className={styles.balanceAvatar}><ProfileAvatar avatarUrl={identity.avatarUrl} fallback={identity.initials} className="dash-avatar-image" /></span>
            <span><strong>{identity.displayName}</strong><small><span>{identity.handle}</span>{ledger ? <span> · {t('popover.plan', { plan: accountT(`plans.${ledger.entitlement.tier}`) })}</span> : null}</small></span>
          </div>
          <CreditUsageRows
            snapshot={snapshot}
            howCreditsWorkLabel={howCreditsWorkLabel}
            onHowCreditsWork={() => { setOpen(false); onHowCreditsWork(); }}
            onUpgrade={() => { setOpen(false); onUpgrade(); }}
          />
          {upgradeLabel ? <div className={styles.balanceUpgradeSlot}><Button type="button" variant="ghost" className={styles.balanceHelp} onClick={() => { setOpen(false); onUpgrade(); }}><CrownIcon size={12} />{upgradeLabel}</Button></div> : null}
          </div>
        </Popover.Panel>
  </Popover.Root>;
}
