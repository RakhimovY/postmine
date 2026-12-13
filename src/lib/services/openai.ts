


import { createOpenAI } from '@ai-sdk/openai';
import type { LanguageModel } from 'ai';

export function getOpenAIModel(modelId: string, apiKey = process.env.OPENAI_API_KEY): LanguageModel {
  return createOpenAI({ apiKey }).responses(modelId);
}
