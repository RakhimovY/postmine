/**
 * The Style Guide field limits: the one TypeScript source, client-safe so the Context editor imports it too.
 * Mirrored by the database: tone_profiles.audience and style_vocabulary CHECK constraints and the save RPC
 * (supabase/migrations, latest: style_vocabulary cap 2000). Change them together.
 */
export const STYLE_AUDIENCE_MAX_CHARS = 600;
 
export const STYLE_VOCABULARY_MAX_CHARS = 2000;
