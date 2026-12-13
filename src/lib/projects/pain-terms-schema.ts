import { z } from 'zod';
import { PAIN_TERM_LIMIT, PAIN_TERM_MAX_LENGTH } from './pain-terms-contract';

export const painTermsSchema = z
  .array(z.string().trim().min(1).max(PAIN_TERM_MAX_LENGTH))
  .max(PAIN_TERM_LIMIT);
