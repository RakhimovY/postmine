import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { GET as contextRead } from '@/app/api/context/route';
import { GET as styleGuideRead, PATCH as styleGuideSave } from '@/app/api/context/style-guide/route';
import { PATCH as profileSave } from '@/app/api/projects/profile/route';
import { POST as interestsSave } from '@/app/api/context/interests/route';
import { POST as creatorsSave } from '@/app/api/context/creators/route';
import { POST as productCreate } from '@/app/api/products/route';
import { PATCH as productSave } from '@/app/api/products/[id]/route';
import { listRows, type ProductRow } from '@/lib/products/repo';
import { UPDATES_CHAR_LIMIT } from '@/lib/products/shared';
import { McpToolError } from './errors';
import {
  ALL_FIELDS, CONTEXT_FIELDS, CONTEXT_TOKEN_MAX_LENGTH, FIELD_NAMES, appendUpdate, contextPatchSchema, desiredChanges, digestOf,
  fieldOf, isProductField, mergeRules, nameOf, normalizeFieldValue, normalizeHandle, productFields, sameValue, updateLine,
  type ContextField, type FieldChange, type FieldName, type FieldValue,
} from './context-fields';
import { listContextHistory, readContextVersion, recordContextHistory, trimContextHistory, type HistorySource } from './context-history';
import { openFor, previewTool, sealFor } from './queue-tools';
import { route, type McpCall, type McpToolRegistration } from './tools';
import { writeTool } from './write-tools';




type ConfirmChange = { field: FieldName; productId: string | null; digest: string; value: FieldValue };

interface ContextBody {
  sections: {
    aboutYou: { text: string | null };
    customRules: string | null;
    interests: { selection: { labels: string[] } | null };
    creators: { id: string; handle: string }[];
  };
}
interface StyleBody { audience: string; styleVocabulary: string; audienceRev: number; styleVocabularyRev: number }

/** The stored values the change tools compare against, read fresh for each call. */
interface Current {
  raw: Record<ContextField, unknown>;
  creators: { id: string; handle: string }[];
  revs: { style_audience: number; style_vocabulary: number };
  products: Map<string, ProductRow>;
}

const PRODUCT_COLUMN = {
  description: 'description', audience: 'audience', problem: 'problem', always_link: 'always_link', updates: 'updates',
} as const;
const PRODUCT_BODY_KEY = { description: 'description', audience: 'audience', problem: 'problem', always_link: 'alwaysLink', updates: 'updates' } as const;
const STYLE_BODY_KEY = { style_audience: 'audience', style_vocabulary: 'styleVocabulary' } as const;

const contextBody = z.object({
  source: z.enum(['agent', 'restore']),
  changes: z.array(z.object({
    field: z.enum(ALL_FIELDS),
    productId: z.uuid().nullable(),
    digest: z.string().length(32),
    value: z.unknown(),
  }).strict()).min(1).max(40),
}).strict();

const notFoundProduct = () => new McpToolError('not_found', 'That product does not exist or is not yours.', 'Use a product id from PostMine Context, then retry.');
const changedSincePreview = (field?: FieldName) => new McpToolError('changed_since_preview', 'A field changed after the preview.',
  'Run the preview again, then confirm the new token.', field ? { field: nameOf(field) } : undefined);

async function readCurrent(call: McpCall): Promise<Current> {
  const [context, style, rows] = await Promise.all([
    route(call, contextRead, '/api/context') as Promise<ContextBody>,
    route(call, styleGuideRead, '/api/context/style-guide') as Promise<StyleBody>,
    listRows(call.projectId, true),
  ]);
  const { sections } = context;
  return {
    raw: {
      about: sections.aboutYou.text,
      rules: sections.customRules,
      style_audience: style.audience,
      style_vocabulary: style.styleVocabulary,
      interests: sections.interests.selection?.labels ?? [],
      creators: sections.creators.map((creator) => creator.handle),
    },
    creators: sections.creators,
    revs: { style_audience: style.audienceRev, style_vocabulary: style.styleVocabularyRev },
    products: new Map(rows.map((row) => [row.id, row])),
  };
}

