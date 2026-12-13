export type ThemePreference = 'light' | 'dark' | 'system';

export const THEME_KEY = 'postmine-theme';

export function normalizeThemePreference(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}

export function readThemeCookie(cookie: string): ThemePreference {
  const prefix = `${THEME_KEY}=`;
  const entry = cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return normalizeThemePreference(entry?.slice(prefix.length));
}
