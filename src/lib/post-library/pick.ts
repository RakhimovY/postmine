

import { createAdminSupabase } from '@/lib/services/supabase';

import type { PostLibraryNiche } from './niches';

export interface PickedSample {
  id: string;
  niche: PostLibraryNiche;
  direction: string;
  format: string;
  skeleton: string | null;
  text: string;
}

type RankedRow = PickedSample & { lastUsed: number; tieBreak: number };
type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

/** PostgREST returns at most one page of rows per request; pages are read until a short page ends it. */
const PAGE = 1000;

export async function readAllPages<T>(page: (from: number, to: number) => Page<T>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    const batch = data ?? [];
    rows.push(...batch);
    if (batch.length < PAGE) return rows;
  }
}

export async function pickSamples({ userId, niches, n }: { userId: string; niches: readonly PostLibraryNiche[]; n: number }): Promise<PickedSample[]> {
  if (n <= 0) return [];
  const admin = createAdminSupabase();
  const [pool, usage] = await Promise.all([
    readAllPages<PickedSample>((from, to) =>
      admin.from('post_library_samples').select('id, niche, direction, format, skeleton, text').eq('status', 'approved').order('id').range(from, to)),
    readAllPages<{ sample_id: string; created_at: string }>((from, to) =>
      admin.from('studio_posts').select('sample_id, created_at').eq('user_id', userId).not('sample_id', 'is', null)
        .order('created_at', { ascending: false }).order('id').range(from, to)),
  ]);

  // Newest-first order: the first hit per sample is its most recent use.
  const lastUsed = new Map<string, number>();
  for (const row of usage) {
    if (!lastUsed.has(row.sample_id)) lastUsed.set(row.sample_id, Date.parse(row.created_at));
  }

  const ranked: RankedRow[] = pool
    .map((row) => ({ ...row, lastUsed: lastUsed.get(row.id) ?? 0, tieBreak: Math.random() }))
    .sort((a, b) => a.lastUsed - b.lastUsed || a.tieBreak - b.tieBreak);

  const picked: RankedRow[] = [];
  const taken = new Set<string>();
  const queues = niches.map((niche) => ranked.filter((row) => row.niche === niche));
  const cursors = queues.map(() => 0);
  let progressed = true;
  while (picked.length < n && progressed) {
    progressed = false;
    for (let i = 0; i < queues.length && picked.length < n; i++) {
      const row = queues[i][cursors[i]];
      if (!row) continue;
      cursors[i]++;
      picked.push(row);
      taken.add(row.id);
      progressed = true;
    }
  }
  for (const row of ranked) {
    if (picked.length >= n) break;
    if (!taken.has(row.id)) picked.push(row);
  }
  return picked.map(({ lastUsed: _lastUsed, tieBreak: _tieBreak, ...sample }) => sample);
}