/** The normalized value a field holds now. A product that is not the owner's is not found. */
function valueOf(current: Current, field: FieldName, productId: string | null): FieldValue {
  if (productId === null) {
    if (isProductField(field)) throw new McpToolError('invalid_arguments', 'That field belongs to a product.', 'Pass a product_id with it.');
    return normalizeFieldValue(field, current.raw[field as ContextField]);
  }
  const row = current.products.get(productId);
  if (!row || !isProductField(field)) throw notFoundProduct();
  return normalizeFieldValue(field, row[PRODUCT_COLUMN[field]]);
}

/** The desired changes that differ from what is stored now, with the value each one replaces. */
function changesAgainst(current: Current, desired: FieldChange[]): (FieldChange & { before: FieldValue })[] {
  return desired.flatMap((change) => {
    const before = valueOf(current, change.field, change.productId);
    return sameValue(before, change.value) ? [] : [{ ...change, before }];
  });
}

/** Seals the changes into a token and returns what the user reads: each field before and after. Nothing is written. */
async function previewChanges(call: McpCall, desired: FieldChange[], source: HistorySource, keepRules = false) {
  const current = await readCurrent(call);
  // A chat or agent proposal for the rules is merged with the rules the Context has (a restore is exact, so it does not merge).
  const proposed = keepRules ? desired.map((change) => (change.field === 'rules' ? { ...change, value: mergeRules(valueOf(current, 'rules', null), change.value) } : change)) : desired;
  const changes = changesAgainst(current, proposed);
  if (changes.length === 0) return { changes: [], token: null, expiresAt: null };
  const sealed = sealFor(call, 'context', {
    source,
    changes: changes.map((change) => ({
      field: change.field, productId: change.productId, digest: digestOf(change.before), value: change.value,
    })),
  });
  return {
    changes: changes.map((change) => ({ field: nameOf(change.field), product_id: change.productId, before: change.before, after: change.value })),
    token: sealed.token,
    expiresAt: sealed.expiresAt,
  };
}

/**
 * One save per area of the app's Context, through its own routes. Each step carries the changes it saves, so the history row
 * for a change is written only after that change's save succeeded.
 */
interface SaveStep { changes: ConfirmChange[]; run: () => Promise<void> }

function savesFor(call: McpCall, current: Current, changes: ConfirmChange[]): SaveStep[] {
  const { projectId } = call;
  const steps: SaveStep[] = [];
  const contextOf = (...fields: FieldName[]) => changes.filter((change) => change.productId === null && fields.includes(change.field));

  const profile = contextOf('about', 'rules');
  if (profile.length > 0) {
    steps.push({ changes: profile, run: async () => {
      const body: Record<string, unknown> = { projectId };
      for (const change of profile) body[change.field === 'about' ? 'aboutMe' : 'customRules'] = change.value;
      await route(call, profileSave, '/api/projects/profile', {}, { method: 'PATCH', body });
    } });
  }

  const style = contextOf('style_audience', 'style_vocabulary');
  if (style.length > 0) {
    steps.push({ changes: style, run: async () => {
      const edits: Record<string, { value: FieldValue; baseRev: number }> = {};
      for (const change of style) {
        const field = change.field as keyof typeof STYLE_BODY_KEY;
        edits[STYLE_BODY_KEY[field]] = { value: change.value, baseRev: current.revs[field] };
      }
      const saved = await route(call, styleGuideSave, '/api/context/style-guide', {}, {
        method: 'PATCH', body: { projectId, edits, writer: randomUUID(), seq: 1 },
      }) as { results: { accepted: boolean }[] };
      if (saved.results.some((result) => !result.accepted)) throw changedSincePreview();
    } });
  }

  const interests = contextOf('interests');
  if (interests.length > 0) {
    steps.push({ changes: interests, run: async () => {
      const saved = await route(call, interestsSave, '/api/context/interests', {}, {
        method: 'POST', body: { projectId, action: 'save', labels: interests[0]!.value },
      }) as { result: string };
      if (saved.result !== 'saved') throw new McpToolError('unavailable', 'PostMine could not save your interests.', 'Try again in a minute.');
    } });
  }

  const creators = contextOf('creators');
  if (creators.length > 0) {
    steps.push({ changes: creators, run: async () => {
      const wanted = creators[0]!.value as string[];
      for (const creator of current.creators) {
        if (!wanted.includes(normalizeHandle(creator.handle))) {
          await route(call, creatorsSave, '/api/context/creators', {}, { method: 'POST', body: { projectId, remove: creator.id } });
        }
      }
      const have = current.creators.map((creator) => normalizeHandle(creator.handle));
      for (const handle of wanted.filter((item) => !have.includes(item))) {
        await route(call, creatorsSave, '/api/context/creators', {}, { method: 'POST', body: { projectId, add: handle } });
      }
    } });
  }

  const productIds = [...new Set(changes.flatMap((change) => (change.productId === null ? [] : [change.productId])))];
  for (const productId of productIds) {
    const productChanges = changes.filter((change) => change.productId === productId);
    steps.push({ changes: productChanges, run: async () => {
      const body: Record<string, unknown> = {};
      for (const change of productChanges) body[PRODUCT_BODY_KEY[change.field as keyof typeof PRODUCT_BODY_KEY]] = change.value;
      await route(call, (request) => productSave(request, { params: Promise.resolve({ id: productId }) }),
        `/api/products/${productId}`, {}, { method: 'PATCH', body });
    } });
  }
  return steps;
}

