 
import type { SupabaseClient } from '@supabase/supabase-js';
import { listRows, type ProductRow } from '@/lib/products/repo';
import { createAdminSupabase } from '@/lib/services/supabase';
import { STUDIO_WEEKDAYS, type StudioAuthor, type StudioWriter, type WriterInput } from './contract';
import { connectedXAccount, nextSlot } from './repo';

export type StudioScope = { userId: string; workspaceId: string; projectId: string };
export type WriterResult = { writer: StudioWriter } | { error: 'not_found' | 'no_main_product' | 'own_account' };

type WriterRow = {
  id: string; workspace_id: string; user_id: string; name: string; icon: string; color: string;
  about: StudioWriter['about']; product_id: string | null; topic: string | null; shape: StudioWriter['shape'];
  keywords: string[]; posts_per_run: StudioWriter['postsPerRun']; schedule: StudioWriter['schedule'];
  weekday: number | null; time: string; time_zone: string; active: boolean; next_run_at: string | null;
  deleted_at: string | null; created_at: string; updated_at: string; authors: StudioAuthor[] | null;
};

const COLUMNS = 'id, workspace_id, user_id, name, icon, color, about, product_id, topic, shape, keywords, posts_per_run, '
  + 'schedule, weekday, time, time_zone, active, next_run_at, deleted_at, created_at, updated_at, authors';

/** The project's main product (the Main flag, else the only product): the rule the Context page uses. */
export async function mainProductOf(projectId: string): Promise<ProductRow | null> {
  const rows = await listRows(projectId, true);
  return rows.find((row) => row.is_main) ?? (rows.length === 1 ? rows[0]! : null);
}

/** Next run of an active scheduled writer in its zone (DB rule); null when on demand, paused or deleted. */
async function nextRunAt(input: { active: boolean; schedule: StudioWriter['schedule']; weekday: number | null; time: string;
  zone: string }, now: Date): Promise<string | null> {
  if (!input.active || input.schedule === 'onDemand') return null;
  return nextSlot({ schedule: input.schedule, weekday: input.weekday, time: input.time, zone: input.zone, after: now });
}

function toRow(input: WriterInput, productId: string | null, authors: StudioAuthor[] | null) {
  const weekday = input.schedule === 'weekly' ? STUDIO_WEEKDAYS.indexOf(input.weekday!) : null;
  return {
    name: input.name, icon: input.icon, color: input.color, about: input.about, product_id: productId,
    topic: input.topic, shape: input.about === 'authors' ? 'liked' : input.shape, keywords: input.keywords,
    posts_per_run: input.postsPerRun, schedule: input.schedule, weekday, time: input.time, time_zone: input.timeZone,
    active: input.active, authors,
  };
}

/** Authors writers: the picked authors, pending until a run reads them; an author kept from the stored list keeps its status.
 * The workspace's own X account is refused. Null for every other writer. */
async function authorsFor(scope: StudioScope, input: WriterInput, admin: SupabaseClient,
  stored?: { about: string; authors: StudioAuthor[] | null }): Promise<StudioAuthor[] | null | 'own_account'> {
  if (input.about !== 'authors') return null;
  const picked = input.authors ?? [];
  const own = (await connectedXAccount(scope.workspaceId, admin))?.xUserId;
  if (own && picked.some((author) => author.userId === own)) return 'own_account';
  const kept = new Map<string, StudioAuthor>((stored?.about === 'authors' ? stored.authors ?? [] : [])
    .map((author): [string, StudioAuthor] => [author.userId, author]));
  return picked.map((author) => ({ ...author, status: kept.get(author.userId)?.status ?? 'pending',
    checkedAt: kept.get(author.userId)?.checkedAt ?? null }));
}

/** API shape: the product label is read live from the product (null when the product is gone). */
async function toApi(admin: SupabaseClient, rows: WriterRow[]): Promise<StudioWriter[]> {
  const ids = [...new Set(rows.map((row) => row.product_id).filter((id): id is string => id !== null))];
  const names = new Map<string, string>();
  if (ids.length > 0) {
    const { data, error } = await admin.from('products').select('id, name, host').in('id', ids);
    if (error) throw new Error(`studio writer products read failed: ${error.message}`);
    for (const product of (data ?? []) as { id: string; name: string | null; host: string }[]) {
      names.set(product.id, product.name ?? product.host);
    }
  }
  return rows.map((row): StudioWriter => ({
    id: row.id, name: row.name, icon: row.icon, color: row.color, about: row.about,
    productId: row.product_id, productName: row.product_id ? (names.get(row.product_id) ?? null) : null,
    topic: row.topic, shape: row.shape, keywords: row.keywords, postsPerRun: row.posts_per_run,
    schedule: row.schedule, weekday: row.weekday === null ? null : STUDIO_WEEKDAYS[row.weekday]!,
    time: row.time, timeZone: row.time_zone, active: row.active, nextRunAt: row.next_run_at,
    deletedAt: row.deleted_at, authors: row.authors, createdAt: row.created_at, updatedAt: row.updated_at,
  }));
}

