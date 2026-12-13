import 'server-only';
import type { Viewport } from 'next';
import { cookies } from 'next/headers';
import { normalizeThemePreference, THEME_KEY, type ThemePreference } from './app-theme';

export async function readServerTheme(): Promise<ThemePreference> {
  return normalizeThemePreference((await cookies()).get(THEME_KEY)?.value);
}

/** Next owns the tags, including cleanup on app exit. The System pair follows OS changes. */
export async function appThemeViewport(): Promise<Viewport> {
  const preference = await readServerTheme();
  return {
    themeColor: preference === 'system'
      ? [
          { media: '(prefers-color-scheme: light)', color: '#F5F5F4' },
          { media: '(prefers-color-scheme: dark)', color: '#050608' },
        ]
      : preference === 'light' ? '#F5F5F4' : '#050608',
  };
}
