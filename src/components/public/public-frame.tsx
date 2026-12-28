import type { ReactNode } from 'react';
import { ThemeProvider } from '@/components/app/theme-provider';
import { THEME_PREPAINT_SCRIPT } from '@/lib/app-theme';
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
 * for a page that owns the bottom of the screen (the 404 runner strip). `grid={false}` leaves the
 * surface clean. Public pages open light unless the visitor saved another theme.
 */
export function PublicFrame({
  label,
  className,
  home,
  bottom,
  footer = true,
  grid = true,
  headerProgress,
  children,
}: {
  label: string;
  className?: string;
  home?: string;
  bottom?: ReactNode;
  footer?: boolean;
  grid?: boolean;
  headerProgress?: ReactNode;
  children: ReactNode;
}) {
  return (
    <ThemeProvider initialPreference="light" fallback="light">
      <script dangerouslySetInnerHTML={{ __html: THEME_PREPAINT_SCRIPT }} />
      <div className={className ? `land-page ${className}` : 'land-page'} data-screen-label={label}>
        <RouteScrollTop />
        <LandingFrame />
        {grid && <FlickeringGrid />}
        <LandingCtaStateProvider>
          <PublicHeader home={home} progress={headerProgress} />
          {children}
          {footer && <PublicFooter home={home} bottom={bottom} />}
        </LandingCtaStateProvider>
      </div>
    </ThemeProvider>
  );
}
