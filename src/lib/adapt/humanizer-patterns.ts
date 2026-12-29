/**
 * The humanizer patterns DETOX_BLOCK does not carry. Source: blader/humanizer, the
 * pattern list built on Wikipedia's "Signs of AI writing" (MIT). Only the patterns that DETOX_BLOCK does not already
 * state are here: "not X but Y", staccato fragments, wrap-up endings, long dashes and banned words live in DETOX_BLOCK.
 * ASCII only, so this file needs no non-ASCII exception in the English audit.
 */
import { DETOX_BLOCK } from './detox';

export const HUMANIZER_PATTERNS_BLOCK = `## HUMANIZER PATTERNS (mandatory additions to the DE-AI rules)

- Start with the substance. Cut previews like "Ready for the twist?" and instructions to the reader like "Read that twice."
- Make a concrete observation. Skip grand maxims and formulaic analogies such as "Patience is the currency of progress." Drop stock insight phrases such as "the hard part is", "the real work" or "the gap between".
- Answer objections only when someone raised them. Leave out invented alternatives and defensive setups like "Before anyone accuses me of..."
- Express a genuine reservation once. Trim "might perhaps be able to" to "might".
- Give the result its actual weight. A second order tells us nothing about a company's destiny.
- Remove loose connections and trailing interpretations like "..., proving the team's dedication" unless the source makes that point.
- Cut promotional adjectives and pitches such as "unmissable" or "the ultimate upgrade".
- Cite a study, expert or publication only when the author or source identifies it. Avoid anonymous consensus and lists of media names offered as proof.
- Use plain verbs for identity and possession: "The plan comes equipped with two limits" becomes "The plan has two limits."
- Cut assistant pleasantries, automatic acknowledgments and invitations to continue, such as "Happy to explain!" or "Want a longer version?"
- Omit guesses and caveats about unavailable information. Keep uncertainty only when the author means to discuss it.
- In replies, give the answer first. Skip the recap of the post and explanations of facts the reader already knows.
- Drop opening endorsements and compliments like "Exactly my view" or "Brilliant take."
- When an example establishes the point, end there. Delete the recap that follows it.
- State a claim in one pass. Avoid a clipped denial followed by a correction, such as "The issue was never price. It was timing." The same contrast as a tail is banned in every form: do not close a thought with "X, not Y", "X rather than Y" or "X instead of Y" as a punch line. State the one thing that is true and stop. A real correction of something the source says may stay.
- Preserve distinctive phrasing, cadence and habits documented in the Style Guide or writing samples. Editing out stock language should leave the author's voice intact. When rewriting the author's own text, keep its numbers, names, dates, degree of certainty ("might" stays "might", a plan stays a plan), slang and fragments, unless the directive asks to change them.`;

/** The one humanizer instruction every generation surface states: the DE-AI rules, then the patterns. */
export const HUMANIZER_BLOCK = `${DETOX_BLOCK}\n\n${HUMANIZER_PATTERNS_BLOCK}`;
