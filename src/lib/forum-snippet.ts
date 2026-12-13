import { decodeHtmlEntities } from './services/html-text';

const REDDIT_SEARCH_ATTRIBUTION_TAIL = /\s+submitted by\s+(?:\/u\/|u\/)[^\s]+[\s\S]*$/i;

function tidyForumWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Search-result snippets can arrive as already-escaped text (`I&#39;ve`) or double-escaped text
 * (`I&amp;#39;ve`) and Google/Serper can append Reddit metadata (`submitted by /u/...`). Normalize
 * those transport artifacts before the text is persisted or displayed; keep real paragraph breaks.
 */
export function normalizeForumSnippetText(input: string): string {
  return tidyForumWhitespace(decodeHtmlEntities(input).replace(REDDIT_SEARCH_ATTRIBUTION_TAIL, ''));
}
