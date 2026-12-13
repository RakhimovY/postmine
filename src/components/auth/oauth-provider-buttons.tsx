'use client';

import { IconXLogo } from '@/components/app/icons';
import { Button } from '@/components/ui/button';

/** The only PostMine-initiated sign-in identity; hosted retirement is separately managed. */
export type OAuthProvider = 'x';

/** Every authentication provider in product order. */
export const OAUTH_PROVIDERS = ['x'] as const satisfies readonly OAuthProvider[];


const PROVIDER_ICON = { x: IconXLogo } as const;

export function OAuthProviderButtons({
  labels,
  loading = null,
  onSelect,
  style,
}: {
  labels: Record<OAuthProvider, string>;
  loading?: OAuthProvider | null;
  onSelect: (provider: OAuthProvider) => void;
  style?: React.CSSProperties;
}) {
  return (
    <div className="oauth-stack" style={style}>
      {OAUTH_PROVIDERS.map((provider) => {
        const Icon = PROVIDER_ICON[provider];
        const busy = loading === provider;
        return (
          <Button
            key={provider}
            variant="secondary"
            size="L"
            className="gbtn"
            onClick={() => onSelect(provider)}
            disabled={loading !== null}
            loading={busy}
            type="button"
          >
            <Icon size={17} />
            {labels[provider]}
          </Button>
        );
      })}
    </div>
  );
}
