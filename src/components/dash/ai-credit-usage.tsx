'use client';

import { isSelfHostOriginPair } from '@/lib/csp';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useOptionalDashModals } from './dash-modals';
import { snapshotSchema, unitsSchema } from '@/lib/ai-credits/wire-schema';
import type { AiCreditBalance, AiCreditSnapshot } from '@/lib/ai-credits/snapshot';
import { CREDIT_UNIT_SCALE } from '@/lib/ai-credits/arithmetic';
import { isTier } from '@/lib/ai-credits/contracts';
import { notify } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import { upgradeLabelKey, upgradeRemedy } from '@/lib/ai-credits/upgrade-remedy';
import { CreditRulesModal, readCreditRulesNotice, type RulesNotice } from './credit-rules-modal';
import type { ComposerHostNavigation } from './composer/composer-surface';

/** One refused attempt replaces its own toast; the balance snapshot is never an action quote. */
const REFUSAL_TOAST = 'ai-credits-refusal';

export interface InsufficientCreditsPayload {
  tier: AiCreditSnapshot['tier'];
  resetAt: string | null;
  cta: 'upgrade' | 'wait';
}

interface AiCreditUsageValue {
  /** The ONE projection every consumer reads. `null` unknown; `balance` absent = unmeasured. */
  snapshot: AiCreditSnapshot | null;
  openExhausted: (payload: InsufficientCreditsPayload) => void;
  /** Resolves with the measured snapshot, or `null` when the ledger could not be read. */
  refresh: () => Promise<AiCreditSnapshot | null>;
  openUsage: () => void;
  onHostNavigate?: ComposerHostNavigation;
  openUpgrade: () => void;
  /** Where a server refusal is shown. `toast` (default, the website) or `banner` (the extension sidebar, above the Composer). */
  refusalPresentation?: AiCreditRefusalPresentation;
  /** The latest refusal shown as a banner; `null` when none is active. Only set when `refusalPresentation` is `banner`. */
  refusalBanner?: AiCreditRefusalBanner | null;
  showRefusalBanner?: (banner: AiCreditRefusalBanner) => void;
  /** The rules notice the provider reads once per page load; the rules modal opens with it, no second read. */
  notice: RulesNotice;
}

export type AiCreditRefusalPresentation = 'toast' | 'banner';
export interface AiCreditRefusalBanner {
  eventId: string;
  tier: AiCreditSnapshot['tier'];
  resetAt: string | null;
}

/** A 402 plus the identity of the attempt it refused, so each explicit action is its own event. */
export type AiCreditRefusal = InsufficientCreditsPayload & { eventId: string };

interface AiCreditUsageContextValue extends AiCreditUsageValue {
  periodEnd: string | null;
}

const AiCreditUsageContext = createContext<AiCreditUsageContextValue | null>(null);

