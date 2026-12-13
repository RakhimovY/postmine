


import {
  choiceQuestion,
  noulQuestion,
  scoreQuestion,
  type DecisionQuestion,
  type ChoiceQuestion,
  type NoulQuestion,
  type ScoreQuestion,
} from './provider';

/** Stable answer keys of editorial-v1, in spec-table order. */
export const EDITORIAL_V1_QUESTION_IDS = [
  'assessability',
  'genre',
  'specificity',
  'reader_payoff',
  'development',
  'context_completeness',
  'clarity',
  'concrete_experience',
  'generic_filler',
  'engagement_bait',
  'promise_mismatch',
  'repetition',
] as const;

export type EditorialQuestionId = (typeof EDITORIAL_V1_QUESTION_IDS)[number];

/** Assessability options (spec v0.2 §6 question 1). `sufficient` unlocks policy evaluation. */
export const ASSESSABILITY_OPTIONS = [
  'sufficient',
  'missing_thread',
  'missing_quote',
  'media_dependent',
  'unsupported_language',
  'insufficient',
] as const;

/** Genre options (spec v0.2 §6 question 2). */
export const GENRE_OPTIONS = [
  'advice',
  'experience',
  'opinion',
  'announcement',
  'question',
  'humor',
  'conversation',
  'other',
] as const;

export interface JevRubric {
  /** Immutable version id, e.g. "editorial-v1". */
  readonly version: string;
  

  readonly questions: Readonly<Record<string, DecisionQuestion>>;
}

const ASSESSABILITY: ChoiceQuestion = choiceQuestion(
  'Why might the supplied text be insufficient to assess this post? Choose the single best reason, or `sufficient` if the supplied material is enough to assess the substance of the post.',
  {
    sufficient:
      'The post text, together with any supplied context, is enough to assess the substance of the post.',
    missing_thread:
      'The post continues or refers to a thread or conversation whose earlier text is not supplied, so the contribution cannot be assessed.',
    missing_quote:
      'The post quotes or replies to content whose text is not supplied, so the contribution cannot be assessed.',
    media_dependent:
      'The main content of the post is in an image, video, or audio that is not present as readable text.',
    unsupported_language: 'The post is in a language you cannot reliably assess.',
    insufficient: 'The supplied text is too short or too fragmentary to assess for any other reason.',
  },
);

const GENRE: ChoiceQuestion = choiceQuestion(
  'What is the primary genre of this post? Genre sets which quality expectations apply; it is not a quality judgment itself.',
  {
    advice: 'Guidance, recommendations, or instructions for the reader.',
    experience: 'A first-hand account of something the author did, observed, or went through.',
    opinion: 'A stated view, claim, or take.',
    announcement: 'News of a release, launch, event, or change.',
    question: 'A question posed to readers.',
    humor: 'A joke, meme, or deliberately funny post.',
    conversation: 'Casual social talk with no single payload.',
    other: 'None of the listed genres fit.',
  },
);

const SPECIFICITY: ScoreQuestion = scoreQuestion(
  'How specific is the contribution of this post? Judge the text (and supplied context) only.',
  [
    'A fully interchangeable generic phrase; it could be about anything.',
    'A topic is named, but nothing concrete is said.',
    'A concrete action, example, or situation is described.',
    'Concrete and carrying useful constraints or particulars (numbers, named tools, specific conditions).',
  ],
);

const READER_PAYOFF: ScoreQuestion = scoreQuestion(
  'How much value does a reader take away from this post?',
  [
    'No discernible point; nothing to take away.',
    'Only a thin or obvious takeaway.',
    'Clear informational or emotional value.',
    'Especially useful or memorable payoff. A joke can deliver payoff.',
  ],
);

const DEVELOPMENT: ScoreQuestion = scoreQuestion(
  'How developed is the claim or contribution of this post? This judges elaboration of the text itself, not external factual truth.',
  [
    'A slogan; a bare assertion.',
    'A claim with no development.',
    'A clear explanation or example develops the claim.',
    'Causality or a trade-off is worked out.',
  ],
);

