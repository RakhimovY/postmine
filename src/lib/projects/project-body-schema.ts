


import { z } from 'zod';
import { normalizeProjectUrl } from './url';
import { nicheSlugSchema } from '@/lib/agents/content-contracts';


export const publicCopyLanguagesSchema = z
  .array(z.enum(['en', 'ru', 'other', 'unknown']))
  .describe(
    'Languages affirmatively used by natural-language public site copy. Use en and/or ru only when that language is actually present; use other for supported copy in another language; use unknown when the public copy is too thin to identify. Ignore brand names, URLs, acronyms, product tokens, personal names, and alphabet alone.',
  );

export const outreachLanguagesSchema = z
  .array(z.enum(['en', 'ru', 'other', 'unknown']))
  .describe(
    'Languages available for replies and opportunity search. Grounded outreach evidence wins; extraction may persist supported en/ru public-copy fallbacks. Unsupported or unknown public copy leaves this field absent so the existing locale fallback remains available.',
  );

export const serviceRegionsSchema = z
  .array(z.string().min(1))
  .describe(
    'Explicit markets or service areas grounded in the product site. An empty or absent list does not invent a local restriction.',
  );

export const primarySearchEvidenceSchema = z.object({
  offer: z
    .string()
    .trim()
    .min(1)
    .describe('The single primary commercial offer selected from the site for opportunity search.'),
  icp: z
    .string()
    .trim()
    .min(1)
    .describe('The single buyer or user group for the primary commercial offer.'),
  problem: z
    .string()
    .trim()
    .min(1)
    .describe('The single concrete customer problem solved by the primary commercial offer.'),
});

export type PrimarySearchEvidence = z.infer<typeof primarySearchEvidenceSchema>;

export const brandVoiceSchema = z.object({
  tone: z
    .string()
    .describe(
      'The brand\'s writing personality in 2 to 5 short adjectives/phrases, inferred from how the site copy actually reads (e.g. "direct, technical, warm, no hype"). Describe the real voice on the page; do not invent a persona the copy does not support. "" if the copy is too thin to tell.',
    )
    .default(''),
  words: z
    .array(z.string())
    .describe(
      '6 to 12 real words or short phrases the brand actually uses on the site that characterise its voice (signature product/domain terms and phrasings). Pull them from the copy; do not invent. [] if none stand out.',
    )
    .default([]),
  avoid: z
    .array(z.string())
    .describe(
      'Words or registers that would clash with this brand\'s voice, reasoned from the tone (e.g. "corporate jargon", "hype", "emoji spam"). A short guardrail list, not fabricated data. [] if unsure.',
    )
    .default([]),
  public_copy_languages: publicCopyLanguagesSchema.optional(),
   
  // column. This keeps project_profiles as the source of truth without a relational migration.
  outreach_languages: outreachLanguagesSchema.optional(),
  service_regions: serviceRegionsSchema.optional(),
});

// ProductProfile: the extracted structure from a product website.
// Shape matches the bake-off's verified extraction output exactly.
export const productProfileSchema = z.object({
  name: z.string().default(''),
  tagline: z.string().default(''),
  one_liner: z.string().default(''),
  description: z.string().default(''),
  category: z.string().default(''),
  niche_slugs: z.array(nicheSlugSchema).optional(),
  icp: z.string().default(''),
  value_prop: z.string().default(''),
   
  // profile; new extraction populates it only after all three claims pass citation grounding.
  primary_search_evidence: z.preprocess(
    (value) => (value === null ? undefined : value),
    primarySearchEvidenceSchema.optional(),
  ),
  features: z.array(z.object({ title: z.string(), desc: z.string() })).default([]),
  pricing: z
    .array(
      z.object({
        tier: z.string(),
        price: z.string(),
        is_free: z.boolean(),
        highlights: z.array(z.string()).default([]),
      }),
    )
    .default([]),
   
  // (it is how "write in my style" works for free users), so rich extraction here = better free
  // posts. Grounded in how the site actually writes; never an invented persona.
  brand_voice: brandVoiceSchema.default({ tone: '', words: [], avoid: [] }),
  socials: z
    .object({
      x: z.string().default(''),
      linkedin: z.string().default(''),
      // Historical selected repository, retained for stored profiles; not an integration capability.
      github: z.string().default(''),
      // GitHub link discovered in the site's public copy; this is not a repository claim.
      github_link: z.string().default(''),
      other: z.array(z.string()).default([]),
    })
    .default({ x: '', linkedin: '', github: '', github_link: '', other: [] }),
   
  // (PR2); competitor_names are the best-guess named rivals resolved to domains
  // later. Both default to [] so a sparse extraction never invents a value.
  pain_terms: z
    .array(z.string())
    .describe(
      '4 to 8 short phrases a frustrated user in this category would type: a mix of the category name and pain or intent phrases (e.g. "headless cms", "cms too slow", "design to code"). Used to seed social search. [] if none.',
    )
    .default([]),
  competitor_names: z
    .array(z.string())
    .describe(
      'Best-guess real, named alternative products in this category, inferred from the site copy. Real product names only; fewer is better when unsure. [] if none.',
    )
    .default([]),
});

export type ProductProfile = z.infer<typeof productProfileSchema>;

 
// user's default project. Always ownership-validated server-side (resolveProject).
export const parseRequestSchema = z.object({
  url: z.preprocess(
    (value) => (typeof value === 'string' ? normalizeProjectUrl(value) : value),
    z.string().url().refine((url) => /^https?:\/\//i.test(url)),
  ),
  projectId: z.string().uuid().optional(),
  // Explicit rescans create a fresh snapshot id once per user action. Reload/auth recovery omits
  // it and therefore joins the durable initial URL snapshot instead of paying twice.
  sourceSnapshot: z.string().uuid().optional(),
  

  confirmReplace: z.string().min(1).max(253).optional(),
});


