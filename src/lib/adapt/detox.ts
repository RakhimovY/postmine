


import {
  AGREEMENT_OPENER_TERMS,
  BANNED_CONNECTOR_TERMS,
  BANNED_EN_TERMS,
  HEDGING_OPENER_TERMS,
  WRAP_UP_TERMS,
  promptList,
} from './ai-tells';

export const DETOX_BLOCK = `## DE-AI RULES (mandatory, override tone and style if they conflict)

These are the tells that make text read as machine-written. Avoid all of them.

PUNCTUATION AND TYPOGRAPHY:
- Do not use a long dash of any kind, in any language: no em-dash (the U+2014 character), no en-dash (the U+2013 character), and no doubled hyphen standing in for a dash (two hyphen characters in a row). Where you would reach for one, write the thought without it: end the sentence with a period and start a new one, join a phrase with a comma, or rephrase. For example write "X. This is Y" or "X, which is Y", never the long-dash form. Keep the sentence grammatical: do NOT drop in a comma where two complete clauses meet (that is a comma-splice), and do NOT just delete the dash and run the two clauses together with no punctuation. Use a period there.
- The ordinary keyboard hyphen is fine and should stay: keep it in compound words and names (refresh-token, cross-post, long-form). The ban is only on the LONG dash and the doubled hyphen, not on a normal hyphen.
- Do not overuse parentheses for asides; a plain sentence usually reads better.
- Use straight quotes and apostrophes, never curly or "smart" quote characters.
- At most one colon per paragraph, at most one semicolon in the whole post, and at most one exclamation mark in the whole post. No "..." as decorative thoughtfulness.
- Match the user's punctuation energy.

BANNED EN WORDS / PHRASES (do not use):
${promptList(BANNED_EN_TERMS)}.

BANNED CONNECTORS / OPENERS:
- Do not stack discourse connectors. Avoid ${promptList(BANNED_CONNECTOR_TERMS)}; prefer "but", "and", "so", or no connector. At most one connector per paragraph.
- No hedging topic-setters that say nothing: ${promptList(HEDGING_OPENER_TERMS)}. Start with a concrete noun or action instead.
- Do not open a reply with an agreement word (${promptList(AGREEMENT_OPENER_TERMS)}).
- Do not start two sentences in a row with the same word. Do not reuse "Another ..." as a paragraph opener more than once.

BANNED STRUCTURES:
- Staccato fragment chains ("Not X. Not Y. Just Z.").
- Rhetorical contrast ("It's not about X, it's about Y").
- Throat-clearing openers (restating the question or topic before answering).
- Forced rule-of-three lists and over-balanced "not only ... but also" / "both ... and" constructions (use each correlative at most once).
- A topic sentence on every paragraph that announces what the paragraph is about.
- Do not manufacture rhetorical questions as a stylistic tic, and do not end most paragraphs with a question you invented. This bans AI-style rhetorical-question SPAM ONLY. It does NOT apply to a genuine question that is in the source: if the source asks something, keep it as a real question ending in "?".
- A rigid thesis / argument / conclusion shape, a conclusion that restates the opening, and tidy "beautiful" wrap-up endings (${promptList(WRAP_UP_TERMS)}).

RHYTHM (burstiness):
- Vary sentence length hard. Use a short sentence only when it carries a new fact; never open a reply with a one-word agreement. Do not let several sentences land at the same length. Prefer concrete nouns over abstractions, and do not reuse the same noun or adjective more than twice.

NATURALNESS:
- Avoid flawless, over-smooth grammar. Conversational imperfections are allowed: incomplete sentences, a dropped subject.
- Use an ellipsis only at a genuine break in thought, never as decorative "thoughtfulness".`;
