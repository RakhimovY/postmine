import { missionsSchema } from '@/lib/onboarding/missions-wire';

 
export async function readConfirmAboutMePending(): Promise<boolean> {
  try {
    const response = await fetch('/api/credits/missions', { cache: 'no-store' });
    if (!response.ok) return false;
    const parsed = missionsSchema.safeParse(await response.json());
    return parsed.success && parsed.data.missions.some((mission) => mission.id === 'confirm_about_me' && mission.state === 'pending');
  } catch {
    return false;
  }
}
