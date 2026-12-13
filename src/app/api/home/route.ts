import { readHomeView } from '@/lib/home/service';
import { homeErrorResponse, homeResponseHeaders, resolveHomeScope } from './_lib';

export async function GET(request: Request): Promise<Response> {
  try {
    const resolved = await resolveHomeScope(request);
    if (resolved.response) return resolved.response;
    return Response.json(await readHomeView(resolved.scope), { headers: homeResponseHeaders });
  } catch (error) { return homeErrorResponse(error); }
}
