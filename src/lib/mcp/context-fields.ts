

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { labelsSchema } from '@/lib/context-interests/types';
import { PRODUCT_LIMIT, TEXT_LIMITS, UPDATES_CHAR_LIMIT } from '@/lib/products/shared';
import { STYLE_AUDIENCE_MAX_CHARS, STYLE_VOCABULARY_MAX_CHARS } from '@/lib/tone/style-limits';

/** The newest previous values kept per project, entity and field. */
export const HISTORY_DEPTH = 5;
/** The About text limit the profile route stores (it trims and cuts at this length). */
const ABOUT_MAX_CHARS = 4000;
const RULES_MAX_CHARS = 500;
const MAX_INTERESTS = 6;
const MAX_CREATORS = 3;
/** Long enough for a full product patch, and a 5-product patch fits within it (see the worst-case test). */
export const CONTEXT_TOKEN_MAX_LENGTH = 98_304;

export const CONTEXT_FIELDS = ['about', 'rules', 'style_audience', 'style_vocabulary', 'interests', 'creators'] as const;
export const PRODUCT_FIELDS = ['description', 'audience', 'problem', 'always_link', 'updates'] as const;
export const ALL_FIELDS = [...CONTEXT_FIELDS, ...PRODUCT_FIELDS] as const;
export type ContextField = (typeof CONTEXT_FIELDS)[number];
export type ProductField = (typeof PRODUCT_FIELDS)[number];
export type FieldName = (typeof ALL_FIELDS)[number];
export type FieldValue = string | string[] | boolean | null;

 
const FIELD_NAME: Record<FieldName, string> = {
  about: 'aboutYou', rules: 'customRules', style_audience: 'styleAudience', style_vocabulary: 'styleVocabulary',
  interests: 'interests', creators: 'creators',
  description: 'description', audience: 'audience', problem: 'problem', always_link: 'alwaysLink', updates: 'updates',
};
/** Every field name an agent may send: the name context_get returns, and the older stored name as an alias. */
const FIELD_BY_NAME: Record<string, FieldName> = {
  ...Object.fromEntries(ALL_FIELDS.map((field) => [FIELD_NAME[field], field])),
  about: 'about', rules: 'rules', style_audience: 'style_audience', style_vocabulary: 'style_vocabulary', always_link: 'always_link',
};
export const FIELD_NAMES = Object.keys(FIELD_BY_NAME) as [string, ...string[]];

export function fieldOf(name: string): FieldName {
  return FIELD_BY_NAME[name]!;
}

export function nameOf(field: FieldName): string {
  return FIELD_NAME[field];
}

/** One field of one entity: `productId` null is the project's Context. */
export interface FieldChange {
  field: FieldName;
  productId: string | null;
  value: FieldValue;
}

export const productFields = {
  description: z.string().max(TEXT_LIMITS.description).optional().describe('Product description.'),
  audience: z.string().max(TEXT_LIMITS.audience).optional().describe('Who the product is for.'),
  problem: z.string().max(TEXT_LIMITS.problem).optional().describe('The problem it solves.'),
  alwaysLink: z.boolean().optional().describe('Always add the product link to posts.'),
  updates: z.string().max(UPDATES_CHAR_LIMIT).optional().describe('The product news lines, one per line, newest last.'),
};

const productPatchSchema = z.object({ id: z.uuid().describe('Product id from context_get.'), ...productFields }).strict();

/** A Context patch: any field that is sent is changed, and a field that is left out is not touched. */
export const contextPatchSchema = z.object({
  aboutYou: z.string().max(ABOUT_MAX_CHARS).optional().describe('About you, the profile text.'),
  about: z.string().max(ABOUT_MAX_CHARS).optional().describe('Alias of aboutYou.'),
  customRules: z.string().max(RULES_MAX_CHARS).nullable().optional().describe('Your rules for posts. An empty string or null clears them.'),
  rules: z.string().max(RULES_MAX_CHARS).nullable().optional().describe('Alias of customRules.'),
  styleAudience: z.string().max(STYLE_AUDIENCE_MAX_CHARS).optional().describe('Style Guide: audience.'),
  styleVocabulary: z.string().max(STYLE_VOCABULARY_MAX_CHARS).optional().describe('Style Guide: style and vocabulary.'),
  interests: labelsSchema.refine((labels) => labels.length <= MAX_INTERESTS, 'too_many')
    .optional().describe('Your interests: the full list, up to 6 labels from the Context list.'),
  creators: z.array(z.string().trim().regex(/^@?[A-Za-z0-9_]{1,15}$/, 'handle')).max(MAX_CREATORS).optional()
    .describe('Inspiration creators, by handle: the full list, up to 3.'),
  products: z.array(productPatchSchema).max(PRODUCT_LIMIT).optional().describe('Product changes, by product id.'),
}).strict();
export type ContextPatch = z.infer<typeof contextPatchSchema>;

