import type { ReactNode } from 'react';
import { ThemeProvider } from '@/components/app/theme-provider';
import type { ThemePreference } from '@/lib/app-theme';
import { LandingCtaStateProvider } from '@/components/landing/landing-cta-state';
import { LandingFrame } from '@/components/landing/landing-frame';
import { FlickeringGrid } from '@/components/landing/flickering-grid';
import { PublicFooter } from './footer';
import { PublicHeader } from './header';
import { RouteScrollTop } from './route-scroll-top';

/**
 * The landing frame every public route wears: the rounded screen bars and corners, the floating
 * header notch and the footer, with the page content between them. Sub-pages pass `home` (their
 * header and footer anchors point back at the landing); the landing omits it. `footer={false}` is
 * for a page that owns the bottom of the screen (the 404 runner strip).
 */
export function PublicFrame({
  label,
  home,
  bottom,
  footer = true,
  initialPreference = 'system',
  headerProgress,
  children,
}: {
  label: string;
  home?: string;
  bottom?: ReactNode;
  footer?: boolean;
  initialPreference?: ThemePreference;
  headerProgress?: ReactNode;
  children: ReactNode;
}) {
  return (
    <ThemeProvider initialPreference={initialPreference}>
      <div className="land-page" data-screen-label={label}>
        <RouteScrollTop />
        <LandingFrame />
        <FlickeringGrid />
        <LandingCtaStateProvider>
          <PublicHeader home={home} progress={headerProgress} />
          {children}
          {footer && <PublicFooter home={home} bottom={bottom} />}
        </LandingCtaStateProvider>
      </div>
    </ThemeProvider>
  );
}