function isAiCreditBalance(value: unknown): value is AiCreditBalance {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AiCreditBalance>;
  return [candidate.totalCredits, candidate.availableCredits, candidate.reservedCredits,
    candidate.spentCredits, candidate.actionCostCredits].every((amount) => typeof amount === 'number' && Number.isFinite(amount) && amount >= 0)
    && typeof candidate.actionAffordable === 'boolean'
    && (candidate.cause === 'sufficient' || candidate.cause === 'reserved'
      || candidate.cause === 'insufficient' || candidate.cause === 'exhausted');
}
function isAiCreditSnapshot(value: unknown): value is AiCreditSnapshot {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AiCreditSnapshot>;
  return isTier(candidate.tier)
    && Number.isInteger(candidate.percentRemaining)
    && Number(candidate.percentRemaining) >= 0
    && Number(candidate.percentRemaining) <= 100
    && (candidate.state === 'normal' || candidate.state === 'low' || candidate.state === 'exhausted')
    && typeof candidate.allowance === 'number' && Number.isFinite(candidate.allowance) && candidate.allowance >= 0
    && (candidate.resetAt === null || typeof candidate.resetAt === 'string')
    && typeof candidate.policyVersion === 'string'
    && isAiCreditBalance(candidate.balance)
    && snapshotSchema.safeParse(candidate.ledger).success
    && candidate.ledger?.entitlement.tier === candidate.tier
    && candidate.balance.totalCredits === candidate.allowance;
}
function CreditDate({ resetAt, includeTimeZone = false, compact = false }: { resetAt: string; includeTimeZone?: boolean; compact?: boolean }) {
  const format = useFormatter();
  const base = {
    year: 'numeric' as const,
    month: 'short' as const,
    day: 'numeric' as const,
    hour: 'numeric' as const,
    minute: '2-digit' as const,
  };
  // The extension banner's compact reset date (`resets Oct 1.`); the website keeps the full date below.
  if (compact) return <time dateTime={resetAt}>{format.dateTime(new Date(resetAt), { month: 'short', day: 'numeric' })}</time>;
  const formatted = includeTimeZone
    ? format.dateTime(new Date(resetAt), { ...base, timeZoneName: 'short' })
    : format.dateTime(new Date(resetAt), base);
  return <time dateTime={resetAt}>{formatted}</time>;
}

/**
 * Historical balances retain fractional credits. Display six decimals so a refused action
 * never appears affordable because the UI rounded its actual available balance upward.
 * Every credit surface in this module shares this formatter.
 */
export function useAiCreditUnitsFormatter(): (units: bigint) => string {
  const locale = useLocale();
  const formats = useMemo(() => ({
    integer: new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }),
    fraction: new Intl.NumberFormat(locale, { useGrouping: false, maximumFractionDigits: 6 }),
  }), [locale]);
  return useCallback((units: bigint) => {
    const integer = formats.integer.format(units / CREDIT_UNIT_SCALE);
    const remainder = units % CREDIT_UNIT_SCALE;
    if (remainder === BigInt(0)) return integer;
    let fraction = '';
    for (const part of formats.fraction.formatToParts(Number(remainder) / Number(CREDIT_UNIT_SCALE))) {
      if (part.type === 'decimal' || part.type === 'fraction') fraction += part.value;
    }
    return integer + fraction;
  }, [formats]);
}

