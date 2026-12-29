export type ThemePreference = 'light' | 'dark' | 'system';

export const THEME_KEY = 'postmine-theme';

export function normalizeThemePreference(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}

/** `fallback` is the theme of a visitor with no saved choice. */
export function readThemeCookie(cookie: string, fallback: ThemePreference = 'system'): ThemePreference {
  const prefix = `${THEME_KEY}=`;
  const entry = cookie.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return entry ? normalizeThemePreference(entry.slice(prefix.length)) : fallback;
}

/** Runs before the first paint of a cached public page: the enclosing theme scope takes the saved choice. Fixed string, no user data. */
export const THEME_PREPAINT_SCRIPT =
  `(function(){var m=document.cookie.match(/(?:^|; )${THEME_KEY}=(light|dark|system)(?:;|$)/);if(m)document.currentScript.closest('[data-app-theme]').setAttribute('data-app-theme',m[1]);})();`;
