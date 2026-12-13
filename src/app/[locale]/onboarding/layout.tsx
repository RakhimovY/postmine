import '@/app/app.css';
import { ThemeProvider } from '@/components/app/theme-provider';
import { appThemeViewport, readServerTheme } from '@/lib/app-theme-server';

export const generateViewport = appThemeViewport;

export default async function OnboardingLayout({ children }: { children: React.ReactNode }) {
  const preference = await readServerTheme();
  return <ThemeProvider initialPreference={preference}>{children}</ThemeProvider>;
}
