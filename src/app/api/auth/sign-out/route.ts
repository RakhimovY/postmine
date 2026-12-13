


import { NextResponse } from 'next/server';
import { createServerSupabase } from '@/lib/services/supabase';
import { trackServer } from '@/lib/analytics-server';
import { sanitizeNext } from '@/lib/auth/safe-next';

export async function POST(request: Request) {
  const supabase = await createServerSupabase();
  await supabase.auth.signOut({ scope: 'local' });
  void trackServer('logout');

  const url = new URL(request.url);
  const login = new URL('/en/login', url.origin);
  if (url.searchParams.get('notice') === 'x_reconnect') login.searchParams.set('notice', 'x_reconnect');
   
  const next = sanitizeNext(url.searchParams.get('next'), '');
  if (next) login.searchParams.set('next', next);
  return NextResponse.redirect(login, 303);
}
