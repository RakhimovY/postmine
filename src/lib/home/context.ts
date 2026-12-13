import 'server-only';

import { readAiContext } from '@/lib/ai-context/context';
import { projectAiContext } from '@/lib/ai-context/projection';
import type { AiContext, AiContextScope } from '@/lib/ai-context/types';

/** Home's first attempt omits selected-creator style from both prompt bytes and identity. */
export async function readHomeAiContext(scope: AiContextScope, firstAttempt: boolean): Promise<AiContext> {
  const context = await readAiContext(scope);
  if (!firstAttempt) return context;
  const values = {
    scope: context.scope, profile: context.profile, facts: context.facts, tone: context.tone, products: context.products,
    sections: {
      aboutYou: context.sections.aboutYou, customRules: context.sections.customRules,
      authorMemory: context.sections.authorMemory,
      onboarding: context.sections.onboarding, formats: context.sections.formats,
      interests: context.sections.interests, creators: [],
    },
  };
  return { ...values, ...projectAiContext(values) };
}
