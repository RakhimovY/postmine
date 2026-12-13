import { after } from 'next/server';
import { z } from 'zod';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { logEvent, logWarn } from '@/lib/log';
import { trackServer } from '@/lib/analytics-server';
import { normalizeProductUrl, PRODUCT_LIMIT } from '@/lib/products/shared';
import { listRows, ownedProject, PRODUCT_COLUMNS, readBudgetResponse, STALE_READ_MS, toProduct, type ProductRow } from '@/lib/products/repo';
import { readProductSite } from '@/lib/products/read-site';
import { recordProductMission } from '@/lib/products/mission';
import { createAdminSupabase } from '@/lib/services/supabase';

export const maxDuration = 120;

const CreateSchema = z.object({ url: z.string().max(2048) });

export async function GET(request: Request) {
  // The extension sends a bearer and no cookie: its read is verified by the extension guard, then reads the owned project through the service client.
  const extension = request.headers.has('authorization');
  const guard = extension ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (guard.response) return guard.response;
   
  await recordProductMission(guard.user.id);
  const projectParam = new URL(request.url).searchParams.get('project');
  const project = await ownedProject(guard.user.id, projectParam);
  if (!project) return Response.json({ error: 'not_found' }, { status: 404 });
  let rows = await listRows(project.projectId, extension);
  const cutoff = Date.now() - STALE_READ_MS;
  const staleIds = rows.filter((row) => row.read_status === 'reading' && Date.parse(row.updated_at) < cutoff).map((row) => row.id);
  if (staleIds.length > 0) {
    // Conditional on still reading and still stale, so a read that finished or restarted since the list is not overwritten.
    const { data, error } = await createAdminSupabase().from('products').update({ read_status: 'failed' })
      .in('id', staleIds).eq('read_status', 'reading').lt('updated_at', new Date(cutoff).toISOString()).select(PRODUCT_COLUMNS);
    if (error) throw new Error(`products stale reads: ${error.message}`);
    const committed = new Map((data ?? []).map((row) => [(row as unknown as ProductRow).id, row as unknown as ProductRow]));
    if (committed.size > 0) logWarn('products', 'read_stale_failed', { project_id: project.projectId, count: committed.size });
    rows = rows.map((row) => committed.get(row.id) ?? row);
  }
  return Response.json({ products: rows.map(toProduct) });
}

export async function POST(request: Request) {
  const extension = request.headers.has('authorization');
  const guard = extension ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (guard.response) return guard.response;
  const body = CreateSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const site = normalizeProductUrl(body.data.url);
  if (!site) return Response.json({ error: 'invalid_url' }, { status: 400 });
  const projectParam = new URL(request.url).searchParams.get('project');
  const project = await ownedProject(guard.user.id, projectParam);
  if (!project) return Response.json({ error: 'not_found' }, { status: 404 });
  if ((await listRows(project.projectId, extension)).length >= PRODUCT_LIMIT) return Response.json({ error: 'product_limit' }, { status: 409 });
  const limited = await readBudgetResponse(guard.user.id);
  if (limited) return limited;

  // The count and insert run in one database function under the project row lock: the limit holds under concurrent creates.
  const { data, error } = await createAdminSupabase().rpc('create_product', {
    p_workspace: project.workspaceId,
    p_project: project.projectId,
    p_url: site.url,
    p_host: site.host,
  });
  if (error) {
    if (error.message.includes('product_limit')) return Response.json({ error: 'product_limit' }, { status: 409 });
    throw new Error(`products create: ${error.message}`);
  }
  const row = data as unknown as ProductRow;
  logEvent('products', 'created', { product_id: row.id, project_id: project.projectId, host: site.host });

  after(() => readProductSite({ productId: row.id, userId: guard.user.id, workspaceId: project.workspaceId, url: site.url, host: site.host }));
  void trackServer('product_added', { userId: guard.user.id });
  return Response.json({ product: toProduct(row) }, { status: 201 });
}
