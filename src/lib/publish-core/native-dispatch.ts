import 'server-only';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import { PublishError, type PublishDispatch, type PublishedStep, type SocialAccountRow, type TargetPayload } from '@/lib/platforms/types';
import { isSimulatedXPostId, mayCreateXContent } from '@/lib/services/x-publish-mode';
import { nativePayloadFingerprint, planNativeX } from './native-plan';

const admissionSchema = z.object({
  dispatchId: z.string().uuid(), generation: z.number().int().positive(),
  state: z.enum(['admitted', 'quota_blocked', 'closed']), claimed: z.boolean(),
});
const receiptSchema = z.object({
  receiptId: z.string().uuid(), achievedAt: z.string().datetime({ offset: true }),
  remotePostId: z.string().regex(/^\d{1,30}$/), replayed: z.boolean(),
});
export type NativeReceipt = z.infer<typeof receiptSchema>;
export type NativeDispatchSession = {
  dispatch: PublishDispatch;
  confirm(step: PublishedStep): Promise<NativeReceipt | null>;
  closeUnstarted(): Promise<void>;
};
export type NativeAdmission = { state: 'quota_blocked' }
  | { state: 'in_progress' }
  | { state: 'complete' }
  | { state: 'admitted'; session: NativeDispatchSession };

/** One stored generation owns an executor. Joined/replayed admission never permits another send. */
export async function admitNativeDispatch(
  admin: SupabaseClient,
  targetId: string,
  payload: TargetPayload,
  account: SocialAccountRow,
): Promise<NativeAdmission> {
  const executor = randomUUID();
  const plan = planNativeX(payload, account);
  const admitted = await admin.rpc('billing_native_admit', {
    p_target: targetId, p_executor: executor, p_payload: payload, p_plan: plan,
  });
  if (admitted.error) throw new PublishError('permanent', admitted.error.message.includes('native_class_ambiguous')
    ? 'native_class_ambiguous' : 'native_admission_unavailable', 'Native dispatch could not be admitted.');
  const result = admissionSchema.parse(admitted.data);
  if (result.state === 'quota_blocked') return { state: 'quota_blocked' };
  if (result.state === 'closed') return { state: 'complete' };
  if (!result.claimed) return { state: 'in_progress' };
  let currentStep: string | null = null;
  let currentWrite: 'not_started' | 'started' = 'not_started';
  let generationState: 'admitted' | 'rejected' = 'admitted';
  const identity = { p_dispatch: result.dispatchId, p_executor: executor };
  const dispatch: PublishDispatch = {
    plan,
    async beforeStep(kind, index, part, args) {
      if (currentStep !== null) throw new PublishError('permanent', 'publish_outcome_unknown', 'Native dispatch outcome is unresolved. Do not resend.');
      const frozen = plan.parts.find((candidate) => candidate.stepId === `${kind}:${index}`);
      if (!frozen || nativePayloadFingerprint(part.payload) !== frozen.payloadFingerprint
        || part.payloadFingerprint !== frozen.payloadFingerprint || part.hasLinks !== frozen.hasLinks) {
        throw new PublishError('permanent', 'native_payload_changed', 'Native payload changed after admission.');
      }
      if (generationState === 'rejected') {
        // Existing known-rejection retries need NEW Core keys. Released keys never re-admit.
        const closed = await admin.rpc('billing_native_close_unstarted', identity);
        if (closed.error) throw new PublishError('permanent', 'publish_outcome_unknown', 'Native no-send settlement could not be confirmed.');
        const nextExecutor = randomUUID();
        const next = await admin.rpc('billing_native_admit', {
          p_target: targetId, p_executor: nextExecutor, p_payload: payload, p_plan: plan,
        });
        if (next.error) throw new PublishError('permanent', 'native_admission_unavailable', 'Native dispatch could not be admitted.');
        const nextAdmission = admissionSchema.parse(next.data);
        if (nextAdmission.state === 'quota_blocked') throw new PublishError('permanent', 'native_quota_exhausted', 'native_quota_exhausted');
        if (nextAdmission.state !== 'admitted' || !nextAdmission.claimed) {
          throw new PublishError('permanent', 'publish_outcome_unknown', 'Native retry belongs to another executor.');
        }
        identity.p_dispatch = nextAdmission.dispatchId;
        identity.p_executor = nextExecutor;
        generationState = 'admitted';
      }
      currentStep = frozen.stepId;
      // Existing transports decide whether any external content can actually be created.
      // A checked no-write payload is not an accounting start or genuine receipt.
      currentWrite = mayCreateXContent() && process.env.ADAPTERS_FAKE !== '1' ? 'started' : 'not_started';
      const started = await admin.rpc(currentWrite === 'started' ? 'billing_native_start' : 'billing_native_check',
        { ...identity, p_step: frozen.stepId, p_part: part, p_actual: args });
      if (started.error) {
        const refusal = ['reply_send_in_flight', 'reply_already_answered'].find((code) => started.error.message === code);
        if (refusal) {
          currentStep = null;
          throw new PublishError('permanent', refusal, refusal);
        }
        throw new PublishError('permanent', 'publish_outcome_unknown', 'Native dispatch start could not be confirmed. Do not resend.');
      }
    },
    async rejectedStep(code) {
      if (currentStep === null) throw new PublishError('permanent', 'publish_outcome_unknown', 'Native rejection has no dispatch start.');
      const rejected = await admin.rpc('billing_native_reject', { ...identity, p_step: currentStep, p_code: code });
      if (rejected.error) throw new PublishError('permanent', 'publish_outcome_unknown', 'Native rejection could not be saved. Do not resend.');
      currentStep = null;
      generationState = 'rejected';
    },
  };
  return { state: 'admitted', session: {
    dispatch,
    async confirm(step) {
      const stepId = `${step.kind}:${step.index}`;
      if (currentStep === stepId && currentWrite === 'not_started' && isSimulatedXPostId(step.remotePostId)) {
        const projected = await admin.rpc('billing_native_complete_no_write', {
          ...identity, p_step_id: stepId, p_synthetic_id: step.remotePostId,
        });
        if (projected.error) throw new PublishError('permanent', 'publish_outcome_unknown', 'No-write projection could not be saved.');
        currentStep = null;
        return null;
      }
      if (currentStep !== stepId || currentWrite !== 'started' || !step.remotePostId || !/^\d{1,30}$/.test(step.remotePostId)) {
        throw new PublishError('permanent', 'publish_outcome_unknown', 'Native result has no matching confirmed provider id.');
      }
      const confirmed = await admin.rpc('billing_native_confirm', { ...identity, p_step_id: stepId, p_remote_id: step.remotePostId });
      if (confirmed.error) throw new PublishError('permanent', 'publish_outcome_unknown', 'Native receipt could not be saved. Do not resend.');
      const receipt = receiptSchema.parse(confirmed.data);
      currentStep = null;
      return receipt;
    },
    async closeUnstarted() {
      const closed = await admin.rpc('billing_native_close_unstarted', identity);
      if (closed.error) throw new PublishError('permanent', 'publish_outcome_unknown', 'Native unsent-part settlement could not be saved.');
    },
  } };
}
