


export interface AiTellTerm {
  /** Exactly as the generator prompt lists it. */
  readonly prompt: string;
  /** The term as a reason names it. */
  readonly label: string;
  /** Finds the term in a text (global flag), or null when the lint cannot judge it. */
  readonly pattern: RegExp | null;
}

/** Letters on either side end a match: `\b` is ASCII-only, so it would split accented letters. */
function phrase(source: string, inflection = ''): RegExp {
  const body = source
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/'/g, "['\u2019]")
    .replace(/ /g, '\\s+');
  return new RegExp(`(?<!\\p{L})${body}${inflection}(?!\\p{L})`, 'giu');
}

function term(prompt: string, label: string, pattern: RegExp | null): AiTellTerm {
  return { prompt, label, pattern };
}

/** A verb form after a subject, modal or "to" ("it highlights", "to underscore") or after a copula ("is underscoring"): nouns stay unflagged. */
function verbForm(stem: string, suffix: string): RegExp {
  return new RegExp(`(?<!\\p{L})(?:(?:to|we|you|they|it|i|will|can|must|should|would|also|just|then|not|and|or)\\s+(?:(?:also|just|then|not)\\s+)?${stem}${suffix}|(?:is|are|was|were|be|been|being)\\s+${stem}(?:ing|ed))(?!\\p{L})`, 'giu');
}

