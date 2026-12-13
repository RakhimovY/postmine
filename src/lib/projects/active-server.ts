


import 'server-only';

import { cache } from 'react';
import { cookies } from 'next/headers';
import { PM_PROJECT_COOKIE } from './active-cookie';
import { resolveProject, getDefaultProject, type ResolvedProject } from './resolve';

export const resolveActiveProject = cache(async (userId: string): Promise<ResolvedProject> => {
  const cookieStore = await cookies();
  const cookieValue = cookieStore.get(PM_PROJECT_COOKIE)?.value;
  try {
    return await resolveProject(userId, cookieValue);
  } catch {
    return getDefaultProject(userId);
  }
});
