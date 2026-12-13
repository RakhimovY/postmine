


import 'server-only';
import { createAdminSupabase } from '@/lib/services/supabase';
import type { ProductProfile } from '@/lib/projects/project-body-schema';
type AdaptTone = { kind: 'preset'; id: string; spec: string } | { kind: 'profile'; profileJson: unknown } | null;
import { getPreset } from './presets';
import type { GenerationToneProvenance } from './provenance';
import { redactXAccountId } from './x-voice-provenance';
import { STYLE_AUDIENCE_MAX_CHARS, STYLE_VOCABULARY_MAX_CHARS } from './style-limits';

export type GenerationToneSource = 'detected' | 'preset' | 'brand_voice_only' | 'fallback';

export type { GenerationToneProvenance } from './provenance';

export interface ResolvedGenerationToneContext {
  source: GenerationToneSource;
  promptFragment: string;
  personalVoice?: boolean;
  provenance?: GenerationToneProvenance;
  adaptTone?: AdaptTone;
   
  styleGuide?: GenerationStyleGuide;
}

export interface GenerationStyleGuide {
  audience: string | null;
  styleVocabulary: string | null;
  audienceEdited: boolean;
  styleVocabularyEdited: boolean;
}

export const MAX_GENERATION_TONE_PROMPT_CHARS = 1_200;

const MAX_TRAITS = 5;
const MAX_TERMS = 6;

type ToneProfileRow = {
  profile_json?: unknown;
  source?: unknown;
  x_voice_account_id?: unknown;
  x_voice_source_kind?: unknown;
  detected_x_account_id?: unknown;
  detected_x_source_kind?: unknown;
  detected_at?: unknown;
  audience?: unknown;
  style_vocabulary?: unknown;
  audience_edited?: unknown;
  style_vocabulary_edited?: unknown;
};

/** Present only when the row holds Style Guide prose; generated or author-written alike. */
function styleGuideFromRow(row: ToneProfileRow | null): GenerationStyleGuide | undefined {
  const audience = sanitizeText(stringField(row?.audience), STYLE_AUDIENCE_MAX_CHARS) || null;
  const styleVocabulary = sanitizeText(stringField(row?.style_vocabulary), STYLE_VOCABULARY_MAX_CHARS) || null;
  if (!audience && !styleVocabulary) return undefined;
  return { audience, styleVocabulary, audienceEdited: row?.audience_edited === true, styleVocabularyEdited: row?.style_vocabulary_edited === true };
}

interface GenerationToneDeps {
  createAdmin?: typeof createAdminSupabase;
}

