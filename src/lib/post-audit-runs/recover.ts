


import 'server-only';

import { logEvent } from '@/lib/log';

import { POST_AUDIT_RUN_DEFAULTS } from './defaults';
import type { PostAuditDeps } from './deps';
import { resolveExecutionProviderMode } from './mode';
import { advanceClaimedRun, driveRunOnce, type DriveOutcome } from './runner';
import { claimRuns } from './store';

export interface RecoverResult {
  claimed: number;
  runs: Array<{ runId: string; outcome: DriveOutcome }>;
}



export async function recoverPostAuditRuns(
  deps: PostAuditDeps,
  input: { limit?: number; worker?: string } = {},
): Promise<RecoverResult> {
  const limit = Math.min(Math.max(input.limit ?? POST_AUDIT_RUN_DEFAULTS.recoverLimit, 1), POST_AUDIT_RUN_DEFAULTS.recoverLimitMax);
  const claimed = await claimRuns(deps.admin, {
    owner: input.worker ?? 'post-audit-recover',
    limit,
    leaseSeconds: POST_AUDIT_RUN_DEFAULTS.leaseSeconds,
    // The executor sweeps whatever is claimable, so this is the path where a pre-flip
    // demo row would otherwise be picked up and driven with live providers.
    providerMode: resolveExecutionProviderMode(),
  });
  if (claimed.length === 0) return { claimed: 0, runs: [] };

  const runs: RecoverResult['runs'] = [];
  for (const row of claimed) {
    const outcome = await advanceClaimedRun(row, deps);
    runs.push({ runId: row.id, outcome });
  }
  logEvent('post-audit', 'recover_tick', { claimed: claimed.length });
  return { claimed: claimed.length, runs };
}



export async function driveRunIfClaimable(
  deps: PostAuditDeps,
  runId: string,
  opts: { invocationBudgetMs?: number } = {},
): Promise<DriveOutcome> {
  return driveRunOnce(deps.admin, runId, deps, { ...opts, worker: 'post-audit-observer' });
}
