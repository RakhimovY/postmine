import { z } from 'zod';
import { createAdminSupabase, createServerSupabase } from '@/lib/services/supabase';
import { resolveOnboardingScope } from '@/lib/onboarding/server';
import { OnboardingError } from '@/lib/onboarding/types';
import { resolveRepliesAccount } from '@/lib/replies/server';
import { readStatus } from '@/lib/onboarding/store';
import { terminalCoverage } from '@/lib/onboarding/corpus';
import { resolveActiveProject } from '@/lib/projects/active-server';
import { readVoiceStateRow } from '@/lib/tone/voice-state';
import { timeZoneHintSchema } from '@/lib/home/contract';
import { hasHomeAttempts } from '@/lib/home/store';
import { prepareHomeEntry } from '@/lib/home/service';
import { canStartMixedJob } from '@/lib/selfhost-jobs';
import { homeErrorResponse, homeResponseHeaders, homeScopeFromAccount } from '../../home/_lib';

export const runtime = 'nodejs';
export const maxDuration = 300;

const bodySchema = z.object({ timeZoneHint: timeZoneHintSchema }).strict();

/** Readiness is server-owned; the browser supplies only its validated IANA zone. */
export async function POST(request: Request): Promise<Response> {
  try {
    const notAdmitted = () => Response.json({ admitted: false }, { headers: homeResponseHeaders });
    const resolution = await resolveRepliesAccount();
    if (resolution.kind === 'unauthorized') return Response.json({ error: 'unauthorized' }, { status: 401, headers: homeResponseHeaders });
    if (resolution.kind !== 'connected') return notAdmitted();
    const command = bodySchema.safeParse(await request.json().catch(() => null));
    if (!command.success) return notAdmitted();
    const scope = homeScopeFromAccount(resolution.account);
    let onboarding;
    try { onboarding = await resolveOnboardingScope(scope.userId); }
    catch (error) {
      if (error instanceof OnboardingError) return notAdmitted();
      throw error;
    }
    const active = await resolveActiveProject(scope.userId);
    if (onboarding.workspaceId !== scope.workspaceId || onboarding.xUserId !== scope.xAccountId
      || active.workspaceId !== scope.workspaceId || active.projectId !== onboarding.projectId) return notAdmitted();
    const admin = createAdminSupabase();
    if (!await canStartMixedJob(scope, admin)) return notAdmitted();
    const status = await readStatus(admin, onboarding);
    if (status.completedAt || status.step === 'writing_dna'
      || (status.profile.state !== 'confirmed' && status.profile.state !== 'skipped')
      || !status.interests.final?.length || !terminalCoverage(status.corpus.status)) return notAdmitted();
    // This includes the current row: a sequential remount or later-day mount must not start another ENTRY.
    if (await hasHomeAttempts(scope, admin)) return notAdmitted();
    const { voiceState, error } = await readVoiceStateRow(await createServerSupabase(), onboarding);
    if (error) return Response.json({ error: 'voice_read_failed' }, { status: 503, headers: homeResponseHeaders });
    if (voiceState === 'pending') return notAdmitted();
    const entry = await prepareHomeEntry(scope, { timeZoneHint: command.data.timeZoneHint }, admin);
    return Response.json({ admitted: entry.disposition === 'admitted' }, { headers: homeResponseHeaders });
  } catch (error) { return homeErrorResponse(error); }
}
