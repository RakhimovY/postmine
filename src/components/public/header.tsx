'use client';

/**
 * PublicHeader - shared landing/public top nav.
 *
 * reactbits "dark pill nav" donor, rebuilt on our tokens: at the top of the
 * page the bar is transparent and full-width; once the user scrolls it gathers
 * into a floating pill (narrower max-width, translucent blurred surface,
 * border + shadow) that stays 10px below the viewport top. Reused by the
 * landing AND the docs / legal / changelog pages, which pass `home` so anchor
 * links jump back to the landing route.
 *
 * - Anchor nav lists #features / #faq sections, and Pricing links to the /{locale}/pricing page on every route.
 *   The nav is identical on every public page (Features, Pricing, FAQ, theme toggle, account
 *   action). The free tools X Circle and Jev Post Audit are footer-only.
 * - In-page anchor clicks smooth-scroll with a fixed offset so the pill never
 *   covers the section heading; on sub-pages the same links plain-navigate to
 *   the landing.
 * - Below 1040px the in-flow left nav collapses into a burger + dropdown panel;
 *   the panel closes on any link click.
 * - a guest sees exactly ONE account action, the primary "Log in", pointing at the
 *   existing locale-aware sign-in page. There is no second signup/start action and no
 *   provider-specific wording - the landing captures nothing before sign-in.
 * - a signed-in visitor sees one "Dashboard" CTA instead of "Log in".
 * - the "Dashboard" CTA (+ the authed logo + mobile-menu link) navigate through the i18n
 *   router `<Link>` (locale-LESS href, it self-prefixes; a `/${locale}` href through this router
 *   double-prefixes and is a lint error). They never prefetch: a prefetch by an unfinished user
 *   stores the "go to onboarding" redirect, which the browser replays after completion. The primary
 *   CTA shows a press-pending spinner (useLinkStatus) for feedback within ~100ms.
 */

import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Link, usePathname } from '@/i18n/navigation';
import { LinkPendingSpinner } from './link-pending';
import { Logo } from '@/components/brand/logo';
import { createBrowserSupabase } from '@/lib/services/supabase';
import { useLandingCtaState } from '@/components/landing/landing-cta-state';
import { Moon02Icon } from '@/components/ui/moon-icon';
import { useAppTheme } from '@/components/app/theme-provider';
import { Button } from '@/components/ui/button';
import { Sun03Icon } from '@/components/ui/sun-icon';
import { IconGithub } from '@/components/app/icons';
import { REPO_URL } from './socials';

/** Clearance under the floating header when an in-page anchor scrolls a section into view. */
const HEADER_CLEARANCE = 76;

