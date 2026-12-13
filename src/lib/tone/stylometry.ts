

import { codepointLength } from '@/lib/text/codepoint-length';

/** Stopwords dropped from the recurring-word list. Kept short on purpose: a word list is a signal, not a dictionary. */
const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'your', 'yours', 'with', 'this', 'that', 'from', 'have', 'has',
  'had', 'was', 'were', 'will', 'would', 'can', 'could', 'should', 'they', 'them', 'their', 'there', 'here', 'what',
  'when', 'where', 'which', 'who', 'why', 'how', 'all', 'any', 'out', 'about', 'just', 'like', 'into', 'over', 'than',
  'then', 'also', 'its', 'it\'s', 'i\'m', 'i\'ve', 'i\'ll', 'i\'d', 'don\'t', 'doesn\'t', 'isn\'t', 'aren\'t', 'can\'t',
  'won\'t', 'that\'s', 'what\'s', 'there\'s', 'let\'s', 'you\'re', 'they\'re', 'we\'re', 'one', 'get', 'got', 'more',
  'some', 'much', 'very', 'make', 'made', 'does', 'did', 'been', 'being', 'each', 'only', 'own', 'same', 'such',
  'too', 'his', 'her', 'hers', 'our', 'ours', 'you\'ve', 'you\'ll', 'you\'d', 'who\'s', 'my', 'me', 'we', 'us',
  'a', 'an', 'of', 'to', 'in', 'on', 'at', 'by', 'or', 'as', 'if', 'is', 'be', 'do', 'so', 'no', 'yes', 'up', 'it',
]);

/** Words that signal hype (the founder's voice either uses these or does not). Matched as whole words, lowercase. */
export const HYPE_TERMS = [
  'amazing', 'incredible', 'insane', 'massive', 'huge', 'unreal', 'crushing', 'game-changer', 'game changer',
  'mind-blowing', 'mind blowing', 'epic', 'wild', 'awesome', 'fire', 'killer', 'love this', 'let\'s go', 'lfg',
  'banger', 'goated', 'nailed it', 'super', 'absolutely', 'truly', 'best',
] as const;

/** Words that signal hedging. Matched as whole words or phrases, lowercase. */
export const HEDGE_TERMS = [
  'maybe', 'perhaps', 'might', 'probably', 'possibly', 'seems', 'seem', 'i think', 'i guess', 'not sure',
  'kinda', 'sort of', 'somewhat', 'could be', 'i feel', 'in my opinion', 'imo', 'arguably',
] as const;

const URL_PATTERN = /https?:\/\/\S+|www\.\S+/gi;
const LEADING_MENTIONS = /^(?:@\w+[\s,:]*)+/;
const EMOJI_PATTERN = /\p{Extended_Pictographic}/gu;
const CONTRACTION_PATTERN = /\b(?:\w+n't|\w+'re|i'm|\w+'ll|\w+'ve|\w+'d|let's|it's|that's|what's|there's|here's|he's|she's|who's)\b/gi;
const SECOND_PERSON_PATTERN = /\b(?:you|your|yours|you're|you've|you'll|u|ur)\b/gi;
const HASHTAG_PRESENT = /#[\p{L}\p{N}_]/u;
const WORD_PATTERN = /[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)*/gu;

/** Strip what is not the author's voice: URLs and the leading @mentions of a reply. Curly apostrophes become straight. */
export function prepareStyleText(text: string): string {
  return text
    .replace(URL_PATTERN, ' ')
    .replace(/\u2019/g, '\'')
    .trim()
    .replace(LEADING_MENTIONS, '')
    .trim();
}

function countMatches(text: string, pattern: RegExp): number {
  return Array.from(text.matchAll(pattern)).length;
}

/** Whole-word or phrase hits of each term; returns the count and up to `limit` distinct matched terms. */
function termHits(text: string, terms: readonly string[], limit: number): { count: number; examples: string[] } {
  const lower = text.toLowerCase();
  let count = 0;
  const examples: string[] = [];
  for (const term of terms) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hits = countMatches(lower, new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'gu'));
    if (hits > 0) {
      count += hits;
      if (examples.length < limit) examples.push(term);
    }
  }
  return { count, examples };
}

