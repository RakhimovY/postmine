import 'server-only';

import { createAdminSupabase, createServerSupabase } from '@/lib/services/supabase';
import { ProjectNotFoundError, resolveProject, type ResolvedProject } from '@/lib/projects/resolve';
import { RATE_LIMITS, rateLimit, tooManyRequestsResponse } from '@/lib/rate-limit';
import type { Product } from './shared';

export interface ProductRow {
  id: string;
  workspace_id: string;
  project_id: string;
  url: string;
  host: string;
  name: string | null;
  feed_keywords: string[];
  subtitle: string | null;
  logo_url: string | null;
  description: string | null;
  audience: string | null;
  problem: string | null;
  updates: string | null;
  always_link: boolean;
  is_main: boolean;
  position: number;
  read_status: Product['readStatus'];
  updated_at: string;
}

/** A read with no write for this long was killed (the function stopped before it saved): the list reports it as failed. */
export const STALE_READ_MS = 2 * 60 * 1000;

export const PRODUCT_COLUMNS =
  'id, workspace_id, project_id, url, host, name, subtitle, logo_url, description, audience, problem, feed_keywords, updates, always_link, is_main, position, read_status, updated_at';

export function toProduct(row: ProductRow): Product {
  return {
    id: row.id,
    url: row.url,
    host: row.host,
    main: row.is_main,
    name: row.name,
    subtitle: row.subtitle,
    logoUrl: row.logo_url,
    description: row.description,
    audience: row.audience,
    feedKeywords: row.feed_keywords,
    problem: row.problem,
    updates: row.updates,
    alwaysLink: row.always_link,
    readStatus: row.read_status,
  };
}

/** The user's project (ownership-checked), or null for a foreign or missing project: both are a 404. */
export async function ownedProject(userId: string, projectId: string | null): Promise<ResolvedProject | null> {
  try {
    return await resolveProject(userId, projectId);
  } catch (error) {
    if (error instanceof ProjectNotFoundError) return null;
    throw error;
  }
}

/** Every product of a project the caller owns, Main first, then by position. Callers check ownership first. Read through the user's RLS client, or the service client for an extension bearer request, which has no cookie. */
export async function listRows(projectId: string, service = false): Promise<ProductRow[]> {
  const client = service ? createAdminSupabase() : await createServerSupabase();
  const { data, error } = await client.from('products').select(PRODUCT_COLUMNS)
    .eq('project_id', projectId).order('is_main', { ascending: false }).order('position', { ascending: true });
  if (error) throw new Error(`products list: ${error.message}`);
  return (data ?? []) as unknown as ProductRow[];
}

/** A product whose project the user owns, or null otherwise. Callers pass `service` for an extension bearer request, which has no cookie for the RLS client. */
export async function ownedProduct(userId: string, id: string, service = false): Promise<ProductRow | null> {
  const client = service ? createAdminSupabase() : await createServerSupabase();
  const { data, error } = await client.from('products').select(PRODUCT_COLUMNS).eq('id', id).maybeSingle();
  if (error) throw new Error(`products read: ${error.message}`);
  if (!data) return null;
  const row = data as unknown as ProductRow;
  return (await ownedProject(userId, row.project_id)) ? row : null;
}

/** Each read (create or refresh) spends one burst and one daily unit; a refused read returns the 429 response. */
export async function readBudgetResponse(userId: string): Promise<Response | null> {
  for (const config of [RATE_LIMITS.productReadBurst, RATE_LIMITS.productRead]) {
    const result = await rateLimit(config, userId);
    if (!result.success) return tooManyRequestsResponse(result);
  }
  return null;
}
