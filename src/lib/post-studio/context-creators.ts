 
import { readAiContext } from '@/lib/ai-context/context';
import type { StudioAuthorInput } from './contract';
import type { StudioScope } from './writers';

/** The Context's creators as Authors picker inputs. A creator's id is its X user id, the key an author is stored under. */
export async function contextCreatorsFor(scope: StudioScope): Promise<StudioAuthorInput[]> {
  const context = await readAiContext(scope);
  return context.sections.creators
    .filter((creator) => /^\d{1,20}$/.test(creator.id))
    .map((creator) => ({ userId: creator.id, handle: creator.handle.replace(/^@/, ''), name: creator.name.trim(), avatar: creator.avatarUrl }));
}