/** Sentences: text split at . ! ? (runs of them) or at a line break; empty pieces dropped. */
export function splitSentences(text: string): string[] {
  return text.split(/[.!?]+\s+|[.!?]+$|\n+/u).map((piece) => piece.trim()).filter((piece) => piece.length > 0);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** A share in [0, 1], rounded to four places so the same input always prints the same number. */
const share = (part: number, whole: number): number => (whole === 0 ? 0 : Math.round((part / whole) * 10000) / 10000);

export type StyleStats = {
  /** Texts measured after `prepareStyleText`, empty ones excluded. */
  postCount: number;
  lowercaseStartRate: number;
  questionRate: number;
  exclamationRate: number;
  secondPersonRate: number;
  contractionRate: number;
  contractionExamples: string[];
  emojiRate: number;
  topEmojis: { emoji: string; count: number }[];
  hypeRate: number;
  hypeExamples: string[];
  hedgeRate: number;
  hedgeExamples: string[];
  emDashRate: number;
  colonRate: number;
  arrowRate: number;
  hashtagRate: number;
  averageSentenceWords: number;
  shortSentenceShare: number;
  medianLengthChars: number;
  lineBreakRate: number;
  topOpeners: { word: string; count: number }[];
  recurringWords: { word: string; posts: number }[];
};

/**
 * The measurements of one cohort. Deterministic: the same texts in any order give the same stats
 * (top lists are sorted by count, then alphabetically).
 */
export function computeStyleStats(texts: readonly string[], options: { examples?: number } = {}): StyleStats {
  const examples = options.examples ?? 3;
  const cleaned = texts.map(prepareStyleText).filter((text) => text.length > 0);
  const n = cleaned.length;

  let lowercaseStart = 0;
  let questions = 0;
  let exclamations = 0;
  let secondPerson = 0;
  let contractionPosts = 0;
  const contractionSeen = new Set<string>();
  let emojiPosts = 0;
  const emojiCounts = new Map<string, number>();
  let hypePosts = 0;
  const hypeSeen = new Set<string>();
  let hedgePosts = 0;
  const hedgeSeen = new Set<string>();
  let emDashPosts = 0;
  let colonPosts = 0;
  let arrowPosts = 0;
  let hashtagPosts = 0;
  let lineBreakPosts = 0;
  const lengths: number[] = [];
  const sentenceWordCounts: number[] = [];
  const openerCounts = new Map<string, number>();
  const wordPosts = new Map<string, number>();

  for (const text of cleaned) {
    const firstLetter = text.match(/\p{L}/u)?.[0];
    if (firstLetter !== undefined && firstLetter === firstLetter.toLowerCase() && firstLetter !== firstLetter.toUpperCase()) lowercaseStart += 1;
    if (text.includes('?')) questions += 1;
    if (text.includes('!')) exclamations += 1;
    if (countMatches(text, SECOND_PERSON_PATTERN) > 0) secondPerson += 1;

    const contractions = Array.from(text.matchAll(CONTRACTION_PATTERN)).map((match) => match[0].toLowerCase());
    if (contractions.length > 0) {
      contractionPosts += 1;
      for (const word of contractions) contractionSeen.add(word);
    }

    const emojis = Array.from(text.matchAll(EMOJI_PATTERN), (match) => match[0]);
    if (emojis.length > 0) emojiPosts += 1;
    for (const emoji of emojis) emojiCounts.set(emoji, (emojiCounts.get(emoji) ?? 0) + 1);

    const hype = termHits(text, HYPE_TERMS, examples);
    if (hype.count > 0) hypePosts += 1;
    for (const term of hype.examples) hypeSeen.add(term);
    const hedge = termHits(text, HEDGE_TERMS, examples);
    if (hedge.count > 0) hedgePosts += 1;
    for (const term of hedge.examples) hedgeSeen.add(term);

    if (/[\u2014\u2013]/.test(text)) emDashPosts += 1;
    if (text.includes(':')) colonPosts += 1;
    if (/->|=>|\u2192/.test(text)) arrowPosts += 1;
    if (HASHTAG_PRESENT.test(text)) hashtagPosts += 1;
    if (text.includes('\n')) lineBreakPosts += 1;

    lengths.push(text.length);
    for (const sentence of splitSentences(text)) {
      sentenceWordCounts.push((sentence.match(WORD_PATTERN) ?? []).length);
    }

    const words = (text.toLowerCase().match(WORD_PATTERN) ?? []);
    const opener = words[0];
    if (opener !== undefined) openerCounts.set(opener, (openerCounts.get(opener) ?? 0) + 1);
    const distinct = new Set(words.filter((word) => word.length >= 3 && !STOPWORDS.has(word)));
    for (const word of distinct) wordPosts.set(word, (wordPosts.get(word) ?? 0) + 1);
  }

  const sentenceTotal = sentenceWordCounts.length;
  const byCountThenAlpha = <T extends { count?: number; posts?: number }>(key: 'count' | 'posts', word: (item: T) => string) =>
    (a: T, b: T) => ((b[key] ?? 0) - (a[key] ?? 0)) || word(a).localeCompare(word(b));

  const topEmojis = Array.from(emojiCounts, ([emoji, count]) => ({ emoji, count }))
    .sort(byCountThenAlpha<{ emoji: string; count: number }>('count', (item) => item.emoji)).slice(0, 5);
  const topOpeners = Array.from(openerCounts, ([word, count]) => ({ word, count }))
    .sort(byCountThenAlpha<{ word: string; count: number }>('count', (item) => item.word)).slice(0, 5);
  const recurringWords = Array.from(wordPosts, ([word, posts]) => ({ word, posts }))
    .filter((item) => item.posts >= 3)
    .sort(byCountThenAlpha<{ word: string; posts: number }>('posts', (item) => item.word)).slice(0, 10);

  return {
    postCount: n,
    lowercaseStartRate: share(lowercaseStart, n),
    questionRate: share(questions, n),
    exclamationRate: share(exclamations, n),
    secondPersonRate: share(secondPerson, n),
    contractionRate: share(contractionPosts, n),
    contractionExamples: Array.from(contractionSeen).sort().slice(0, examples),
    emojiRate: share(emojiPosts, n),
    topEmojis,
    hypeRate: share(hypePosts, n),
    hypeExamples: Array.from(hypeSeen).sort().slice(0, examples),
    hedgeRate: share(hedgePosts, n),
    hedgeExamples: Array.from(hedgeSeen).sort().slice(0, examples),
    emDashRate: share(emDashPosts, n),
    colonRate: share(colonPosts, n),
    arrowRate: share(arrowPosts, n),
    hashtagRate: share(hashtagPosts, n),
    averageSentenceWords: sentenceTotal === 0 ? 0 : Math.round((sentenceWordCounts.reduce((sum, count) => sum + count, 0) / sentenceTotal) * 10) / 10,
    shortSentenceShare: share(sentenceWordCounts.filter((count) => count < 8).length, sentenceTotal),
    medianLengthChars: median(lengths),
    lineBreakRate: share(lineBreakPosts, n),
    topOpeners,
    recurringWords,
  };
}

const percent = (value: number): string => `${Math.round(value * 100)}%`;

/**
 * The numeric paragraph, rendered by code from the measured stats. Every number in it comes from
 * `stats`; the LLM is told to write the prose around it and never to add or change a figure.
 */
export function renderStyleStatsParagraph(stats: StyleStats, cohort: 'posts' | 'replies'): string {
  if (stats.postCount === 0) return `No ${cohort} to measure yet.`;
  const label = cohort === 'posts' ? 'posts' : 'replies';
  const parts: string[] = [
    `Measured in ${stats.postCount} ${label}:`,
    `${percent(stats.lowercaseStartRate)} start lowercase,`,
    `${percent(stats.questionRate)} ask a question,`,
    `${percent(stats.exclamationRate)} use an exclamation mark,`,
    `${percent(stats.secondPersonRate)} speak to "you",`,
    `${percent(stats.contractionRate)} use contractions,`,
    `${percent(stats.emojiRate)} use emoji,`,
    `${percent(stats.emDashRate)} use a long dash,`,
    `${percent(stats.colonRate)} use a colon,`,
    `${percent(stats.hashtagRate)} use hashtags.`,
    `Sentences average ${stats.averageSentenceWords} words, ${percent(stats.shortSentenceShare)} under 8 words; median length ${stats.medianLengthChars} characters; ${percent(stats.lineBreakRate)} break lines.`,
  ];
  if (stats.topEmojis.length > 0) parts.push(`Most used emoji: ${stats.topEmojis.map((item) => item.emoji).join(' ')}.`);
  if (stats.contractionExamples.length > 0) parts.push(`Contractions seen: ${stats.contractionExamples.join(', ')}.`);
  if (stats.hypeExamples.length > 0) parts.push(`Hype words used: ${stats.hypeExamples.join(', ')}.`);
  if (stats.hedgeExamples.length > 0) parts.push(`Hedges used: ${stats.hedgeExamples.join(', ')}.`);
  if (stats.topOpeners.length > 0) parts.push(`Common openers: ${stats.topOpeners.map((item) => item.word).join(', ')}.`);
  if (stats.recurringWords.length > 0) parts.push(`Recurring words: ${stats.recurringWords.map((item) => item.word).join(', ')}.`);
  return parts.join(' ');
}

/**
 * One code-rendered paragraph per cohort that has measurable text: the author's own posts and their replies, kept apart.
 * An empty cohort contributes nothing (no "No posts to measure" line in the Style Guide).
 */
export function measuredStyleParagraphs(posts: readonly string[], replies: readonly string[]): string[] {
  const paragraphs: string[] = [];
  const postStats = computeStyleStats(posts);
  if (postStats.postCount > 0) paragraphs.push(renderStyleStatsParagraph(postStats, 'posts'));
  const replyStats = computeStyleStats(replies);
  if (replyStats.postCount > 0) paragraphs.push(renderStyleStatsParagraph(replyStats, 'replies'));
  return paragraphs;
}

/**
 * The stored Style & Vocabulary prose: the model's prose first, then the measured paragraphs, within `cap` code points.
 * The prose gives way, never the figures: each paragraph is kept whole in order if it fits the room left, a paragraph that
 * cannot fit whole is dropped (the others still go in), and the prose is cut to the room the kept paragraphs leave.
 */
export function composeStyleVocabulary(prose: string | null, paragraphs: readonly string[], cap: number): string | null {
  const kept: string[] = [];
  let used = 0;
  for (const paragraph of paragraphs) {
    const length = codepointLength(paragraph);
    const next = kept.length === 0 ? length : used + 1 + length;
    if (next <= cap) {
      kept.push(paragraph);
      used = next;
    }
  }
  const block = kept.join('\n');
  const headroom = block ? cap - codepointLength(block) - 2 : cap;
  const clampedProse = headroom > 0
    ? Array.from((prose ?? '').trim()).slice(0, headroom).join('').trim()
    : '';
  return [clampedProse, block].filter(Boolean).join('\n\n') || null;
}