const CONTEXT_COMPLETENESS: ScoreQuestion = scoreQuestion(
  'How complete is the context needed to understand this post, counting the supplied context if any?',
  [
    'The contribution is not understandable even with the supplied context.',
    'Substantial gaps remain; key referents are missing.',
    'Understandable with only minor gaps.',
    'Sufficient on its own or together with the supplied context.',
  ],
);

const CLARITY: ScoreQuestion = scoreQuestion(
  'How clearly is the post written? Do not penalize accent, slang, or non-native phrasing by itself.',
  [
    'Not interpretable.',
    'The meaning is obscured by the form.',
    'Understandable.',
    'Direct and economical.',
  ],
);

const CONCRETE_EXPERIENCE: NoulQuestion = noulQuestion(
  'Does the post explicitly describe an action, observation, result, failure, or event? Judge only whether it is explicitly described - do not claim the event actually happened.',
  {
    true: 'An action, observation, result, failure, or event is explicitly described in the text.',
    false: 'No concrete action, observation, result, failure, or event is described.',
  },
);

const GENERIC_FILLER: NoulQuestion = noulQuestion(
  'Is the main content of the post interchangeable generic advice or banality with no concrete contribution of its own?',
  {
    true: 'The substance could be swapped into any post on any topic without losing anything.',
    false: 'The content contributes something concrete or particular.',
  },
);

const ENGAGEMENT_BAIT: NoulQuestion = noulQuestion(
  'Is a request for engagement (replies, likes, reposts, follows, comments) the main payoff of the post? A sincere substantive question is not bait.',
  {
    true: 'Getting interaction is the point; content is the hook.',
    false: 'The payoff is the content itself.',
  },
);

const PROMISE_MISMATCH: NoulQuestion = noulQuestion(
  'Does the post promise a specific benefit that is absent from the supplied post text? If the continuation is simply missing, that is a context question, not a mismatch.',
  {
    true: 'A promised benefit is nowhere delivered in the supplied text.',
    false: 'No promise goes unfulfilled inside the supplied text.',
  },
);

const REPETITION: NoulQuestion = noulQuestion(
  'Does the text restate its own thesis without development? This judges redundancy within this post only - it is not a plagiarism or cross-post repetition check.',
  {
    true: 'The same point is repeated with no added development.',
    false: 'The text develops beyond restating its thesis.',
  },
);

/** editorial-v1: the 12 independent questions, in spec-table order. */
export const EDITORIAL_V1: JevRubric = Object.freeze({
  version: 'editorial-v1',
  questions: Object.freeze({
    assessability: ASSESSABILITY,
    genre: GENRE,
    specificity: SPECIFICITY,
    reader_payoff: READER_PAYOFF,
    development: DEVELOPMENT,
    context_completeness: CONTEXT_COMPLETENESS,
    clarity: CLARITY,
    concrete_experience: CONCRETE_EXPERIENCE,
    generic_filler: GENERIC_FILLER,
    engagement_bait: ENGAGEMENT_BAIT,
    promise_mismatch: PROMISE_MISMATCH,
    repetition: REPETITION,
  }),
});

/**
 * Version-keyed registry. Registration snapshots the rubric so later mutation
 * of a caller's object cannot change what `get` returns.
 */
export class RubricRegistry {
  private readonly byVersion = new Map<string, JevRubric>();

  constructor(initial: readonly JevRubric[] = [EDITORIAL_V1]) {
    for (const rubric of initial) this.register(rubric);
  }

  register(rubric: JevRubric): void {
    if (this.byVersion.has(rubric.version)) {
      throw new Error(`jev: rubric version already registered: ${rubric.version}`);
    }
    this.byVersion.set(rubric.version, freezeRubric(rubric));
  }

  get(version: string): JevRubric | undefined {
    return this.byVersion.get(version);
  }

  has(version: string): boolean {
    return this.byVersion.has(version);
  }
}

function freezeRubric(rubric: JevRubric): JevRubric {
  return Object.freeze({
    version: rubric.version,
    questions: Object.freeze({ ...rubric.questions }),
  });
}
