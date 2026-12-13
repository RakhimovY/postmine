import { z } from 'zod';
import { requirePermanentUser } from '@/lib/auth/permanent-user';
import { requireExtensionRequestUser } from '@/lib/auth/extension-server-auth';
import { ownedProduct, PRODUCT_COLUMNS, toProduct, type ProductRow } from '@/lib/products/repo';
import { recordProductMission } from '@/lib/products/mission';
import { TEXT_LIMITS, UPDATES_CHAR_LIMIT } from '@/lib/products/shared';
import { createAdminSupabase } from '@/lib/services/supabase';

const PatchSchema = z.object({
  description: z.string().max(TEXT_LIMITS.description).optional(),
  audience: z.string().max(TEXT_LIMITS.audience).optional(),
  problem: z.string().max(TEXT_LIMITS.problem).optional(),
  updates: z.string().refine((value) => Array.from(value).length <= UPDATES_CHAR_LIMIT).optional(),
  alwaysLink: z.boolean().optional(),
  isMain: z.literal(true).optional(),
});

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params) {
  const extension = request.headers.has('authorization');
  const guard = extension ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (guard.response) return guard.response;
  const { id } = await params;
  const row = await ownedProduct(guard.user.id, id, extension);
  if (!row) return Response.json({ error: 'not_found' }, { status: 404 });
  const body = PatchSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return Response.json({ error: 'invalid_body' }, { status: 400 });
  const admin = createAdminSupabase();

  if (body.data.isMain) {
    const { error } = await admin.rpc('set_product_main', { p_project: row.project_id, p_id: id });
    if (error) throw new Error(`products set main: ${error.message}`);
  }
  const { description, audience, problem, updates, alwaysLink } = body.data;
  const patch = {
    ...(description !== undefined ? { description } : {}),
    ...(audience !== undefined ? { audience } : {}),
    ...(problem !== undefined ? { problem } : {}),
    ...(updates !== undefined ? { updates } : {}),
    ...(alwaysLink !== undefined ? { always_link: alwaysLink } : {}),
  };
  if (Object.keys(patch).length > 0) {
    const { error } = await admin.from('products').update(patch).eq('id', id);
    if (error) throw new Error(`products update: ${error.message}`);
  }
  await recordProductMission(guard.user.id);
  const { data, error } = await admin.from('products').select(PRODUCT_COLUMNS).eq('id', id).single();
  if (error || !data) throw new Error(`products reread: ${error?.message ?? 'no row'}`);
  return Response.json({ product: toProduct(data as unknown as ProductRow) });
}

export async function DELETE(request: Request, { params }: Params) {
  const extension = request.headers.has('authorization');
  const guard = extension ? await requireExtensionRequestUser(request) : await requirePermanentUser();
  if (guard.response) return guard.response;
  const { id } = await params;
  const row = await ownedProduct(guard.user.id, id, extension);
  if (!row) return Response.json({ error: 'not_found' }, { status: 404 });
  const admin = createAdminSupabase();
  const { error } = await admin.from('products').delete().eq('id', id);
  if (error) throw new Error(`products delete: ${error.message}`);
  if (row.is_main) {
    // The next product by position takes Main, so a project with products always has one.
    const { data: next, error: nextError } = await admin.from('products').select('id')
      .eq('project_id', row.project_id).order('position', { ascending: true }).limit(1).maybeSingle();
    if (nextError) throw new Error(`products next main: ${nextError.message}`);
    if (next) {
      const { error: mainError } = await admin.rpc('set_product_main', { p_project: row.project_id, p_id: next.id });
      if (mainError) throw new Error(`products set main: ${mainError.message}`);
    }
  }
  return Response.json({ ok: true });
}