export function PublicHeader({ home, progress }: { home?: string; progress?: ReactNode }) {
  const locale = useLocale();
  const t = useTranslations('landing.nav');
  const landingCtaState = useLandingCtaState();
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  // Signed-in visitors get the logo as a "back to my dashboard" link (SSR keeps
  // it pointing at the landing; the session check upgrades it after mount).
  const [legacyAuthed, setLegacyAuthed] = useState(false);
  const authed = landingCtaState
    ? landingCtaState.status === 'authenticated' || landingCtaState.status === 'unavailable'
    : legacyAuthed;
  const menuRef = useRef<HTMLDivElement>(null);
  const burgerRef = useRef<HTMLButtonElement>(null);
  const base = home ?? `/${locale}`;

  useEffect(() => {
    if (landingCtaState) return;
    let active = true;
    createBrowserSupabase()
      .auth.getSession()
      .then(({ data }) => {
        if (active) setLegacyAuthed(Boolean(data.session));
      })
      .catch(() => {
        /* stay unauthenticated on any failure */
      });
    return () => {
      active = false;
    };
  }, [landingCtaState]);

  useEffect(() => {
    let ticking = false;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        setScrolled(window.scrollY > 24);
      });
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Escape closes the open menu and gives the focus back to its button.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      burgerRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  // Smooth in-page anchor glide. Only intercepts ON the landing itself (the
  // pathname check matters for #top, which sub-pages also define); on
  // docs/legal/etc the browser navigates to the landing URL as before.
  // scroll-margin-top in CSS covers direct #hash loads.
  const onAnchor = (e: React.MouseEvent<HTMLAnchorElement>, hash: string) => {
    if (window.location.pathname.replace(/\/$/, '') !== base.replace(/\/$/, '')) return;
    const el = document.getElementById(hash);
    if (!el) return;
    e.preventDefault();
    setOpen(false);
    const motionOK = window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches ?? true;
    const top = Math.max(0, el.getBoundingClientRect().top + window.scrollY - HEADER_CLEARANCE);
    if (!motionOK) {
      window.scrollTo({ top, behavior: 'auto' });
      history.replaceState(null, '', `#${hash}`);
      return;
    }
    // Glide, but guarantee the landing: a compositor-level cancellation (embedded
    // browsers, mobile viewport shifts) would otherwise leave the page at the top.
    const startY = window.scrollY;
    window.scrollTo({ top, behavior: 'smooth' });
    window.setTimeout(() => {
      if (Math.abs(window.scrollY - top) <= HEADER_CLEARANCE) return;
      if (Math.abs(window.scrollY - startY) < 8) window.scrollTo({ top, behavior: 'auto' });
    }, 250);
    history.replaceState(null, '', `#${hash}`);
  };

  const pathname = usePathname();
  const loginHref = pathname === '/login' ? null : `/${locale}/login`;
  // Pricing is its own page on every public route, the landing included; Features and FAQ are
  // in-page sections of the landing, so they glide there (on sub-pages they plain-navigate).
  const anchors = [
    { id: 'features', label: t('features'), href: `${base}#features`, active: false },
    { id: 'pricing', label: t('pricing'), href: `/${locale}/pricing`, active: false },
    { id: 'faq', label: t('faq'), href: `${base}#faq`, active: false },
    { id: 'blog', label: t('blog'), href: `/${locale}/blog`, active: pathname.startsWith('/blog') },
    { id: 'github', label: t('github'), href: REPO_URL, active: false, external: true, icon: <IconGithub size={16} />, className: 'lh-repo' },
  ];
  // External links open the repository in a new tab and never glide or navigate in place.
  const linkProps = (a: (typeof anchors)[number]) => ({
    target: a.external ? '_blank' : undefined,
    rel: a.external ? 'noopener noreferrer' : undefined,
    onClick: a.id === 'pricing' || a.id === 'blog' || a.external ? undefined : (e: React.MouseEvent<HTMLAnchorElement>) => onAnchor(e, a.id),
  });

  const authedCta = !authed ? null : (
    <Link className="btn btn-primary" href="/dashboard" prefetch={false}>
      {t('dashboard')}
      <LinkPendingSpinner />
    </Link>
  );

  return (
    <header className={`land-header${scrolled ? ' is-scrolled' : ''}`}>
      <div className="lh-pill">
        {authed ? (
          <Link className="logo" href="/dashboard" prefetch={false} aria-label="PostMine dashboard">
            <Logo />
          </Link>
        ) : (
          <a
            className="logo"
            href={`${base}#top`}
            aria-label="PostMine home"
            onClick={(e) => onAnchor(e, 'top')}
          >
            <Logo />
          </a>
        )}
        <nav className="land-nav" aria-label="Landing">
          {anchors.map((a) => (
            <a key={a.id} className={a.className} href={a.href} {...linkProps(a)} aria-current={a.active ? 'page' : undefined}>
              {a.icon}
              {a.label}
            </a>
          ))}
        </nav>
        <div className="lh-actions">
          <div className="lh-theme-desktop">
            <PublicThemeToggle />
          </div>
          {authedCta ?? (loginHref && (
            <a className="btn btn-primary" href={loginHref}>
              {t('login')}
            </a>
          ))}
          <button
            type="button"
            className="lh-burger"
            ref={burgerRef}
            aria-label={t('menu')}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <span aria-hidden="true" />
            <span aria-hidden="true" />
            <span aria-hidden="true" />
          </button>
        </div>

        {/* mobile dropdown (below the pill) */}
        <div className={`lh-menu${open ? ' is-open' : ''}`} ref={menuRef} inert={!open}>
          {anchors.map((a) => (
            <a className={a.className ? `lh-menu-item ${a.className}` : 'lh-menu-item'} key={a.id} href={a.href} {...linkProps(a)} aria-current={a.active ? 'page' : undefined}>
              {a.icon}
              {a.label}
            </a>
          ))}
          <div className="lh-menu-foot">
            {authed ? (
              <Link className="lh-menu-item" href="/dashboard" prefetch={false}>{t('dashboard')}</Link>
            ) : (loginHref && (
              <a className="lh-menu-item" href={loginHref} onClick={() => setOpen(false)}>{t('login')}</a>
            ))}
            <PublicThemeToggle />
          </div>
        </div>
        {progress}
      </div>
      <svg
        className="land-header__edge land-header__edge--left"
        width="50"
        height="50"
        viewBox="0 0 50 50"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M5.50871e-06 0C-0.00788227 37.3001 8.99616 50.0116 50 50H5.50871e-06V0Z"
          fill="currentColor"
        />
      </svg>
      <svg
        className="land-header__edge land-header__edge--right"
        width="50"
        height="50"
        viewBox="0 0 50 50"
        fill="none"
        aria-hidden="true"
      >
        <path
          d="M5.50871e-06 0C-0.00788227 37.3001 8.99616 50.0116 50 50H5.50871e-06V0Z"
          fill="currentColor"
        />
      </svg>
    </header>
  );
}

/** Public light/dark toggle (every public page): one icon button. Shares the dashboard's cookie via ThemeProvider. */
function PublicThemeToggle() {
  const tTheme = useTranslations('dashboard.navigation.theme');
  const { preference, setPreference } = useAppTheme();
  const systemDark = useSyncExternalStore(subscribeSystemDark, () => window.matchMedia(SYSTEM_DARK_QUERY).matches, () => false);
  const dark = preference === 'system' ? systemDark : preference === 'dark';
  // One frame for the landing only: colour transitions stay off on the landing root until both frames after the change painted.
  const switchTheme = (next: 'light' | 'dark') => {
    const root = document.querySelector<HTMLElement>('.land-page');
    root?.setAttribute('data-theme-switching', '');
    setPreference(next);
    requestAnimationFrame(() => requestAnimationFrame(() => root?.removeAttribute('data-theme-switching')));
  };
  return (
    <Button type="button" variant="icon" iconOnly aria-label={tTheme('label')} onClick={() => switchTheme(dark ? 'light' : 'dark')}>
      {dark ? <Sun03Icon size={16} /> : <Moon02Icon size={16} />}
    </Button>
  );
}

const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';
function subscribeSystemDark(onChange: () => void) {
  const query = window.matchMedia(SYSTEM_DARK_QUERY);
  query.addEventListener?.('change', onChange);
  return () => query.removeEventListener?.('change', onChange);
}
