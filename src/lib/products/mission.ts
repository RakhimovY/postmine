import 'server-only';

import { z } from 'zod';
import { logWarn } from '@/lib/log';
import { recordMissionEvent } from '@/lib/onboarding/missions';
import { createAdminSupabase } from '@/lib/services/supabase';

const sourceSchema = z.object({ eventId: z.string().uuid(), actionTime: z.string() }).strict();



export async function recordProductMission(userId: string): Promise<void> {
  try {
    const { data, error } = await createAdminSupabase().rpc('onboarding_capture_product_description', { p_owner: userId });
    if (error) {
      logWarn('products', 'mission_capture_failed', { accountId: userId });
      return;
    }
    // Null: no described product, or the mission namespace is not open yet.
    const source = sourceSchema.safeParse(data);
    if (!source.success) return;
    await recordMissionEvent({ accountId: userId }, 'add_product',
      { kind: 'semantic_event', eventId: source.data.eventId }, source.data.actionTime);
  } catch {
    logWarn('products', 'mission_capture_failed', { accountId: userId });
  }
}
