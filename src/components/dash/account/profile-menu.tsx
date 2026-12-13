'use client';

import type { ReactElement } from 'react';
import { ActionMenu, type ActionMenuEntry } from '@/components/ui/dropdown-menu';
import { CreditCard } from 'lucide-react';
import { CrownIcon } from '@/components/ui/crown-icon';
import { Logout03Icon } from '@/components/ui/logout-icon';
import { Settings02Icon } from '@/components/ui/settings-02-icon';
import { ThemeControl } from '@/components/app/theme-control';
import { ProfileAvatar } from './profile-avatar';

/** The profile menu the website sidebar and the extension panel share: the account row, settings, the theme control and Log out. A host supplies its navigation targets and its log out; the rows are the same everywhere. */
export function ProfileMenu({ displayName, handle, avatarUrl, initials, labels, open, onOpenChange, onAccount, onSettings, onLogOut, trigger, side = 'top', align = 'start', className, billing }: {
  displayName: string;
  handle: string;
  avatarUrl: string | null;
  initials: string;
  labels: { accountSettings: string; logOut: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAccount: () => void;
  onSettings: () => void;
  onLogOut: () => void;
  trigger: ReactElement;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  className?: string;
   
  billing?: { label: string; upgrade: string; onBilling: () => void; onUpgrade: () => void };
}) {
  const items: ActionMenuEntry[] = [
    {
      id: 'account',
      label: displayName,
      description: handle,
      emphasis: true,
      icon: <ProfileAvatar avatarUrl={avatarUrl} fallback={initials} className="pm-menu-avatar" />,
      onSelect: onAccount,
    },
    { id: 'settings', label: labels.accountSettings, separatorBefore: true, icon: <Settings02Icon size={16} />, onSelect: onSettings },
    ...(billing ? [
      { id: 'billing', label: billing.label, icon: <CreditCard size={16} />, onSelect: billing.onBilling },
      { id: 'upgrade', label: billing.upgrade, icon: <CrownIcon size={16} />, onSelect: billing.onUpgrade },
    ] : []),
    { id: 'theme', content: <ThemeControl /> },
    { id: 'log-out', label: labels.logOut, separatorBefore: true, tone: 'danger', icon: <Logout03Icon size={16} />, onSelect: onLogOut },
  ];
  return <ActionMenu side={side} align={align} className={className} open={open} onOpenChange={onOpenChange} items={items} trigger={trigger} />;
}