export function AiCreditUsageProvider({
  initialSnapshot,
  onHostNavigate,
  refusalPresentation = 'toast',
  refreshRevision = null,
  children,
}: {
  initialSnapshot: AiCreditSnapshot | null;
  onHostNavigate?: ComposerHostNavigation;
  /** `banner` shows a refusal above the Composer (the extension sidebar); the default `toast` is the website's behaviour. */
  refusalPresentation?: AiCreditRefusalPresentation;
  /** The extension panel re-reads the balance whenever this changes (null: never); the website passes nothing. */
  refreshRevision?: number | null;
  children: ReactNode;
}) {
   
  const plans = useOptionalDashModals();
  const [snapshot, setSnapshot] = useState<AiCreditSnapshot | null>(initialSnapshot);
  const [open, setOpen] = useState(false);
  const [refusalBanner, setRefusalBanner] = useState<AiCreditRefusalBanner | null>(null);
  const showRefusalBanner = useCallback((banner: AiCreditRefusalBanner) => setRefusalBanner(banner), []);
  /** Read once per page load, so the rules modal opens with its notice already settled (no later height change). */
  const [notice, setNotice] = useState<RulesNotice>({ state: 'pending' });
  useEffect(() => {
    // Reply and DM tools have no rules modal. A relative notice request here would go to X.
    if (isSelfHostOriginPair() || location.origin === 'https://x.com') return;
    const controller = new AbortController();
    void readCreditRulesNotice(controller.signal).then((next) => { if (!controller.signal.aborted) setNotice(next); });
    return () => controller.abort();
  }, []);
  const refreshRevisionRef = useRef(0);
  const periodEnd = snapshot?.ledger.monthlyRefreshAt ?? null;

  /**
   * Returns what it measured, so a caller that must not speak before the ledger is re-read - a
   * refusal, whose payload carries no balance - can await the authoritative answer instead of
   * describing the position this tab happened to boot with. `null` means UNMEASURED.
   */
  const refresh = useCallback(async (): Promise<AiCreditSnapshot | null> => {
    if (isSelfHostOriginPair()) return null;
    const revision = ++refreshRevisionRef.current;
    try {
      const response = await fetch('/api/credits/snapshot', { cache: 'no-store' });
      if (!response.ok) throw new Error('snapshot_unavailable');
      const next: unknown = await response.json();
      if (!isAiCreditSnapshot(next)) throw new Error('snapshot_unavailable');
      // A superseded read is still TRUE, it is just no longer the newest: it may answer its own
      // caller, but it must not overwrite a fresher snapshot in the shared state.
      if (revision !== refreshRevisionRef.current) return next;
      setSnapshot(next);
      return next;
    } catch {
      // Failed current reads are unknown, not a fabricated zero or a still-current old balance.
      if (revision === refreshRevisionRef.current) setSnapshot(null);
      return null;
    }
  }, []);
  // The extension panel re-reads the balance when its billing pages open and on each revalidation; the website never passes a revision.
  const refreshLatest = useRef(refresh);
  useEffect(() => { refreshLatest.current = refresh; }, [refresh]);
  useEffect(() => {
    if (refreshRevision !== null) void refreshLatest.current();
  }, [refreshRevision]);

  const openPlans = useCallback(() => {
    if (onHostNavigate) onHostNavigate('plans');
    else plans?.openPlans();
  }, [onHostNavigate, plans]);
  const openUsage = useCallback(() => {
    if (onHostNavigate) { onHostNavigate('plans'); return; }
    setOpen(true);
    void refresh();
  }, [refresh, onHostNavigate]);
  const close = useCallback(() => {
    setOpen(false);
  }, []);

  const value = useMemo<AiCreditUsageContextValue>(() => ({
    snapshot,
    periodEnd,
    openUsage,
    openUpgrade: openPlans,
    openExhausted: openPlans,
    refresh,
    onHostNavigate,
    refusalPresentation,
    refusalBanner,
    showRefusalBanner,
    notice,
  }), [
    periodEnd,
    snapshot,
    openPlans,
    openUsage,
    refresh,
    onHostNavigate,
    refusalPresentation,
    refusalBanner,
    showRefusalBanner,
    notice,
  ]);

  return (
    <AiCreditUsageContext.Provider value={value}>
      {children}
      {!onHostNavigate && open ? <CreditRulesModal tier={snapshot?.tier ?? null} notice={notice} onClose={close} /> : null}
    </AiCreditUsageContext.Provider>
  );
}

export function useOptionalAiCreditUsage(): AiCreditUsageValue | null {
  return useContext(AiCreditUsageContext);
}

 
export function useLiveCreditSnapshot(bootSnapshot: AiCreditSnapshot | null | undefined): AiCreditSnapshot | null {
  const live = useOptionalAiCreditUsage();
  return live ? live.snapshot : (bootSnapshot ?? null);
}

export function useAiCreditUsage(): AiCreditUsageValue {
  const value = useOptionalAiCreditUsage();
  if (!value) throw new Error('useAiCreditUsage must be used within AiCreditUsageProvider');
  return value;
}

/** Availability is a validated integer wire quantity; neither legacy null nor invalid data means zero. */
function aiPosition(snapshot: AiCreditSnapshot | null) {
  const resource = snapshot?.ledger.resources.ai;
  if (!resource || resource.kind !== 'metered') return null;
  const available = unitsSchema.safeParse(resource.availableUnits);
  const reserved = unitsSchema.safeParse(resource.reservedUnits);
  if (!available.success || !reserved.success) return null;
  return { available: available.data, reserved: reserved.data };
}

