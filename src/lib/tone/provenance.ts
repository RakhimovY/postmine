import { z } from 'zod';

/** Content-free source metadata that is safe to persist with generated artifacts. */
export const generationToneProvenanceSchema = z.object({
  source: z.enum(['x_detected', 'preset', 'brand_voice_only', 'fallback']),
  sourceKind: z.enum(['auth_identity', 'publishing_account', 'unknown', 'none']),
  accountFingerprint: z.string().regex(/^sha256:[a-f0-9]{16}$/).nullable(),
  detectedAt: z.string().max(40).refine((value) => Number.isFinite(Date.parse(value))).nullable(),
  refreshable: z.boolean(),
}).strict();

export type GenerationToneProvenance = z.infer<typeof generationToneProvenanceSchema>;
