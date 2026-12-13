'use client';




import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { IconClose } from '@/components/app/icons';
import { TOP_UP_PACKS } from './catalog';
import type { BillingDisplay } from './billing-state';
import { formatUsd } from './billing-format';
import { useTopUpPurchase, type TopUpPack, type TopUpReturnState } from './use-topup-purchase';
import styles from './topup-packs.module.css';

/** One tone per tile, in pack order (the Home metric-card colours). */
const TILE_TONES = ['accent', 'info', 'warning'] as const;

/** Why the tiles are disabled: Free needs an upgrade, past-due needs a card, unknown waits for facts; null = buyable. */
export type TopUpBlock = 'upgrade' | 'blocked' | 'unknown' | null;
function topUpBlocked(display: BillingDisplay): TopUpBlock {
  if (display.current === null) return 'unknown';
  if (display.current === 'free') return 'upgrade';
  if (display.pastDue) return 'blocked';
  return null;
}

export function TopUpTiles({ display, returnState = null, onDismissReturn }: {
  display: BillingDisplay;
  returnState?: TopUpReturnState | null;
  onDismissReturn?: () => void;
}) {
  const t = useTranslations('dashboard.billingUi.topUp');
  const format = useFormatter();
  const { start, inFlight } = useTopUpPurchase();
  const blocked = topUpBlocked(display);

  return (
    <div className={styles.tiles} data-topup="tiles">
      {TOP_UP_PACKS.map((pack, index) => (
        <Button
          key={pack.credits}
          type="button"
          variant="outline"
          className={styles.tile}
          data-topup-pack={pack.credits}
          data-tone={TILE_TONES[index]}
          aria-label={t('buy', { credits: format.number(pack.credits) })}
          disabled={blocked !== null || inFlight}
          onClick={() => { void start(pack.credits as TopUpPack); }}
        >
          <span className={styles.amount}>{t('tileAmount', { credits: format.number(pack.credits) })}</span>
          <span className={styles.price}>{formatUsd(format, pack.usd)}</span>
        </Button>
      ))}
      <TopUpNote blocked={blocked} returnState={returnState} onDismiss={onDismissReturn} />
    </div>
  );
}

function TopUpNote({ blocked, returnState, onDismiss }: {
  blocked: TopUpBlock;
  returnState: TopUpReturnState | null;
  onDismiss?: () => void;
}) {
  const t = useTranslations('dashboard.billingUi.topUp');
  if (returnState) {
    return (
      <p className={styles.note} role="status">
        <span>{t('return.cancelled')}</span>
        {onDismiss ? <Button type="button" variant="secondary" size="S" iconOnly aria-label={t('return.close')} onClick={onDismiss}><IconClose size={16} /></Button> : null}
      </p>
    );
  }
  if (blocked === 'blocked') return <p className={styles.note}>{t('updateCard')}</p>;
  return null;
}