/** Each failed explicit attempt emits one toast. No quote in the response means no invented price. */
export function useAiCreditRefusalToast(
  refusal: AiCreditRefusal | null,
  onAction?: () => void,
) {
  const t = useTranslations('dashboard.aiCredits');
  const formatCredits = useAiCreditUnitsFormatter();
  const context = useContext(AiCreditUsageContext);
  const eventId = refusal?.eventId ?? null;
  const latest = useRef({ t, formatCredits, onAction, refusal, context });
  // Refreshed in an effect, never during render: the raise below reads the newest copy without
  // taking the callbacks as dependencies, which is what keeps one EVENT at one emission.
  useEffect(() => {
    latest.current = { t, formatCredits, onAction, refusal, context };
  });

  useEffect(() => {
    if (!eventId) return;
    let cancelled = false;
    void (async () => {
      const { refusal: event, context: usage } = latest.current;
      if (!event) return;
      const measured = await usage?.refresh() ?? null;
      if (cancelled) return;
      const { t: translate, formatCredits: format, onAction: act } = latest.current;
      const { tier: refusedTier } = event;
      const tier = measured?.ledger.entitlement.tier ?? refusedTier;
      const resetAt = measured?.ledger.monthlyRefreshAt ?? null;
      // The extension sidebar shows the refusal as a banner above its Composer; the website keeps its toast.
      if (usage?.refusalPresentation === 'banner') {
        usage.showRefusalBanner?.({ eventId: event.eventId, tier, resetAt });
        return;
      }
      const position = aiPosition(measured);
      const exhausted = position?.available === BigInt(0);
      const summary = position ? translate('balance.available', {
        available: format(position.available),
        reserved: format(position.reserved),
      }) : translate('balance.unmeasured');
      const reset = resetAt
        ? translate.rich('card.reset', { resetDate: () => <CreditDate resetAt={resetAt} includeTimeZone /> })
        : translate('usage.noReset');
      const remedy = upgradeRemedy(tier);
      // The extension sends every tier, Advanced included, to the website plans page; the website keeps preview's purchase path.
      const purchaseLabel = usage?.onHostNavigate ? translate('cta.plans')
        : remedy === null ? null
        : tier === 'free' ? translate('cta.freeToPro') : translate(upgradeLabelKey(remedy));
      const money = purchaseLabel === null ? null : {
        label: purchaseLabel,
        onClick: () => {
          if (act) {
            act();
            return;
          }
          usage?.openExhausted({ tier, resetAt, cta: 'upgrade' });
        },
      };
      notify({
        type: 'error',
        title: exhausted ? translate(`exhausted.${tier}.title`) : translate('insufficient.title'),
        description: <>{summary} {remedy === null
          ? reset
          : translate(`exhausted.${tier}.description`)}</>,
        ...(money ? { action: money } : {}),
        id: REFUSAL_TOAST,
        duration: Infinity,
      });
    })();
    return () => { cancelled = true; };
  }, [eventId]);
}

/** The extension sidebar's refusal banner (S7): one line above a working Composer; its action opens the website plans. */
export function AiCreditRefusalBanner() {
  const usage = useOptionalAiCreditUsage();
  const translate = useTranslations('dashboard.aiCredits');
  const banner = usage?.refusalBanner ?? null;
  if (!banner) return null;
  return <p role="status" className="extension-refusal-banner">
    {translate('refusalBanner.title')}
    {banner.resetAt
      ? <> · {translate.rich('refusalBanner.reset', { resetDate: () => <CreditDate resetAt={banner.resetAt!} compact /> })}</>
      : '.'}{' '}
    <Button type="button" variant="inline" onClick={() => usage?.openExhausted({
      tier: banner.tier, resetAt: banner.resetAt, cta: banner.tier === 'advanced' ? 'wait' : 'upgrade',
    })}>{translate('refusalBanner.more')}</Button>
  </p>;
}
