'use client';

import { ComputerIcon } from '@/components/ui/computer-icon';
import { Moon02Icon } from '@/components/ui/moon-icon';
import { Sun03Icon } from '@/components/ui/sun-icon';
import { useTranslations } from 'next-intl';
import { DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '@/components/ui/dropdown-menu';
import { useAppTheme } from './theme-provider';
import { normalizeThemePreference } from '@/lib/app-theme';

const options = [
  { value: 'light', Icon: Sun03Icon },
  { value: 'dark', Icon: Moon02Icon },
  { value: 'system', Icon: ComputerIcon },
] as const;

export function ThemeControl() {
  const t = useTranslations('dashboard.navigation.theme');
  const { preference, setPreference } = useAppTheme();
  return (
    <div className="pm-theme-block">
      <DropdownMenuLabel className="pm-theme-label">{t('label')}</DropdownMenuLabel>
      <DropdownMenuRadioGroup className="pm-theme-options" value={preference} onValueChange={(value) => setPreference(normalizeThemePreference(value))}>
        {options.map(({ value, Icon }) => (
          <DropdownMenuRadioItem key={value} value={value} className="pm-theme-option" onSelect={(event) => event.preventDefault()}>
            <Icon size={12} aria-hidden="true" />{t(value)}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
    </div>
  );
}
