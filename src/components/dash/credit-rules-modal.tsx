'use client';

import { useEffect, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/modal';
import { RuleGlyph } from '@/components/ui/rule-glyph-icon';
import { Link } from '@/i18n/navigation';
import type { AiCreditSnapshot } from '@/lib/ai-credits/snapshot';
import type { BillingNotice } from '@/lib/billing-notices';
import { notify } from '@/lib/toast';
import styles from './ai-credit-usage.module.css';

/** The billing notice as the provider reads it. `pending` renders no notice slot at all (the same height as a `none` notice). */
export type RulesNotice = { state: 'pending' } | { state: 'ready'; variant: BillingNotice['variant'] } | { state: 'failed' };

/** One read of the notice; the usage provider calls it once per page load, so the modal opens with it settled. */
export async function readCreditRulesNotice(signal: AbortSignal): Promise<RulesNotice> {
  try {
    const response = await fetch('/api/credits/notices', { cache: 'no-store', signal });
    if (!response.ok) return { state: 'failed' };
    const value: unknown = await response.json();
    if (!value || typeof value !== 'object' || !('variant' in value)
      || (value.variant !== 'none' && value.variant !== 'existing_free' && value.variant !== 'legacy_paid' && value.variant !== 'unknown')) return { state: 'failed' };
    return { state: 'ready', variant: value.variant };
  } catch {
    return { state: 'failed' };
  }
}

/** Mounted only for the open rules-help lifetime. Its notice is passed in, so opening it adds no request and no later height change. */
export function CreditRulesModal({ tier, notice, onClose }: {
  tier: AiCreditSnapshot['tier'] | null;
  notice: RulesNotice;
  onClose: () => void;
}) {
  const t = useTranslations('dashboard.aiCredits');
  useEffect(() => {
    if (notice.state === 'failed') notify({ id: 'ai-credit-rules-read', type: 'error', title: t('rules.readFailed') });
  }, [notice.state, t]);
  const cadence = tier === null ? null : t(tier === 'free' ? 'rules.oneTime' : 'rules.monthly');
  const heading = (kind: 'post' | 'reply' | 'ai' | 'voice', label: string) => <h3><RuleGlyph kind={kind} />{label}{cadence ? <small>{cadence}</small> : null}</h3>;
  const row = (kind: 'post' | 'reply' | 'ai' | 'voice' | 'link', label: string, cost: ReactNode) => <tr key={kind + label} data-linked-post={kind === 'link' || undefined}><td><RuleGlyph kind={kind} />{label}</td><td><span>{cost}</span></td></tr>;
  const applied = notice.state === 'ready' && (notice.variant === 'existing_free' || notice.variant === 'legacy_paid') ? notice.variant : null;
  return <Modal open title={t('rules.title')} closeLabel={t('rules.close', { title: t('rules.title') })} onClose={onClose} size="sm">
    <div className={styles.rulesBody}>
      {heading('post', t('rules.posts'))}
      <table><tbody>{row('post', t('rules.post'), t('rules.credits', { count: 1 }))}{row('link', t('rules.linkedPost'), t('rules.credits', { count: 15 }))}</tbody></table>
      <p>{t('rules.linkCost')}</p><p>{t('rules.threadCancellation')}</p>
      {heading('reply', t('rules.replies'))}
      <table><tbody>{row('reply', t('rules.reply'), t('rules.credits', { count: 1 }))}</tbody></table>
      <p>{t('rules.replyLinks')}</p>
      {heading('ai', t('usage.label'))}
      <table><tbody>{row('post', t('rules.generatePost'), t('rules.credits', { count: 3 }))}{row('reply', t('rules.generateReply'), t('rules.credits', { count: 2 }))}{row('ai', t('rules.rewrite'), t('rules.editPrices'))}</tbody></table>
      <p>{t('rules.editScope')}</p>
      {heading('voice', t('rules.voice'))}
      <table><tbody>{row('voice', t('rules.voiceUpTo1'), t('rules.credits', { count: 1 }))}{row('voice', t('rules.voiceUpTo3'), t('rules.credits', { count: 2 }))}{row('voice', t('rules.voiceUpTo5'), t('rules.credits', { count: 3 }))}{row('voice', t('rules.voiceExtra'), t('rules.voiceExtraPrices'))}</tbody></table>
      <p>{t('rules.voiceNote')}</p>
      <h3><RuleGlyph kind="help" />{t('rules.rules')}</h3>
      <p>{t('rules.expiry')}</p>
      {applied ? <section className={styles.rulesNotice} aria-label={t(`notices.${applied}.title`)} data-billing-notice={applied}>
        <h3>{t(`notices.${applied}.title`)}</h3><p>{t(`notices.${applied}.body`)}</p><Link href="/terms">{t('notices.terms')}</Link>
      </section> : null}
    </div>
  </Modal>;
}
