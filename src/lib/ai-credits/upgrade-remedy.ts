import type { Tier } from './contracts';

/** The plan a refused or exhausted account is offered next. */
export type UpgradeTarget = 'pro' | 'ultra_4k';

/**
 * The one next-plan remedy per measured tier. The refusal toast, the balance popover action and the plan modal
 * preselection all read this, so their label and target cannot drift apart. Free buys a paid plan (Pro is the
 * default target), Starter steps to Pro, Pro steps to Advanced, and Advanced has no plan to buy: refresh only.
 */
export function upgradeRemedy(tier: Tier): UpgradeTarget | null {
  switch (tier) {
    case 'free':
    case 'starter':
      return 'pro';
    case 'pro':
      return 'ultra_4k';
    case 'advanced':
    case 'ultra_4k':
    case 'ultra_10k':
    case 'ultra_20k':
    case 'ultra_50k':
    case 'ultra_100k':
      return null;
  }
}

/** The i18n key of the paid-plan action label for a target (`dashboard.aiCredits` namespace). */
export function upgradeLabelKey(target: UpgradeTarget): 'cta.upgradeToPro' | 'cta.upgrade' {
  return target === 'pro' ? 'cta.upgradeToPro' : 'cta.upgrade';
}