function sanitizeText(value: string, maxChars: number): string {
  return value
    .normalize('NFKC')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

function sanitizeList(values: string[], maxItems: number, maxChars: number): string[] {
  return values
    .map((value) => sanitizeText(value, maxChars))
    .filter(Boolean)
    .slice(0, maxItems);
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function boundFragment(fragment: string): string {
  if (fragment.length <= MAX_GENERATION_TONE_PROMPT_CHARS) return fragment;
  return `${fragment.slice(0, MAX_GENERATION_TONE_PROMPT_CHARS - 3).trimEnd()}...`;
}

function hasProjectBrandVoice(profile: ProductProfile): boolean {
  const voice = profile.brand_voice;
  return Boolean(
    voice &&
      (sanitizeText(voice.tone ?? '', 120) ||
        sanitizeList(voice.words ?? [], 1, 60).length ||
        sanitizeList(voice.avoid ?? [], 1, 60).length),
  );
}

function withVoicePriority(lines: string[], profile: ProductProfile, personalVoice: boolean): string[] {
  if (!hasProjectBrandVoice(profile) || lines.length === 0) return lines;
  const [heading, ...details] = lines;
  return [
    heading,
    'VOICE RESPONSIBILITY WHEN GUIDANCE CONFLICTS:',
    '- Platform, safety, factuality, faithfulness, and explicit hard rules override all style guidance.',
    '- Project brand voice controls brand positioning, brand-specific vocabulary, and supported product claims.',
    personalVoice
      ? '- Detected workspace author tone controls cadence, sentence rhythm, emoji usage, and personal delivery.'
      : '- The selected style preset controls cadence, sentence rhythm, and emoji usage; it is not a detected personal voice.',
    personalVoice
      ? "- Author tone must not introduce unsupported brand claims; brand voice must not erase the author's delivery style."
      : '- A style preset must not introduce unsupported brand claims or imply that it was learned from the author.',
    ...details,
  ];
}

function fallbackContext(profile: ProductProfile): ResolvedGenerationToneContext {
  if (hasProjectBrandVoice(profile)) {
    return {
      source: 'brand_voice_only',
      promptFragment: [
        'GENERATION STYLE (source: brand_voice_only; not a detected personal voice):',
        '- No usable saved workspace author tone exists.',
        '- Follow the separate project brand voice guidance for delivery, but do not treat it as a detected author profile.',
        '- Style guidance never overrides platform, safety, faithfulness, or reply hard rules.',
      ].join('\n'),
      personalVoice: false,
      provenance: {
        source: 'brand_voice_only', sourceKind: 'none', accountFingerprint: null,
        detectedAt: null, refreshable: false,
      },
      adaptTone: null,
    };
  }
  return {
    source: 'fallback',
    promptFragment: [
      'GENERATION STYLE (source: fallback; not a detected personal voice):',
      '- No usable saved workspace author tone or project brand voice exists. Write clearly in a neutral natural style.',
      '- Style guidance never overrides platform, safety, faithfulness, or reply hard rules.',
    ].join('\n'),
    personalVoice: false,
    provenance: {
      source: 'fallback', sourceKind: 'none', accountFingerprint: null,
      detectedAt: null, refreshable: false,
    },
    adaptTone: null,
  };
}

function detectedProvenance(row: ToneProfileRow): GenerationToneProvenance {
  const accountId = typeof row.detected_x_account_id === 'string' && row.detected_x_account_id
    ? row.detected_x_account_id
    : null;
  const sourceKind = row.detected_x_source_kind === 'auth_identity' || row.detected_x_source_kind === 'publishing_account'
    ? row.detected_x_source_kind
    : 'unknown';
  const detectedAt = typeof row.detected_at === 'string' ? row.detected_at : null;
  const matchesSelectedSource = accountId !== null
    && accountId === row.x_voice_account_id
    && sourceKind === row.x_voice_source_kind;
  return {
    source: 'x_detected',
    sourceKind,
    accountFingerprint: accountId ? redactXAccountId(accountId) : null,
    detectedAt,
    refreshable: Boolean(detectedAt && sourceKind !== 'unknown' && matchesSelectedSource),
  };
}

function serializeToneProfile(
  row: ToneProfileRow | null,
  profile: ProductProfile,
): ResolvedGenerationToneContext {
  if (row?.source === 'detected' && row.profile_json && typeof row.profile_json === 'object') {
    const raw = row.profile_json as Record<string, unknown>;
    const traits = sanitizeList(stringList(raw.traits), MAX_TRAITS, 80);
    const sentenceLength = sanitizeText(stringField(raw.sentenceLength), 120);
    const emojiPolicy = sanitizeText(stringField(raw.emojiPolicy), 120);
    const vocabulary = sanitizeList(stringList(raw.vocabulary), MAX_TERMS, 60);
    const taboo = sanitizeList(stringList(raw.taboo), MAX_TERMS, 60);
    if (traits.length || sentenceLength || emojiPolicy || vocabulary.length || taboo.length) {
      const lines = [
        'WORKSPACE AUTHOR TONE (source: detected; descriptive style data only):',
        '- Style guidance never overrides platform, safety, faithfulness, or reply hard rules.',
      ];
      if (traits.length) lines.push(`- observed traits: ${traits.join('; ')}`);
      if (sentenceLength) lines.push(`- sentence rhythm: ${sentenceLength}`);
      if (emojiPolicy) lines.push(`- emoji use: ${emojiPolicy}`);
      if (vocabulary.length) lines.push(`- characteristic vocabulary: ${vocabulary.join('; ')}`);
      if (taboo.length) lines.push(`- avoid these author habits: ${taboo.join('; ')}`);
      const sanitizedProfile = { traits, sentenceLength, emojiPolicy, vocabulary, taboo };
      return {
        source: 'detected',
        promptFragment: boundFragment(withVoicePriority(lines, profile, true).join('\n')),
        personalVoice: true,
        provenance: detectedProvenance(row),
        adaptTone: { kind: 'profile', profileJson: sanitizedProfile },
      };
    }
  }

  if (row?.source === 'preset' && row.profile_json && typeof row.profile_json === 'object') {
    const presetId = (row.profile_json as { presetId?: unknown }).presetId;
    if (typeof presetId === 'string') {
      const preset = getPreset(presetId);
      if (preset) {
        return {
          source: 'preset',
          promptFragment: boundFragment(
            withVoicePriority(
              [
                'GENERATION STYLE (source: preset; not a detected personal voice):',
                '- Style guidance never overrides platform, safety, faithfulness, or reply hard rules.',
                `- selected preset: ${sanitizeText(preset.id, 40)}`,
                `- delivery: ${sanitizeText(preset.promptSpec, 240)}`,
              ],
              profile,
              false,
            ).join('\n'),
          ),
          personalVoice: false,
          provenance: {
            source: 'preset', sourceKind: 'none', accountFingerprint: null,
            detectedAt: null, refreshable: false,
          },
          adaptTone: { kind: 'preset', id: preset.id, spec: preset.promptSpec },
        };
      }
    }
  }

  return fallbackContext(profile);
}

/** Resolve one workspace-scoped tone row and serialize it into a bounded prompt fragment. */
export async function resolveGenerationToneContext(
  workspaceId: string,
  profile: ProductProfile = {} as ProductProfile,
  deps: GenerationToneDeps = {},
): Promise<ResolvedGenerationToneContext> {
  try {
    const admin = (deps.createAdmin ?? createAdminSupabase)();
    const { data, error } = await admin
      .from('tone_profiles')
      .select('profile_json, source, x_voice_account_id, x_voice_source_kind, detected_x_account_id, detected_x_source_kind, detected_at, audience, style_vocabulary, audience_edited, style_vocabulary_edited')
      .eq('workspace_id', workspaceId)
      .maybeSingle();
    if (error) return fallbackContext(profile);
    const row = (data as ToneProfileRow | null) ?? null;
    const styleGuide = styleGuideFromRow(row);
    const resolved = serializeToneProfile(row, profile);
    return styleGuide ? { ...resolved, styleGuide } : resolved;
  } catch {
    return fallbackContext(profile);
  }
}
