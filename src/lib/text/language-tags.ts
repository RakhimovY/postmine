export const SUPPORTED_LANGUAGE_IDENTITIES = [
  { artifactLanguage: 'en', iso6393: 'eng' },
] as const;

export type SupportedLanguageTag = (typeof SUPPORTED_LANGUAGE_IDENTITIES)[number]['artifactLanguage'];
export const SUPPORTED_LANGUAGE_TAGS = ['en'] as const satisfies readonly SupportedLanguageTag[];
