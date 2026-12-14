import { isSelfHostOriginPair } from '@/lib/csp';
import { useEffect, useRef, useState } from 'react';
import { ThemeProvider, useAppTheme } from '../../../src/components/app/theme-provider';
import { ProfileMenu } from '../../../src/components/dash/account/profile-menu';
import { ProfileAvatar } from '../../../src/components/dash/account/profile-avatar';
import { Button } from '../../../src/components/ui/button';
import { THEME_KEY } from '../../../src/lib/app-theme';
import en from '../../../src/messages/en.json';
import type { PublicIdentity } from '../protocol';

type PanelTheme = 'light' | 'dark';

/** Reports the ThemeControl choice to the panel. The first preference is the panel's own theme, not a change. */
function ThemeReport({ onTheme }: { onTheme: (theme: PanelTheme) => void }) {
  const { preference } = useAppTheme();
  const seen = useRef(false);
  useEffect(() => {
    if (!seen.current) { seen.current = true; return; }
    onTheme(preference === 'system' ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : preference);
  }, [preference, onTheme]);
  return null;
}

/** The website's profile menu (the shared ProfileMenu) on the panel's avatar. The panel supplies its navigation (Account screen), its theme and its log out. */
export function AccountMenu({ identity, theme, onTheme, onAccount, onBilling, onUpgrade, onLogOut }: {
  identity: PublicIdentity;
  theme: PanelTheme;
  onTheme: (theme: PanelTheme) => void;
  onAccount: () => void;
  onBilling: () => void;
  onUpgrade: () => void;
  onLogOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  // ThemeControl reads the theme cookie: the panel writes its own theme there, so the control shows the panel's choice.
  useEffect(() => { document.cookie = `${THEME_KEY}=${theme}; Path=/; SameSite=Lax`; }, [theme]);
  const initials = identity.name.trim().split(/\s+/, 2).map((word) => word[0] ?? '').join('').toUpperCase();
  return <ThemeProvider initialPreference={theme}>
    <ThemeReport onTheme={onTheme} />
    <ProfileMenu displayName={identity.name} handle={identity.handle} avatarUrl={identity.avatarUrl} initials={initials}
      labels={{ accountSettings: en.dashboard.navigation.accountSettings, logOut: en.dashboard.navigation.logOut }}
      open={open} onOpenChange={setOpen} onAccount={onAccount} onSettings={onAccount} onLogOut={onLogOut} side="bottom" align="end"
      billing={isSelfHostOriginPair() ? undefined : { label: en.dashboard.account.billing, upgrade: en.dashboard.navigation.upgrade, onBilling, onUpgrade }}
      trigger={<Button type="button" variant="icon" iconOnly aria-label={`${en.dashboard.navigation.accountMenu}: ${identity.name}`}>
        <ProfileAvatar avatarUrl={identity.avatarUrl} fallback={initials} className="extension-avatar" />
      </Button>} />
  </ThemeProvider>;
}
