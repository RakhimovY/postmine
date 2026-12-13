/**
 * tone/presets.ts
 *
 * The 8 fixed tone-of-voice presets (spec section 1 and 6). The first 7 are ported
 * VERBATIM from mockup/assets/tone-data.js (ids, English names + descriptions);
 * the 8th, 'contrarian', is new with binding copy defined in Task 18.
 *
 * 'mine' (My tone) is NOT a preset here: it is the tone_profiles-driven special
 * case (source='detected' or source='preset'), rendered separately by the
 * composer. See tone/detect.ts.
 *
 * Each preset carries a promptSpec string that the adapt prompt consumes as the
 * tone descriptor (AdaptTone { kind: 'preset', id, spec }). promptSpec is the EN
 * description verbatim, so the model receives the same instruction the user saw
 * when they picked the preset.
 */

export interface TonePresetCopy {
  name: string;
  desc: string;
}

export interface TonePreset {
  id: string;
  en: TonePresetCopy;
  /** Tone descriptor fed to the adapt prompt (EN desc verbatim). */
  promptSpec: string;
}

export const TONE_PRESETS: TonePreset[] = [
  {
    id: 'buildpublic',
    en: { name: 'Building in public', desc: 'candid progress notes, numbers, no hype' },
    promptSpec: 'candid progress notes, numbers, no hype',
  },
  {
    id: 'expert',
    en: { name: 'Expert', desc: 'calm, precise, no emoji' },
    promptSpec: 'calm, precise, no emoji',
  },
  {
    id: 'casual',
    en: { name: 'Casual friend', desc: 'warm, contractions, light emoji' },
    promptSpec: 'warm, contractions, light emoji',
  },
  {
    id: 'hype',
    en: { name: 'Hype launch', desc: 'high energy, short punches' },
    promptSpec: 'high energy, short punches',
  },
  {
    id: 'minimal',
    en: { name: 'Minimalist', desc: 'fewest words that work' },
    promptSpec: 'fewest words that work',
  },
  {
    id: 'story',
    en: { name: 'Storyteller', desc: 'scene first, lesson second' },
    promptSpec: 'scene first, lesson second',
  },
  {
    id: 'educator',
    en: { name: 'Educator', desc: 'step by step, examples' },
    promptSpec: 'step by step, examples',
  },
  {
    id: 'contrarian',
    en: {
      name: 'Contrarian',
      desc: 'Challenges the common take. Leads with the unpopular opinion, backs it with specifics, never hedges.',
    },
    promptSpec:
      'Challenges the common take. Leads with the unpopular opinion, backs it with specifics, never hedges.',
  },
];

/** Lookup a preset by id. Returns undefined when the id is not a known preset. */
export function getPreset(id: string): TonePreset | undefined {
  return TONE_PRESETS.find((p) => p.id === id);
}
