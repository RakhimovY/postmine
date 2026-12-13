


import { NextResponse } from 'next/server';
import { z } from 'zod';

import { createServerSupabase } from '@/lib/services/supabase';
import { setStoredConsent } from '@/lib/analytics-consent';

const BodySchema = z.object({ consent: z.boolean() });

export async function POST(request: Request): Promise<Response> {
  let body: z.infer<typeof BodySchema>;
  try {
    body = BodySchema.parse(await request.json());
  } catch {
    return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
  }

  const supabase = await createServerSupabase();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    // No session yet - the login-time sync will mirror the cookie on sign-in.
    return NextResponse.json({ ok: true, synced: false });
  }

  await setStoredConsent(user.id, body.consent);
  return NextResponse.json({ ok: true, synced: true });
}
