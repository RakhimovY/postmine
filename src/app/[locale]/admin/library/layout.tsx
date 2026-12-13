import '@/app/app.css';
import { ThemeProvider } from '@/components/app/theme-provider';
import { appThemeViewport, readServerTheme } from '@/lib/app-theme-server';

// The standalone admin page sits outside the dashboard shell, so it applies the app's theme cookie itself,
// the same way the onboarding layout does. No navigation, no shell.
export const generateViewport = appThemeViewport;

export default async function SpendAdminLayout({ children }: { children: React.ReactNode }) {
  const preference = await readServerTheme();
  return <ThemeProvider initialPreference={preference}>{children}</ThemeProvider>;
}
