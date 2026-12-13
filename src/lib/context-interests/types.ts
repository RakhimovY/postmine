import { z } from 'zod';

/** Exact six-by-six choices from the approved Context reference. */
export const INTEREST_GROUPS = [
  { name: 'business', labels: ['Startups', 'Investing', 'Marketing', 'Sales', 'Leadership', 'Entrepreneurship'] },
  { name: 'technology', labels: ['AI/ML', 'Web3', 'SaaS', 'Cybersecurity', 'DevOps', 'Mobile'] },
  { name: 'creativity', labels: ['Design', 'Writing', 'Photography', 'Music', 'Film', 'Art'] },
  { name: 'lifestyle', labels: ['Fitness', 'Travel', 'Food', 'Fashion', 'Wellness', 'Mindfulness'] },
  { name: 'science', labels: ['Physics', 'Biology', 'Space', 'Climate', 'Medicine', 'Psychology'] },
  { name: 'finance', labels: ['Crypto', 'Stocks', 'Real Estate', 'Personal Finance', 'Economics', 'Trading'] },
] as const;
export type InterestLabel = (typeof INTEREST_GROUPS)[number]['labels'][number];
export const INTEREST_LABELS = INTEREST_GROUPS.flatMap((group) => [...group.labels]) as InterestLabel[];
export const labelsSchema = z.array(z.enum(INTEREST_LABELS as [InterestLabel, ...InterestLabel[]]))
  .refine((labels) => new Set(labels).size === labels.length);
export const inferenceSchema = z.object({ labels: labelsSchema.max(6) }).strict();
export const interestSelectionSchema = z.object({
  labels: labelsSchema, source: z.enum(['inferred', 'manual']), initialized: z.boolean(),
  revision: z.number().int().nonnegative(), status: z.enum(['pending', 'active', 'ready', 'partial', 'unavailable']),
  code: z.enum(['corpus_collecting', 'corpus_unavailable', 'storage_unavailable', 'llm_unavailable', 'rate_limited']).nullable(),
});
export type InterestSelection = z.infer<typeof interestSelectionSchema>;
 
export const storedInterestSelectionSchema = interestSelectionSchema.extend({
  labels: z.preprocess((value) => (Array.isArray(value) ? value.filter((label) => (INTEREST_LABELS as readonly unknown[]).includes(label)) : value), labelsSchema),
});
export class InterestsUnavailableError extends Error {
  constructor(public readonly code: 'storage_unavailable' | 'llm_unavailable' = 'storage_unavailable') { super(code); }
}
