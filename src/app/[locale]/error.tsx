'use client';




import { useLocale } from 'next-intl';
import { usePathname } from '@/i18n/navigation';
import { PublicFrame } from '@/components/public/public-frame';
import { WorkspaceErrorCard } from '@/components/app/workspace-error-card';
import { AppThemeErrorScope } from '@/components/app/theme-provider';

// The authenticated app's top-level segment. `usePathname` from
// @/i18n/navigation is locale-stripped (e.g. "/dashboard"), so we match the bare
// prefix. Anything else (landing "/", "/login", "/docs", "/legal", "/privacy",
// "/terms", "/changelog") is treated as a public route.
// Dashboard and onboarding errors keep app presentation even if their segment layout failed.
const APP_ROUTE_PREFIXES = ['/dashboard', '/onboarding'];

type Props = {
  error: Error & { digest?: string };
  reset: () => void;
  unstable_retry?: () => void;
};

export default function LocaleError({ error, reset, unstable_retry }: Props) {
  const pathname = usePathname();
  const locale = useLocale();
  const isAppRoute = APP_ROUTE_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );

  const card = (
    <WorkspaceErrorCard
      error={error}
      onRetry={unstable_retry ?? reset}
      variant={isAppRoute ? 'workspace' : 'generic'}
    />
  );
  return isAppRoute ? <AppThemeErrorScope>{card}</AppThemeErrorScope> : <PublicFrame label="Error" home={`/${locale}`} footer={false}>{card}</PublicFrame>;
}