/** The text a field is compared and stored as. Every read and every write goes through it, so both sides always agree. */
export function normalizeFieldValue(field: FieldName, raw: unknown): FieldValue {
  if (field === 'rules') {
    const text = typeof raw === 'string' ? raw.trim() : '';
    return text || null;
  }
  if (field === 'interests') return [...new Set(stringsOf(raw))];
  if (field === 'creators') return [...new Set(stringsOf(raw).map(normalizeHandle).filter(Boolean))];
  if (field === 'always_link') return raw === true;
  return typeof raw === 'string' ? raw.trim() : '';
}

export function normalizeHandle(handle: string): string {
  return handle.trim().replace(/^@/, '').toLowerCase();
}

function stringsOf(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

/** The changes a patch asks for, normalized, in a fixed order: Context fields first, then each product's fields. */
/**
 * Custom rules are a list: a proposal keeps every rule the Context has and appends the sentences it adds, so a rule is never lost
 * to a replacement. A cleared value (null or blank) stays a clear.
 */
export function mergeRules(current: FieldValue, proposed: FieldValue): FieldValue {
  const next = typeof proposed === 'string' ? proposed.trim() : '';
  if (!next) return proposed;
  const have = typeof current === 'string' ? current.trim() : '';
  if (!have) return next;
  const known = have.toLowerCase();
  const bare = (sentence: string) => sentence.toLowerCase().replace(/[.!?]+$/, '');
  const added = next.split(/(?<=[.!?])\s+|\n+/).map((sentence) => sentence.trim()).filter((sentence) => sentence && !known.includes(bare(sentence)));
  // The old rule ends its sentence and each new one starts its own line, so a rendered list never runs them together.
  const head = /[.!?]$/.test(have) ? have : `${have}.`;
  return added.length ? `${head}\n${added.join('\n')}` : have;
}

export function desiredChanges(patch: ContextPatch): FieldChange[] {
  const changes: FieldChange[] = [];
  const add = (field: FieldName, productId: string | null, raw: unknown) =>
    changes.push({ field, productId, value: normalizeFieldValue(field, raw) });
  // An alias is taken only when its name is absent, so null (clearing rules) counts as sent under either name.
  const about = patch.aboutYou === undefined ? patch.about : patch.aboutYou;
  const rules = patch.customRules === undefined ? patch.rules : patch.customRules;
  if (about !== undefined) add('about', null, about);
  if (rules !== undefined) add('rules', null, rules);
  if (patch.styleAudience !== undefined) add('style_audience', null, patch.styleAudience);
  if (patch.styleVocabulary !== undefined) add('style_vocabulary', null, patch.styleVocabulary);
  if (patch.interests !== undefined) add('interests', null, patch.interests);
  if (patch.creators !== undefined) add('creators', null, patch.creators);
  for (const product of patch.products ?? []) {
    if (product.description !== undefined) add('description', product.id, product.description);
    if (product.audience !== undefined) add('audience', product.id, product.audience);
    if (product.problem !== undefined) add('problem', product.id, product.problem);
    if (product.alwaysLink !== undefined) add('always_link', product.id, product.alwaysLink);
    if (product.updates !== undefined) add('updates', product.id, product.updates);
  }
  return changes;
}

/** Binds a preview to the value it saw: a sha256 prefix of the normalized value. */
export function digestOf(value: FieldValue): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
}

export function sameValue(a: FieldValue, b: FieldValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * One dated product news line, in the format the product's own updates use ("Nov 29 - text"). It is appended to the
 * updates; the caller checks the total length.
 */
export function updateLine(now: Date, text: string): string {
  const day = now.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${day} - ${text}`;
}

export function appendUpdate(current: string, line: string): string {
  return [current, line].filter(Boolean).join('\n');
}

export function isProductField(field: FieldName): field is ProductField {
  return (PRODUCT_FIELDS as readonly string[]).includes(field);
}
