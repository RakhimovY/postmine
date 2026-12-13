


import { createGoogleGenerativeAI } from '@ai-sdk/google';
import type { LanguageModel } from 'ai';

export function getGoogleModel(modelId: string, apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY): LanguageModel {
  return createGoogleGenerativeAI({ apiKey })(modelId);
}