/** "BANNED EN WORDS / PHRASES", in prompt order. */
export const BANNED_EN_TERMS: readonly AiTellTerm[] = [
  term('delve', 'delve', phrase('delv', '(?:e|es|ed|ing)')),
  term('tapestry', 'tapestry', phrase('tapestr', '(?:y|ies)')),
  term('landscape (in the figurative sense)', 'landscape', null),
  term('leverage (as a verb)', 'leverage', /(?<!\p{L})(?:leverag(?:ed|ing)|to\s+leverage)(?!\p{L})/giu),
  term('seamless', 'seamless', phrase('seamless', '(?:ly)?')),
  term('robust', 'robust', phrase('robust')),
  term('foster', 'foster', phrase('foster', '(?:s|ed|ing)?')),
  term('embark', 'embark', phrase('embark', '(?:s|ed|ing)?')),
  term('journey (in the figurative sense)', 'journey', null),
  term('realm', 'realm', phrase('realm', 's?')),
  term('testament', 'testament', phrase('testament')),
  term('pivotal', 'pivotal', phrase('pivotal')),
  term('game-changer', 'game-changer', /(?<!\p{L})game[- ]changers?(?!\p{L})/giu),
  term('unlock', 'unlock', phrase('unlock', '(?:s|ed|ing)?')),
  term('elevate', 'elevate', phrase('elevat', '(?:e|es|ed|ing)')),
  term('synergy', 'synergy', phrase('synerg', '(?:y|ies)')),
  term('"process optimization"', 'process optimization', /(?<!\p{L})process\s+optimi[sz]ation(?!\p{L})/giu),
  term('"It\'s important to note"', "It's important to note", phrase("it's important to note")),
  term('"In today\'s fast-paced world"', "In today's fast-paced world", /(?<!\p{L})in\s+today['\u2019]s\s+fast[- ]paced\s+world(?!\p{L})/giu),
  term('"Let\'s dive in"', "Let's dive in", phrase("let's dive in")),
  term('"In the world of"', 'In the world of', phrase('in the world of')),
  term('"at the end of the day"', 'at the end of the day', phrase('at the end of the day')),
  term('"take it to the next level"', 'take it to the next level', /(?<!\p{L})take\s+\p{L}+\s+to\s+the\s+next\s+level(?!\p{L})/giu),
  term('the X equivalent of', 'the X equivalent of', /(?<!\p{L})(?:the|a|an)\s+[\p{L}-]+(?:\s+[\p{L}-]+)?\s+equivalent\s+of(?!\p{L})/giu),
  term('intensifier + abstract adjective (e.g. "painfully clear")', 'intensifier + adjective', /(?<!\p{L})(?:painfully|incredibly|insanely|ridiculously|brutally)\s+(?:[\p{L}-]+\s+)?(?:clear|simple|obvious|easy|hard|real|good|useful|valuable)(?!\p{L})/giu),
  term('"even if you can\'t"', "even if you can't", /(?<!\p{L})even\s+if\s+(?:you|we|they|it|I)\s+(?:can['\u2019]t|cannot|don['\u2019]t|won['\u2019]t|couldn['\u2019]t)(?!\p{L})/giu),
  term('actually', 'actually', phrase('actually')),
  term('align with', 'align with', phrase('align with')),
  term('bolstered', 'bolstered', phrase('bolster', '(?:s|ed|ing)?')),
  term('comprehensive', 'comprehensive', phrase('comprehensive', '(?:ly)?')),
  term('crucial', 'crucial', phrase('crucial')),
  term('cutting-edge', 'cutting-edge', /(?<!\p{L})cutting[- ]edge(?!\p{L})/giu),
  term('deep dive', 'deep dive', phrase('deep dive')),
  term('empower', 'empower', phrase('empower', '(?:s|ed|ing|ment)?')),
  term('enduring', 'enduring', phrase('enduring')),
  term('enhance', 'enhance', phrase('enhanc', '(?:e|es|ed|ing|ement|ements)')),
  term('garner', 'garner', phrase('garner', '(?:s|ed|ing)?')),
  term('gate (figurative)', 'gate', /(?<!\p{L})(?:gat(?:ed|ing)|gates?\s+(?:the|access|content|features?|users?|growth|them|it|this|off|out))(?!\p{L})/giu),
  term('highlight (verb)', 'highlight', verbForm('highlight', '(?:s|ed|ing)?')),
  term('holistic', 'holistic', phrase('holistic', '(?:ally)?')),
  term('innovative', 'innovative', phrase('innovative', '(?:ly)?')),
  term('interplay', 'interplay', phrase('interplay')),
  term('intricate', 'intricate', phrase('intricate', 's?')),
  term('key (adjective)', 'key', /(?<=(?:^|[.!?]\s+|\b(?:is|are|was|were|be|been|the|a|an|your|our|my|these|those|all|some|and|or|but)\s+))key(?=\s+\p{L})(?!\s+(?:to|of|in|on|for|with|from|at|and|or|board|card|press|note|word)(?!\p{L}))/giu),
  term('meticulous', 'meticulous', phrase('meticulous', '(?:ly)?')),
  term('paradigm', 'paradigm', phrase('paradigm', 's?')),
  term('quietly', 'quietly', phrase('quietly')),
  term('showcase', 'showcase', phrase('showcas', '(?:e|es|ed|ing)')),
  term('streamline', 'streamline', phrase('streamlin', '(?:e|es|ed|ing)')),
  term('transformative', 'transformative', phrase('transformative', '(?:ly)?')),
  term('underscore (verb)', 'underscore', verbForm('underscor', '(?:e|es|ed|ing)')),
  term('utilize', 'utilize', phrase('utiliz', '(?:e|es|ed|ing|ation|ations)')),
  term('valuable', 'valuable', phrase('valuable')),
  term('vibrant', 'vibrant', phrase('vibrant')),
];

/** Agreement openers: a reply that starts by agreeing with the target. Each matches only at the start of the text. */
export const AGREEMENT_OPENER_TERMS: readonly AiTellTerm[] = [
  term('"True."', 'True.', /^\s*True\.(?=\s|$)/u),
  term('"Absolutely."', 'Absolutely.', /^\s*Absolutely\.(?=\s|$)/u),
  term('"Exactly."', 'Exactly.', /^\s*Exactly\.(?=\s|$)/u),
  term('"Agreed."', 'Agreed.', /^\s*Agreed\.(?=\s|$)/u),
];

/** The discourse connectors the generator avoids ("BANNED CONNECTORS / OPENERS"). */
export const BANNED_CONNECTOR_TERMS: readonly AiTellTerm[] = [
  term('"moreover"', 'moreover', phrase('moreover')),
  term('"furthermore"', 'furthermore', phrase('furthermore')),
  term('"additionally"', 'additionally', phrase('additionally')),
  term('"consequently"', 'consequently', phrase('consequently')),
];

/** Hedging topic-setters that say nothing. */
export const HEDGING_OPENER_TERMS: readonly AiTellTerm[] = [
  term('"It is important to note"', 'It is important to note', phrase('it is important to note')),
  term('"In today\'s ... landscape"', "In today's ... landscape", /(?<!\p{L})in\s+today['\u2019]s(?:\s+[\p{L}-]+){1,3}\s+landscape(?!\p{L})/giu),
  term('"As we navigate"', 'As we navigate', phrase('as we navigate')),
  term('"When it comes to"', 'When it comes to', phrase('when it comes to')),
];

/** Tidy "beautiful" wrap-up endings. */
export const WRAP_UP_TERMS: readonly AiTellTerm[] = [
  term('"In conclusion"', 'In conclusion', phrase('in conclusion')),
  term('"To sum up"', 'To sum up', phrase('to sum up')),
  term('"follow for more"', 'follow for more', phrase('follow for more')),
];

/** A term list as the prompt writes it: comma-separated, in table order. */
export function promptList(terms: readonly AiTellTerm[]): string {
  return terms.map((entry) => entry.prompt).join(', ');
}

// --- structural tells (lint only; the prompt describes them in prose) ---

/** A long dash (U+2014, U+2013) or a doubled hyphen standing in for one. */
export const LONG_DASH_PATTERN = /[\u2014\u2013]|(?<!-)--(?!-)/gu;

/** "It's not about X, it's about Y" and its siblings. */
export const CONTRAST_PATTERN =
  /(?<!\p{L})(?:(?:it['\u2019]?s|this\s+is|that['\u2019]?s|it\s+is)\s+not|isn['\u2019]t)\s+[^.!?\n]{1,60}?[,;.]\s*(?:it['\u2019]?s|this\s+is|it\s+is|but)(?!\p{L})/giu;

/** "Not X. Not Y." staccato fragments. */
export const STACCATO_PATTERN = /(?<!\p{L})Not\s+[^.!?\n]{1,40}\.\s+Not\s+[^.!?\n]{1,40}\./gu;

/** Over-balanced "not only ... but also". */
export const NOT_ONLY_PATTERN = /(?<!\p{L})not\s+only(?!\p{L})[^.!?\n]{1,120}?(?<!\p{L})but\s+also(?!\p{L})/giu;

/** Every rule the lint scores, with its weight and the reason it names. */
export const AI_TELL_RULES = {
  bannedPhrase: { weight: 1.5, reason: (label: string) => `Stock AI phrase "${label}"` },
  hedgingOpener: { weight: 1.5, reason: (label: string) => `Empty topic-setter "${label}"` },
  wrapUp: { weight: 1.5, reason: (label: string) => `Tidy wrap-up "${label}"` },
  connector: { weight: 1, reason: (label: string) => `Formal connector "${label}"` },
  agreementOpener: { weight: 1, reason: (label: string) => `Agreement opener "${label}"` },
  contrast: { weight: 2, reason: () => '"Not X, it\'s Y" contrast' },
  staccato: { weight: 2, reason: () => 'Staccato "Not X. Not Y." fragments' },
  notOnly: { weight: 1, reason: () => '"Not only X but also Y" construction' },
  longDashes: { weight: 1, reason: () => 'Repeated long dashes' },
  repeatedOpener: { weight: 1, reason: () => 'Back-to-back sentences open with the same word' },
  flatRhythm: { weight: 1, reason: () => 'Every sentence has the same length' },
} as const;

export type AiTellRuleId = keyof typeof AI_TELL_RULES;
