import type { SupabaseClient } from '@supabase/supabase-js';
import { timeZoneHintSchema } from '@/lib/home/contract';
import { readQueueSchedule } from '@/lib/queue/schedule-service';
import { createAdminSupabase } from '@/lib/services/supabase';

export type ZoneTier = 'queue' | 'hint' | 'stored';

/** Home's zone precedence (home/service.ts entry): queue zone > browser hint > stored. Null when none. */
export function pickZone(tiers: { queue?: string | null; hint?: string | null; stored?: string | null }):
  { zone: string; tier: ZoneTier } | null {
  if (tiers.queue) return { zone: tiers.queue, tier: 'queue' };
  if (tiers.hint) return { zone: tiers.hint, tier: 'hint' };
  if (tiers.stored) return { zone: tiers.stored, tier: 'stored' };
  return null;
}

/** The calendar day (YYYY-MM-DD) of an instant in an IANA zone. */
export function localDay(zone: string, at: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Post Studio day key: Home's precedence over the same Queue scope (active project + the workspace's connected X
 * account), the chosen zone persisted, UTC when nothing is known. The caller passes the project it resolved in its
 * request, the same resolver Home uses; this module never reads cookies, so it also runs in after()/cron. */
export async function resolveStudioDay(
  { userId, workspaceId, projectId, zoneHint, now = new Date() }:
    { userId: string; workspaceId: string; projectId: string | null; zoneHint?: string | null; now?: Date },
  admin: SupabaseClient = createAdminSupabase(),
): Promise<{ zone: string; today: string }> {
  const account = projectId ? await admin.from('social_accounts').select('id').eq('workspace_id', workspaceId)
    .eq('platform', 'x').is('disconnected_at', null).order('created_at', { ascending: true }).limit(1).maybeSingle()
    : null;
  if (account?.error) throw new Error('studio day account read failed');
  const queue = projectId && account?.data
    ? await readQueueSchedule({ userId, workspaceId, projectId }, account.data.id) : null;
  const stored = await admin.from('studio_accounts').select('time_zone').eq('user_id', userId).maybeSingle();
  if (stored.error) throw new Error('studio day read failed');
  const hint = zoneHint && timeZoneHintSchema.safeParse(zoneHint).success ? zoneHint : null;
  const storedZone = stored.data?.time_zone ?? null;
  const zone = pickZone({ queue: queue?.timeZone, hint, stored: storedZone })?.zone ?? 'UTC';
  if (zone !== storedZone) {
    const { error } = await admin.from('studio_accounts')
      .upsert({ user_id: userId, workspace_id: workspaceId, time_zone: zone }, { onConflict: 'user_id' });
    if (error) throw new Error('studio day persist failed');
  }
  return { zone, today: localDay(zone, now) };
}
