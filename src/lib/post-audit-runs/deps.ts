import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import { createAdminSupabase } from '@/lib/services/supabase';
import { createTypeSafeProvider, meterTypesafeWire } from '@/lib/jev/typesafe-adapter';
import type { SpendAttribution } from '@/lib/spend/features';
import type { DecisionProvider } from '@/lib/jev/provider';
import { readPublicAuditSnapshot } from '@/lib/post-audit/public-audit-reader';
import type { PublicAuditSnapshot } from '@/lib/post-audit/public-audit-reader';

import { openAdmissionGate, planEvaluationProvider, type AdmissionGate } from './admission';
import { POST_AUDIT_RUN_DEFAULTS } from './defaults';
import { createDemoPostAuditDeps } from './demo';
import { resolveExecutionProviderMode } from './mode';

 
const POST_AUDIT_SPEND: SpendAttribution = { feature: 'post_audit', userId: null, workspaceId: null };



export interface RunEvaluationProvider {
  provider: DecisionProvider;
  admissionGated: boolean;
  /** The evaluation wave bound the runner should use (today's bound while ungated). */
  evaluationConcurrency: number;
  

  batched: boolean;
}



export async function openRunEvaluationProvider(
  runId: string,
  resolveGate: () => Promise<AdmissionGate | null> = openAdmissionGate,
): Promise<RunEvaluationProvider> {
  // The meter sits INSIDE the admission gate (r3 F1): a gate-denied request never reaches the transport and leaves no spend event.
  const plan = planEvaluationProvider(await resolveGate(), runId, meterTypesafeWire(globalThis.fetch));
  const provider = createTypeSafeProvider({
    spend: POST_AUDIT_SPEND,
    maxConcurrency: plan.maxConcurrency,
    ...(plan.fetchImpl === undefined ? {} : { fetchImpl: plan.fetchImpl }),
  });
  return {
    provider,
    admissionGated: plan.admissionGated,
    evaluationConcurrency: plan.admissionGated
      ? POST_AUDIT_RUN_DEFAULTS.gatedEvaluationConcurrency
      : POST_AUDIT_RUN_DEFAULTS.evaluationConcurrency,
    batched: true,
  };
}

/** The runner's stage boundary: one bounded reader call, one decision provider. */
export interface PostAuditDeps {
  now(): Date;
  admin: SupabaseClient;
  reader(input: { username: string; scopeId: string }): Promise<PublicAuditSnapshot>;
  provider: DecisionProvider;
  /**
   * Per-run provider resolution (optional). The LIVE composition returns a provider whose
   * every HTTP call first takes a shared admission ticket; demo and the injected suites omit
   * it and keep `provider` exactly as before.
   */
  evaluationProviderFor?(runId: string): Promise<RunEvaluationProvider>;
}



export function defaultPostAuditDeps(): PostAuditDeps {
  if (resolveExecutionProviderMode() === 'live') {
    const admin = createAdminSupabase();
    return {
      now: () => new Date(),
      admin,
      reader: (input) => readPublicAuditSnapshot(input, { admin }),
      // The fallback provider (ungated, adapter default 4). The runner asks for the PER-RUN
      // provider below, which is what installs the shared gate and the raised limit together.
      provider: createTypeSafeProvider({ spend: POST_AUDIT_SPEND }),
      evaluationProviderFor: (runId) => openRunEvaluationProvider(runId),
    };
  }
  return createDemoPostAuditDeps();
}
