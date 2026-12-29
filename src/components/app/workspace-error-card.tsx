'use client';




import { useEffect } from 'react';
import { notify } from '@/lib/toast';
import { useTranslations } from 'next-intl';
import { CONTACT_EMAIL } from '@/lib/config';
import { reportClientError } from '@/lib/telemetry/client-reporter';

type Props = {
  /** The error caught by the route boundary. Logged for observability. */
  error: Error & { digest?: string };
  /**
   * Re-attempt loading the failed segment. The boundary passes Next 16.2's
   * `unstable_retry()` (RE-FETCHES + re-renders, so a transient billing read
   * self-heals), falling back to `reset()` (re-render only) when unavailable.
   * This is a soft retry — NOT a full page reload.
   */
  onRetry: () => void;
  /**
   * Which copy to show:
   *   - 'workspace' (default): the app failed to load the user's workspace
   *     ("...your data and subscription are safe"). Used on app routes.
   *   - 'generic': a neutral "something went wrong" with NO workspace /
   *     subscription wording. Used by the locale-level boundary on (public)
   *     routes, where a logged-out visitor has no workspace or subscription.
   */
  variant?: 'workspace' | 'generic';
};

export function WorkspaceErrorCard({ error, onRetry, variant = 'workspace' }: Props) {
  const t = useTranslations('appError');
  const isGeneric = variant === 'generic';

  useEffect(() => {
    // No Sentry wired yet — surface sustained boot failures in the console so
    // they stay observable. `error.digest` matches the server-side log entry.
    console.error('[appError] workspace failed to load', error);
    reportClientError(error);
  }, [error]);

   
  // the user dismisses it because a boot failure is not transient. The card below keeps only the
  // route's own error state and its recovery controls, so nothing recoverable is lost and the
  // explanation is never stated twice. `digest` scopes the id so one boot failure is one card.
  useEffect(() => {
    notify({
      type: 'error',
      title: isGeneric ? t('genericTitle') : t('title'),
      description: isGeneric ? t('genericBody') : t('body'),
      id: `app-error:${error.digest ?? 'boundary'}`,
      duration: Infinity,
    });
  }, [error.digest, isGeneric, t]);

  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
      }}
    >
      <main
        className={isGeneric ? undefined : 'card'}
        style={{
          width: '100%',
          maxWidth: isGeneric ? 640 : 420,
          padding: '40px 36px 30px',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          textAlign: 'center',
        }}
      >
        <span
          aria-hidden="true"
          style={{
            width: 56,
            height: 56,
            borderRadius: 15,
            flex: 'none',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--accent-dim)',
            color: 'var(--accent)',
            border:
              '1px solid color-mix(in oklab, var(--accent) 26%, transparent)',
            marginBottom: 22,
          }}
        >
          <svg
            width="26"
            height="26"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m2 2 20 20" />
            <path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193" />
            <path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07" />
          </svg>
        </span>

        <h1
          style={isGeneric ? { margin: 0 } : {
            fontSize: 20,
            letterSpacing: '-0.01em',
            lineHeight: 1.25,
            margin: 0,
          }}
        >
          {isGeneric ? t('genericTitle') : t('title')}
        </h1>
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 14,
            marginTop: 26,
            width: '100%',
          }}
        >
          <button
            type="button"
            className="btn btn-primary btn-lg"
            style={{ minWidth: 168 }}
            onClick={onRetry}
          >
            {t('retry')}
          </button>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              border: 'none',
              background: 'transparent',
              cursor: 'pointer',
              padding: 0,
              fontFamily: 'var(--font-ui)',
              fontSize: 13.5,
              fontWeight: 500,
              color: 'var(--muted)',
            }}
          >
            {t('reload')}
          </button>
        </div>

        <p
          style={{
            marginTop: 28,
            paddingTop: 20,
            width: '100%',
            borderTop: isGeneric ? undefined : '1px solid var(--border)',
            fontSize: 12,
            color: 'var(--muted-2)',
            lineHeight: 1.5,
          }}
        >
          {t.rich('support', {
            link: (chunks) => (
              <a
                href={`mailto:${CONTACT_EMAIL}`}
                style={{ color: 'var(--muted)', fontWeight: 500 }}
              >
                {chunks}
              </a>
            ),
          })}
        </p>
      </main>
    </div>
  );
}
