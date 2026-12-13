import { z } from 'zod';
import type { MissionId } from '@/lib/ai-credits/contracts';

// Shared with read-only UI consumers. No source writer, DB client, labels or hrefs.
export const MISSION_IDS = [
  'confirm_about_me', 'prepare_first_reply', 'create_post', 'publish_post', 'schedule_post', 'add_product', 'install_extension', 'create_writer', 'use_voice_input',
] as const satisfies readonly MissionId[];
 
const PRE_VOICE_MISSION_IDS: readonly MissionId[] = MISSION_IDS.filter((id) => id !== 'use_voice_input');
const PRE_WRITER_MISSION_IDS: readonly MissionId[] = PRE_VOICE_MISSION_IDS.filter((id) => id !== 'create_writer');
const PRE_PRODUCT_MISSION_IDS: readonly MissionId[] = PRE_WRITER_MISSION_IDS.filter((id) => id !== 'add_product');
const PRE_EXTENSION_MISSION_IDS: readonly MissionId[] = PRE_PRODUCT_MISSION_IDS.filter((id) => id !== 'install_extension');
const ACCEPTED_ORDERS: readonly (readonly MissionId[])[] = [MISSION_IDS, PRE_VOICE_MISSION_IDS, PRE_WRITER_MISSION_IDS, PRE_PRODUCT_MISSION_IDS, PRE_EXTENSION_MISSION_IDS];
export const missionIdSchema = z.enum(MISSION_IDS);
// Keep the DB string, including microseconds. Date/toISOString would silently truncate it.
export const missionActionTimeSchema = z.string().datetime({ offset: true });

const missionSchema = z.object({
  id: missionIdSchema,
  rewardAiCredits: z.literal(50),
  state: z.enum(['pending', 'completed']),
  completedAt: missionActionTimeSchema.nullable(),
  cta: z.object({ action: missionIdSchema }).strict(),
}).strict().superRefine((mission, context) => {
  if (mission.cta.action !== mission.id || (mission.state === 'pending') !== (mission.completedAt === null)) {
    context.addIssue({ code: 'custom', message: 'inconsistent_mission' });
  }
});

export const missionsSchema = z.object({ missions: z.array(missionSchema) }).strict().superRefine((model, context) => {
  // Empty is a positively classified closed namespace, not a guessed missing-data fallback.
  if (model.missions.length !== 0 && !ACCEPTED_ORDERS.some((order) => order.length === model.missions.length
    && model.missions.every((mission, index) => mission.id === order[index]))) {
    context.addIssue({ code: 'custom', message: 'inconsistent_missions' });
  }
});
export type MissionsReadModel = z.infer<typeof missionsSchema>;
