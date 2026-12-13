import 'server-only';

import { z } from 'zod';
import type { MissionId, Owner } from '@/lib/ai-credits/contracts';
import type { AiCreditRpcClient } from '@/lib/ai-credits/ledger';
import { logWarn } from '@/lib/log';
import { createAdminSupabase } from '@/lib/services/supabase';
import { missionActionTimeSchema, missionIdSchema, missionsSchema, type MissionsReadModel } from './missions-wire';

const ownerSchema = z.object({ accountId: z.string().uuid() });
const sourceRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('semantic_event'), eventId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('ai_reply_request'), requestId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('native_receipt'), receiptId: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('schedule_transition'), transitionId: z.string().uuid() }).strict(),
]);

/** Only protected stored identities; never caller-supplied owner/text/class/proof facts. */
export type MissionSourceRef = z.infer<typeof sourceRefSchema>;
export type MissionEventResult =
  | { disposition: 'applied' | 'replay'; reason: null }
  | { disposition: 'pending'; reason: 'source_unavailable' | 'reward_pending' }
  | { disposition: 'ineligible'; reason: 'source_mismatch' | 'outside_namespace' };

const eventResultSchema = z.union([
  z.object({ disposition: z.enum(['applied', 'replay']), reason: z.null() }).strict(),
  z.object({ disposition: z.literal('pending'), reason: z.enum(['source_unavailable', 'reward_pending']) }).strict(),
  z.object({ disposition: z.literal('ineligible'), reason: z.enum(['source_mismatch', 'outside_namespace']) }).strict(),
]);

/** Read only: never opens namespaces, reconciles, grants, or consults client progress. */
export async function readMissions(client: AiCreditRpcClient, owner: Owner): Promise<MissionsReadModel> {
  const { data, error } = await client.rpc('onboarding_read_missions', { p_owner: ownerSchema.parse(owner).accountId });
  if (error) throw new Error('missions_unavailable');
  return missionsSchema.parse(data);
}

/**
 * Called by trusted source owners AFTER their real semantic success, never by a grant route.
 * actionTime is the exact immutable DB row timestamp, not now(), updated_at or a client clock.
 * AI consumers signal actual accepted editor delivery; native sources supply protected UUIDs.
 * Missing producer rows stay pending. Optional reward failures never undo the caller's artifact.
 */
export async function recordMissionEvent(
  owner: Owner, mission: MissionId, sourceRef: MissionSourceRef, actionTime: string,
): Promise<MissionEventResult> {
  const parsedOwner = ownerSchema.safeParse(owner);
  const parsedMission = missionIdSchema.safeParse(mission);
  const parsedSource = sourceRefSchema.safeParse(sourceRef);
  if (!parsedOwner.success || !parsedMission.success || !parsedSource.success || !missionActionTimeSchema.safeParse(actionTime).success) {
    return { disposition: 'ineligible', reason: 'source_mismatch' };
  }
  try {
    const source = parsedSource.data;
    const { data, error } = await createAdminSupabase().rpc(
      source.kind === 'native_receipt' || source.kind === 'schedule_transition'
        ? 'onboarding_record_native_mission_event' : 'onboarding_record_mission_event', {
      p_owner: parsedOwner.data.accountId,
      p_mission: parsedMission.data,
      p_source_kind: parsedSource.data.kind,
      p_source_ref: source.kind === 'semantic_event' ? source.eventId
        : source.kind === 'ai_reply_request' ? source.requestId
          : source.kind === 'native_receipt' ? source.receiptId : source.transitionId,
      p_action_time: actionTime,
    });
    if (error) {
      logWarn('ai-credits', 'mission_reward_pending', { accountId: parsedOwner.data.accountId });
      return { disposition: 'pending', reason: 'reward_pending' };
    }
    return eventResultSchema.parse(data);
  } catch {
    logWarn('ai-credits', 'mission_reward_pending', { accountId: parsedOwner.data.accountId });
    return { disposition: 'pending', reason: 'reward_pending' };
  }
}

export type MissionRecoveryResult = {
  outcomes: { missionId: z.infer<typeof missionIdSchema>; disposition: 'applied' | 'replay' | 'ineligible' | 'pending' }[];
  pending?: true;
};

