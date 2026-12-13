/**
 * The one global budget of a model prompt built from the owner's own text (Style Guide and About You). It bounds the
 * COMPLETE effective prompt, schema suffix included; no per-cohort partition exists.
 */
export const MAX_TONE_INPUT_BYTES = 64_000;