/** Live writers of the workspace (soft-deleted ones excluded). */
export async function listWriters(scope: StudioScope, admin = createAdminSupabase()): Promise<StudioWriter[]> {
  const { data, error } = await admin.from('studio_writers').select(COLUMNS)
    .eq('workspace_id', scope.workspaceId).is('deleted_at', null).order('created_at', { ascending: true });
  if (error) throw new Error(`studio writers list failed: ${error.message}`);
  return toApi(admin, (data ?? []) as unknown as WriterRow[]);
}

/** A product writer keeps the product it already has on any later save; creating one, or switching a writer to product,
 * takes the project's main product (null = none: 422). Other writers take no product. */
async function productFor(scope: StudioScope, input: WriterInput,
  stored?: { about: string; product_id: string | null }): Promise<string | null | 'no_main_product'> {
  if (input.about !== 'product') return null;
  if (stored?.about === 'product' && stored.product_id) return stored.product_id;
  const main = await mainProductOf(scope.projectId);
  return main?.id ?? 'no_main_product';
}

export async function createWriter(scope: StudioScope, input: WriterInput, now: Date,
  admin = createAdminSupabase()): Promise<WriterResult> {
  const productId = await productFor(scope, input);
  if (productId === 'no_main_product') return { error: 'no_main_product' };
  const authors = await authorsFor(scope, input, admin);
  if (authors === 'own_account') return { error: 'own_account' };
  const row = toRow(input, productId, authors);
  const next = await nextRunAt({ active: input.active, schedule: input.schedule, weekday: row.weekday, time: input.time,
    zone: input.timeZone }, now);
  const { data, error } = await admin.from('studio_writers').insert({
    ...row, user_id: scope.userId, workspace_id: scope.workspaceId, next_run_at: next,
  }).select(COLUMNS).single();
  if (error) throw new Error(`studio writer create failed: ${error.message}`);
  return { writer: (await toApi(admin, [data as unknown as WriterRow]))[0]! };
}

/** Full-state save (the form sends every field). Fails with not_found for a missing or deleted writer. */
export async function updateWriter(scope: StudioScope, id: string, input: WriterInput, now: Date,
  admin = createAdminSupabase()): Promise<WriterResult> {
  const stored = await admin.from('studio_writers').select('about, product_id, authors')
    .eq('id', id).eq('workspace_id', scope.workspaceId).is('deleted_at', null).maybeSingle();
  if (stored.error) throw new Error(`studio writer read failed: ${stored.error.message}`);
  if (!stored.data) return { error: 'not_found' };
  const productId = await productFor(scope, input, stored.data as { about: string; product_id: string | null });
  if (productId === 'no_main_product') return { error: 'no_main_product' };
  const authors = await authorsFor(scope, input, admin, stored.data as { about: string; authors: StudioAuthor[] | null });
  if (authors === 'own_account') return { error: 'own_account' };
  const row = toRow(input, productId, authors);
  const next = await nextRunAt({ active: input.active, schedule: input.schedule, weekday: row.weekday, time: input.time,
    zone: input.timeZone }, now);
  const { data, error } = await admin.from('studio_writers').update({ ...row, next_run_at: next })
    .eq('id', id).eq('workspace_id', scope.workspaceId).is('deleted_at', null).select(COLUMNS).maybeSingle();
  if (error) throw new Error(`studio writer update failed: ${error.message}`);
  if (!data) return { error: 'not_found' };
  return { writer: (await toApi(admin, [data as unknown as WriterRow]))[0]! };
}

/** Soft delete: the row stays (its posts keep their header), paused and unscheduled. False = not found. */
export async function deleteWriter(scope: StudioScope, id: string, now: Date, admin = createAdminSupabase()): Promise<boolean> {
  const { data, error } = await admin.from('studio_writers')
    .update({ deleted_at: now.toISOString(), active: false, next_run_at: null })
    .eq('id', id).eq('workspace_id', scope.workspaceId).is('deleted_at', null).select('id').maybeSingle();
  if (error) throw new Error(`studio writer delete failed: ${error.message}`);
  return data !== null;
}