function historyFor(call: McpCall, productId: string | null, field: FieldName, value: FieldValue, source: HistorySource) {
  return {
    userId: call.userId, projectId: call.projectId, keyId: call.keyId,
    entityKind: productId === null ? 'context' as const : 'product' as const,
    entityId: productId ?? call.projectId, field, value, source,
  };
}

/** The Context change tools: preview, confirm, restore, the product tools, and the version history read. */
export function mcpContextTools(call: McpCall): McpToolRegistration[] {
  return [
    previewTool(call, 'context_preview', 'Preview a change to your Context. Fields, as context_get names them: aboutYou, customRules, styleAudience, styleVocabulary, interests, creators, and products (by product id: description, audience, problem, alwaysLink, updates). about and rules are aliases of aboutYou and customRules. Send only the fields to change. Returns each field before and after and a token valid for 10 minutes. Nothing changes until context_confirm.',
      { changes: contextPatchSchema },
      ({ changes }) => previewChanges(call, desiredChanges(changes), 'agent', true)),

    writeTool(call, 'context_confirm', 'Apply the change that a context_preview, product_update or context_restore token listed. Every field is checked against the preview first: if one changed meanwhile, nothing is applied. The previous value of each field is kept in the version history. A token confirms once: a repeat returns the first answer and changes nothing.',
      { token: z.string().min(1).max(CONTEXT_TOKEN_MAX_LENGTH).describe('The token from the preview.') },
      async ({ token }) => {
        const body = openFor(call, token, 'context', contextBody);
        const changes = body.changes as ConfirmChange[];
        const current = await readCurrent(call);
        const stale = changes.find((change) => digestOf(valueOf(current, change.field, change.productId)) !== change.digest);
        if (stale) throw changedSincePreview(stale.field);
        // A value that already reads as the new one is not a change: no save and no history row.
        const pending = changes.filter((change) => !sameValue(valueOf(current, change.field, change.productId), change.value));
        // Per area: the previous values are stored first (an error there changes nothing), then the save runs, then the trim.
        for (const step of savesFor(call, current, pending)) {
          const writes = step.changes.map((change) => historyFor(call, change.productId, change.field,
            valueOf(current, change.field, change.productId), body.source));
          await recordContextHistory(writes);
          await step.run();
          await trimContextHistory(writes);
        }
        return {
          response: { changed: pending.map((change) => ({ field: nameOf(change.field), product_id: change.productId })) },
          targetIds: [...new Set(pending.map((change) => change.productId ?? call.projectId))],
        };
      },
      () => [],
      true),

    previewTool(call, 'product_update', 'Change one product: description, audience, problem, always-link or updates. Returns each field before and after and a token valid for 10 minutes. Nothing changes until context_confirm.',
      { product_id: z.uuid().describe('Product id from context_get.'), ...productFields },
      ({ product_id, ...fields }) => previewChanges(call, desiredChanges({ products: [{ id: product_id, ...fields }] }), 'agent')),

    writeTool(call, 'product_create', 'Add a product from its website address, as adding a product in PostMine Context does. PostMine reads the site in the background. Creating overwrites nothing, so there is no version history for a new product.',
      { url: z.string().min(1).max(2048).describe('The product website address, such as https://example.com.') },
      async ({ url }) => {
        const created = await route(call, productCreate, '/api/products', { project: call.projectId }, {
          method: 'POST', body: { url },
        }) as { product: { id: string } };
        return { response: created, targetIds: [created.product.id] };
      }),

    writeTool(call, 'product_add_update', 'Add one dated news line to a product, for example "Nov 29 - shipped dark mode". It is appended to the product updates in one step, with no confirm. The previous updates stay in the version history.',
      { product_id: z.uuid().describe('Product id from context_get.'), text: z.string().trim().min(1).max(500).describe('The news, in one line.') },
      async ({ product_id, text }) => {
        const current = await readCurrent(call);
        const row = current.products.get(product_id);
        if (!row) throw notFoundProduct();
        const previous = normalizeFieldValue('updates', row.updates) as string;
        const updates = appendUpdate(previous, updateLine(new Date(), text.replace(/\s+/g, ' ')));
        if (Array.from(updates).length > UPDATES_CHAR_LIMIT) {
          throw new McpToolError('invalid_arguments', 'The product updates are full.', 'Shorten the updates with product_update, then retry.');
        }
        const write = historyFor(call, product_id, 'updates', previous, 'agent');
        await recordContextHistory([write]);
        await route(call, (request) => productSave(request, { params: Promise.resolve({ id: product_id }) }),
          `/api/products/${product_id}`, {}, { method: 'PATCH', body: { updates } });
        await trimContextHistory([write]);
        return { response: { product_id, updates }, targetIds: [product_id] };
      },
      ({ product_id }) => [product_id]),

    previewTool(call, 'context_restore', 'Preview putting back an earlier value from context_history. Returns the field before and after and a token valid for 10 minutes. Nothing changes until context_confirm.',
      { version_id: z.uuid().describe('Version id from context_history.') },
      async ({ version_id }) => {
        const version = await readContextVersion({ userId: call.userId, projectId: call.projectId, versionId: version_id });
        if (!version) throw new McpToolError('not_found', 'That version does not exist or is not yours.', 'Check the version id from context_history, then retry.');
        const productId = version.entityKind === 'product' ? version.entityId : null;
        return previewChanges(call, [{ field: version.field, productId, value: normalizeFieldValue(version.field, version.value) }], 'restore');
      }),

    {
      name: 'context_history',
      kind: 'read',
      description: 'The last 5 previous values of one Context field, or of one product field when product_id is given, with the time and source of each change. Pass a version_id to context_restore to put one back.',
      input: {
        field: z.enum(FIELD_NAMES).describe('Context field: aboutYou, customRules, styleAudience, styleVocabulary, interests or creators. Product field: description, audience, problem, alwaysLink or updates, with product_id. The names context_get returns.'),
        product_id: z.uuid().optional().describe('Product id, for a product field.'),
      },
      handler: async (raw) => {
        const args = z.object({ field: z.enum(FIELD_NAMES), product_id: z.uuid().optional() }).parse(raw);
        const field = fieldOf(args.field);
        const productId = args.product_id ?? null;
        if ((productId !== null) !== isProductField(field)) {
          throw new McpToolError('invalid_arguments', productId ? 'That field is not a product field.' : 'That field needs a product_id.',
            `Context fields: ${CONTEXT_FIELDS.map(nameOf).join(', ')}. Product fields take a product_id.`);
        }
        const versions = await listContextHistory({
          userId: call.userId, projectId: call.projectId,
          entityKind: productId === null ? 'context' : 'product', entityId: productId ?? call.projectId, field,
        });
        return {
          field: nameOf(field),
          product_id: productId,
          versions: versions.map((version) => ({ version_id: version.id, value: version.value, changed_at: version.createdAt, source: version.source })),
        };
      },
    },
  ];
}
