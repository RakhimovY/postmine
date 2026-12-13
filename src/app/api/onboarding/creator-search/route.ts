import { onboardingRequest } from '@/lib/onboarding/http';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(request: Request): Promise<Response> {
  return onboardingRequest('creator-search', request);
}
