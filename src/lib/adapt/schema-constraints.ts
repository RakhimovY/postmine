import { createHash } from 'node:crypto';
import { zodSchema } from 'ai';
import type { z } from 'zod';

type JsonSchema = Record<string, unknown>;

/**
 * @ai-sdk/google 4.0.43 forwards exactly these JSON Schema fields in
 * node_modules/@ai-sdk/google/dist/index.js:321. Recheck this single version-coupled list whenever
 * the adapter is upgraded.
 */
export const GOOGLE_GENERATIVE_AI_FORWARDED_SCHEMA_FIELDS = [
  'type',
  'description',
  'required',
  'properties',
  'items',
  'allOf',
  'anyOf',
  'oneOf',
  'format',
  'const',
  'minLength',
  'enum',
] as const;

const FORWARDED_FIELDS = new Set<string>(GOOGLE_GENERATIVE_AI_FORWARDED_SCHEMA_FIELDS);



const NON_ACTIONABLE_DROPPED_FIELDS = new Set([
  '$comment',
  '$id',
  '$schema',
  'additionalProperties',
  'contentEncoding',
  'contentMediaType',
  'default',
  'deprecated',
  'examples',
  'readOnly',
  'title',
  'writeOnly',
]);

export interface SchemaConstraintWarning {
  schemaName: string;
  keyword: string;
  path: string;
}

export interface DerivedSchemaConstraints {
  schemaName: string;
  promptSuffix: string;
  warnings: SchemaConstraintWarning[];
  constraintCount: number;
}

interface RenderedConstraint {
  keyword: string;
  path: string;
  text: string;
}

type ConstraintRenderer = (value: unknown) => string | null;

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function countPhrase(prefix: string, value: unknown, singular: string, plural: string): string | null {
  const count = finiteNumber(value);
  if (count === null) return null;
  return `${prefix} ${count} ${count === 1 ? singular : plural}`;
}

const DROPPED_CONSTRAINT_RENDERERS: Readonly<Record<string, ConstraintRenderer>> = {
  maxLength: (value) => countPhrase('at most', value, 'character', 'characters'),
  maxItems: (value) => countPhrase('at most', value, 'item', 'items'),
  minItems: (value) => countPhrase('at least', value, 'item', 'items'),
  minimum: (value) => {
    const minimum = finiteNumber(value);
    return minimum === null ? null : `number at least ${minimum}`;
  },
  maximum: (value) => {
    const maximum = finiteNumber(value);
    return maximum === null ? null : `number at most ${maximum}`;
  },
  pattern: (value) =>
    typeof value === 'string' ? `must match regular expression ${JSON.stringify(value)}` : null,
};

const CONSTRAINT_RENDER_ORDER: Readonly<Record<string, number>> = {
  minItems: 0,
  maxItems: 1,
  minimum: 0,
  maximum: 1,
  maxLength: 0,
  pattern: 1,
};

function isJsonSchema(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function childPath(path: string, property: string): string {
  return path === '$' ? property : `${path}.${property}`;
}

function itemPath(path: string): string {
  return path === '$' ? '$[]' : `${path}[]`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (!isJsonSchema(value)) return JSON.stringify(value) ?? 'null';
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
    .join(',')}}`;
}

function safeNamePart(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
}

function deriveSchemaName(schema: JsonSchema): string {
  const hash = createHash('sha256').update(stableJson(schema)).digest('hex').slice(0, 10);
  const title = typeof schema.title === 'string' ? safeNamePart(schema.title) : '';
  const propertyHint = isJsonSchema(schema.properties)
    ? Object.keys(schema.properties)
        .slice(0, 3)
        .map(safeNamePart)
        .filter(Boolean)
        .join('_')
    : '';
  const hint = title || propertyHint || 'output';
  const prefix = 'schema_';
  const reserved = prefix.length + 1 + hash.length;
  return `${prefix}${hint.slice(0, 64 - reserved)}_${hash}`;
}

function uniqueWarnings(warnings: SchemaConstraintWarning[]): SchemaConstraintWarning[] {
  const seen = new Set<string>();
  return warnings.filter((warning) => {
    const key = `${warning.schemaName}\u0000${warning.keyword}\u0000${warning.path}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function traverseSchema(
  schema: JsonSchema,
  path: string,
  schemaName: string,
  rendered: RenderedConstraint[],
  warnings: SchemaConstraintWarning[],
): void {
  for (const keyword of Object.keys(schema).sort()) {
    if (FORWARDED_FIELDS.has(keyword) || NON_ACTIONABLE_DROPPED_FIELDS.has(keyword)) continue;

    const renderer = DROPPED_CONSTRAINT_RENDERERS[keyword];
    if (renderer) {
      const text = renderer(schema[keyword]);
      if (text === null) {
        warnings.push({ schemaName, keyword, path });
      } else {
        rendered.push({ keyword, path, text });
      }
      continue;
    }

    warnings.push({ schemaName, keyword, path });
  }

  if (isJsonSchema(schema.properties)) {
    for (const property of Object.keys(schema.properties).sort()) {
      const nested = schema.properties[property];
      if (isJsonSchema(nested)) {
        traverseSchema(nested, childPath(path, property), schemaName, rendered, warnings);
      }
    }
  }

  const items = schema.items;
  if (isJsonSchema(items)) {
    traverseSchema(items, itemPath(path), schemaName, rendered, warnings);
  } else if (Array.isArray(items)) {
    for (const nested of items) {
      if (isJsonSchema(nested)) {
        traverseSchema(nested, itemPath(path), schemaName, rendered, warnings);
      }
    }
  }

  for (const combinator of ['allOf', 'anyOf', 'oneOf'] as const) {
    const branches = schema[combinator];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (isJsonSchema(branch)) {
        traverseSchema(branch, path, schemaName, rendered, warnings);
      }
    }
  }
}

function renderPromptSuffix(constraints: RenderedConstraint[]): string {
  if (constraints.length === 0) return '';

  const byPath = new Map<string, string[]>();
  for (const constraint of constraints.sort(
    (left, right) =>
      left.path.localeCompare(right.path) ||
      (CONSTRAINT_RENDER_ORDER[left.keyword] ?? 99) -
        (CONSTRAINT_RENDER_ORDER[right.keyword] ?? 99) ||
      left.keyword.localeCompare(right.keyword),
  )) {
    const phrases = byPath.get(constraint.path) ?? [];
    phrases.push(constraint.text);
    byPath.set(constraint.path, phrases);
  }

  const lines = [...byPath.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([path, phrases]) => `- ${path}: ${phrases.join('; ')}.`);

  return [
    '',
    '',
    'MANDATORY JSON OUTPUT CONSTRAINTS (the response is rejected unless every rule holds):',
    ...lines,
  ].join('\n');
}

export function deriveSchemaConstraints<T>(schema: z.ZodType<T>): DerivedSchemaConstraints {
  const jsonSchema = zodSchema(schema).jsonSchema;
  if (!isJsonSchema(jsonSchema)) {
    throw new TypeError('AI SDK produced a non-object JSON Schema');
  }

  const schemaName = deriveSchemaName(jsonSchema);
  const rendered: RenderedConstraint[] = [];
  const warnings: SchemaConstraintWarning[] = [];
  traverseSchema(jsonSchema, '$', schemaName, rendered, warnings);

  return {
    schemaName,
    promptSuffix: renderPromptSuffix(rendered),
    warnings: uniqueWarnings(warnings),
    constraintCount: rendered.length,
  };
}
