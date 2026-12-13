import 'server-only';
import type { LanguageModel } from 'ai';
import type { AdaptProviderOptions } from '@/lib/adapt/model-ladder';
import { isSelfHostOriginPair } from '@/lib/csp';
import { getGoogleModel } from '@/lib/services/google';
import { getOpenAIModel } from '@/lib/services/openai';

export { CHAT_DEFAULT_MODEL_ID, CHAT_MODELS, type ChatModel, type ChatModelId } from './catalog';
import { CHAT_MODELS, type ChatModel } from './catalog';

export const CHAT_REASONING_EFFORT = 'medium' as const;

export function chatModelById(id: string): ChatModel | null {
  return CHAT_MODELS.find((model) => model.id === id) ?? null;
}

/** Only an explicit local turn can use a chat key. An absent key would let the SDK read its general environment. */
export function chatLanguageModel(model: ChatModel): LanguageModel | null {
  const openai = model.provider === 'openai';
  const resolve = openai ? getOpenAIModel : getGoogleModel;
  if (!isSelfHostOriginPair()) return resolve(model.id);
  const key = openai ? process.env.SELFHOST_CHAT_OPENAI_KEY : process.env.SELFHOST_CHAT_GOOGLE_KEY;
  return key?.trim() ? resolve(model.id, key) : null;
}

/** Per-call provider options: OpenAI reasoning effort and no response storage, Gemini thinking level. */
export function chatProviderOptions(model: ChatModel): AdaptProviderOptions {
  if (model.provider === 'openai') {
    return { openai: { reasoningEffort: CHAT_REASONING_EFFORT, store: false } };
  }
  return { google: { thinkingConfig: { thinkingLevel: CHAT_REASONING_EFFORT, includeThoughts: false } } };
}
