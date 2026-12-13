import { after } from 'next/server';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { logEvent } from '@/lib/log';
import { ownedProduct, PRODUCT_COLUMNS, readBudgetResponse, toProduct, type ProductRow } from '@/lib/products/repo';
import { readProductSite } from '@/lib/products/read-site';
import { createAdminSupabase } from '@/lib/services/supabase';

export const maxDuration = 120;

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const extension = request.headers.has('authorization');
  const guard = extension ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (guard.response) return guard.response;
  const { id } = await params;
  const row = await ownedProduct(guard.user.id, id, extension);
  if (!row) return Response.json({ error: 'not_found' }, { status: 404 });
  const limited = await readBudgetResponse(guard.user.id);
  if (limited) return limited;

  const { data, error } = await createAdminSupabase().from('products')
    .update({ read_status: 'reading' }).eq('id', id).select(PRODUCT_COLUMNS).single();
  if (error || !data) throw new Error(`products refresh: ${error?.message ?? 'no row'}`);
  const updated = data as unknown as ProductRow;
  logEvent('products', 'refresh_started', { product_id: id, host: row.host });

  after(() => readProductSite({ productId: id, userId: guard.user.id, workspaceId: row.workspace_id, url: row.url, host: row.host }));
  return Response.json({ product: toProduct(updated) });
}
