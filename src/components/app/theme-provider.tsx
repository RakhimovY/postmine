'use client';

import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useRouter } from '@/i18n/navigation';
import { normalizeThemePreference, readThemeCookie, THEME_KEY, type ThemePreference } from '@/lib/app-theme';

const ThemeContext = createContext<{
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
} | null>(null);

function ThemeScope({ preference, children }: { preference: ThemePreference; children: ReactNode }) {
  return <div data-app-scope="" data-app-theme={preference} style={{ display: 'contents' }} suppressHydrationWarning>{children}</div>;
}

function subscribeCookie(onChange: () => void) {
  window.addEventListener('pageshow', onChange);
  return () => window.removeEventListener('pageshow', onChange);
}
const readCookieSnapshot = () => readThemeCookie(document.cookie);
const readServerCookieSnapshot = (): ThemePreference => 'system';

/** A failed app layout has no provider. Hydration uses the stable server snapshot;
 * a client-rendered fallback reads the canonical cookie on its first render. */
export function AppThemeErrorScope({ children }: { children: ReactNode }) {
  const enclosing = useContext(ThemeContext);
  const preference = useSyncExternalStore(subscribeCookie, readCookieSnapshot, readServerCookieSnapshot);
  return enclosing ? children : <ThemeScope preference={preference}>{children}</ThemeScope>;
}

function mirrorPreference(preference: ThemePreference) {
  try { window.localStorage.setItem(THEME_KEY, preference); } catch { /* Storage may be blocked. Cookie remains canonical. */ }
}

export function ThemeProvider({ initialPreference, fallback, children }: {
  initialPreference: ThemePreference;
  /** The theme of a visitor with no saved choice; the system setting when omitted. */
  fallback?: ThemePreference;
  children: ReactNode;
}) {
  const router = useRouter();
  // Capture the server seed once. Refresh props cannot replace the local selection.
  const [serverPreference] = useState(initialPreference);
  const [choice, setPreferenceState] = useState<ThemePreference>();
  const subscribePreference = useCallback((onChange: () => void) => subscribeCookie(() => {
    // History can restore this instance after another entry changed the canonical cookie.
    setPreferenceState(undefined);
    onChange();
  }), []);
  const readServerSnapshot = useCallback(() => serverPreference, [serverPreference]);
  const readSnapshot = useCallback(() => readThemeCookie(document.cookie, fallback), [fallback]);
  const cookiePreference = useSyncExternalStore(subscribePreference, readSnapshot, readServerSnapshot);
  const preference = choice ?? cookiePreference;

  // The hydration-safe store reconciles a cached mount from the cookie; never read storage.
  useLayoutEffect(() => { mirrorPreference(preference); }, [preference]);

  const setPreference = useCallback((next: ThemePreference) => {
    const choice = normalizeThemePreference(next);
    document.cookie = `${THEME_KEY}=${choice}; Path=/; SameSite=Lax; Max-Age=31536000`;
    setPreferenceState(choice);
    // One metadata owner: Next regenerates its viewport after the cookie write.
    router.refresh();
  }, [router]);
  const value = useMemo(() => ({ preference, setPreference }), [preference, setPreference]);

  return <ThemeContext.Provider value={value}><ThemeScope preference={preference}>{children}</ThemeScope></ThemeContext.Provider>;
}

export function useAppTheme() {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('App theme control requires ThemeProvider');
  return context;
}
