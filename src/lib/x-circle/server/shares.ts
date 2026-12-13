


import 'server-only';

import { randomInt } from 'node:crypto';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';

import { createAdminSupabase } from '@/lib/services/supabase';

export const X_CIRCLE_SHARE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const X_CIRCLE_SHARE_ID = /^[A-Za-z0-9]{8}$/;

const handle = z.string().regex(/^[A-Za-z0-9_]{1,15}$/);
// Plain display text: no markup and no control characters.
const name = z.string().max(50).regex(/^[^<>\p{Cc}]*$/u);
const avatar = z.string().max(300).refine((value) => {
  if (value === '') return true;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'pbs.twimg.com' && !url.port && !url.username && !url.password;
  } catch {
    return false;
  }
});
const person = z.object({ handle, name, avatar }).strict();

export const savedCircleInput = z.object({
  owner: person,
  members: z.array(person.extend({ rank: z.number().int().min(1).max(50) }).strict()).min(1).max(50)
    .refine((members) => members.every((member, index) => member.rank === index + 1), 'ranks must be 1..n in order'),
  bird: z.enum(['hug', 'wave']),
}).strict();

export type SavedCircleInput = z.infer<typeof savedCircleInput>;
export type SavedCircle = SavedCircleInput & { id: string };

function newShareId(): string {
  return Array.from({ length: 8 }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join('');
}

/**
 * Deletes every saved circle whose 90 days are over; returns how many went. Runs before each
 * save and from the daily purge cron, so no row outlives its window by more than a day.
 */
export async function purgeExpiredCircles(admin: SupabaseClient, nowMs: number): Promise<number> {
  const { data, error } = await admin.from('x_circle_shares').delete().lt('expires_at', new Date(nowMs).toISOString()).select('id');
  if (error) throw new Error(`x_circle_shares purge failed: ${error.code}`);
  return data?.length ?? 0;
}

/** Stores the circle for 90 days and returns its new id (a fresh id on the rare collision). */
export async function saveCircle(admin: SupabaseClient, circle: SavedCircleInput, nowMs: number): Promise<string> {
  await purgeExpiredCircles(admin, nowMs);
  for (let attempt = 0; attempt < 3; attempt++) {
    const id = newShareId();
    const { error } = await admin.from('x_circle_shares').insert({
      id,
      owner: circle.owner,
      members: circle.members,
      bird: circle.bird,
      created_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + X_CIRCLE_SHARE_TTL_MS).toISOString(),
    });
    if (!error) return id;
    if (error.code !== '23505') throw new Error(`x_circle_shares insert failed: ${error.code}`);
  }
  throw new Error('x_circle_shares insert failed: id collisions');
}

/** The saved circle, or null for a malformed, unknown or expired id (or a row that no longer parses). */
export async function readSavedCircle(admin: SupabaseClient, id: string, nowMs: number): Promise<SavedCircle | null> {
  if (!X_CIRCLE_SHARE_ID.test(id)) return null;
  const { data, error } = await admin
    .from('x_circle_shares')
    .select('id, owner, members, bird')
    .eq('id', id)
    .gt('expires_at', new Date(nowMs).toISOString())
    .maybeSingle();
  if (error || !data) return null;
  const parsed = savedCircleInput.safeParse({ owner: data.owner, members: data.members, bird: data.bird });
  return parsed.success ? { id: data.id as string, ...parsed.data } : null;
}

/** The `?c=` query value of the X Circle page as its saved circle; null for anything else or a failed read. */
export async function savedCircleFromParam(value: string | string[] | undefined): Promise<SavedCircle | null> {
  if (typeof value !== 'string' || !X_CIRCLE_SHARE_ID.test(value)) return null;
  return readSavedCircle(createAdminSupabase(), value, Date.now()).catch(() => null);
}
