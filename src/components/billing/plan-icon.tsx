'use client';

/**
 * PlanIcon - one icon per plan family from the app icon set: sprout for Free,
 * rocket for Starter, flash for Pro, crown for Ultra (Hugeicons free glyphs, inlined in src/components/ui).
 * It sizes with the heading it sits in (1em) and takes its colour from the card's text colour. The check,
 * info and crown list icons stay lucide.
 */

import type { ComponentType } from 'react';
import { CrownIcon } from '@/components/ui/crown-icon';
import { FlashIcon } from '@/components/ui/flash-icon';
import { RocketIcon } from '@/components/ui/rocket-icon';
import { SproutIcon } from '@/components/ui/sprout-icon';
import type { CatalogPlan } from './catalog';
import styles from './plan-icon.module.css';

export type PlanFamily = 'free' | CatalogPlan['family'];

const PLAN_ICON: Readonly<Record<PlanFamily, ComponentType<{ className?: string }>>> = {
  free: SproutIcon,
  starter: RocketIcon,
  pro: FlashIcon,
  ultra: CrownIcon,
};

export function PlanIcon({ family }: { family: PlanFamily }) {
  const Icon = PLAN_ICON[family];
  return <Icon className={styles.icon} />;
}
