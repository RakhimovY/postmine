import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';

import { roastBinaryValidResponse } from '@/lib/jev/fixtures/provider-responses';
import type { DecisionAnswer, DecisionProvider, DecisionRequest } from '@/lib/jev/provider';
import type { RoastBinaryVerdict } from '@/lib/jev/roast-binary-rubric';
import type { TypesafeAnswer } from '@/lib/jev/wire';
import { PUBLIC_AUDIT_PROVIDER } from '@/lib/post-audit/public-audit-reader';
import type {
  PublicAuditPost,
  PublicAuditProfile,
  PublicAuditSnapshot,
} from '@/lib/post-audit/public-audit-reader';
import { FIXTURES, REAL_PROFILE } from '@/lib/twitter-roast/fixtures';
import type { RoastMedia, RoastOutcome, RoastPost } from '@/lib/twitter-roast/types';

import { createAdminSupabase } from '@/lib/services/supabase';
import type { PostAuditDeps } from './deps';

const DEMO_AUTHOR_ID = 'demo-paper-moon';

function demoProfile(): PublicAuditProfile {
  return {
    id: DEMO_AUTHOR_ID,
    username: REAL_PROFILE.handle,
    name: REAL_PROFILE.name,
    avatarUrl: REAL_PROFILE.avatarUrl,
    coverUrl: REAL_PROFILE.coverUrl,
    bio: REAL_PROFILE.bio,
    location: 'Lantern Island',
    joinedAt: 'May 2025',
    verified: REAL_PROFILE.verified,
    followers: REAL_PROFILE.followers,
    following: REAL_PROFILE.following,
    tweets: 126,
    availability: 'available',
  };
}

function toPublicMedia(media: RoastMedia): PublicAuditPost['media'] {
  return media.kind === 'video'
    ? [{ type: 'video', url: null, previewImageUrl: media.previewSrc, altText: media.alt }]
    : [{ type: 'image', url: media.src, previewImageUrl: media.src, altText: media.alt }];
}

function toPublicPost(post: RoastPost): PublicAuditPost {
  return {
    id: post.id,
    authorId: DEMO_AUTHOR_ID,
    text: post.text,
    textComplete: true,
    createdAt: null,
    metrics: {
      views: post.views,
      likes: post.likes,
      replies: post.replies,
      saved: 0,
      reposts: post.reposts,
      quotes: 0,
    },
    media: post.media ? toPublicMedia(post.media) : [],
    quotedPostId: null,
    parentPostId: null,
    url: post.permalink,
  };
}

/**
 * The demo reader: the accepted fixture dataset as a PublicAuditSnapshot. `ok` with
 * stopCause 'target_reached' - the dataset IS the 40-post audit window; zero provider
 * calls and zero credits is the honest accounting of a fixture read.
 */
export function createDemoReader(): PostAuditDeps['reader'] {
  const demoPosts = FIXTURES.default.posts;
   
  return async function demoReader(): Promise<PublicAuditSnapshot> {
    return {
      ok: true,
      status: 'ok',
      stopCause: 'target_reached',
      profile: demoProfile(),
      posts: demoPosts.map(toPublicPost),
      failure: null,
      counters: { fetched: demoPosts.length, eligible: demoPosts.length, pages: 0, calls: 0 },
      estimatedCredits: 0,
      fetchedAt: new Date().toISOString(),
      provider: PUBLIC_AUDIT_PROVIDER,
    };
  };
}

 



function toDecisionAnswers(wire: Record<string, TypesafeAnswer>): Record<string, DecisionAnswer> {
  const answers: Record<string, DecisionAnswer> = {};
  for (const [id, answer] of Object.entries(wire)) {
    if (answer.type === 'noul') answers[id] = { type: 'noul', noul: answer.noul };
    else if (answer.type === 'choice') {
      answers[id] = { type: 'choice', choice: answer.choice, probabilities: answer.probabilities, confidence: answer.confidence };
    } else {
      answers[id] = { type: 'score', score: answer.score, legend: answer.legend, probabilities: answer.probabilities, confidence: answer.confidence };
    }
  }
  return answers;
}



const BINARY_BY_FIXTURE_OUTCOME: Record<RoastOutcome, RoastBinaryVerdict | null> = {
  slop: 'ai_slop',
  pass: 'not_ai_slop',
  mixed: 'not_ai_slop',
  context: 'not_ai_slop',
  error: null,
};

/**
 * Outcome lookup by EXACT post text: the evaluation state carries no post id (the
 * evaluator contract is identity-free against popularity bias) and fixture texts are
 * unique. Order-independent, so batches and resumes stay stable.
 */
const OUTCOME_BY_TEXT: Record<string, RoastOutcome> = Object.fromEntries(
  FIXTURES.default.posts.map((post) => [post.text, post.outcome]),
);

/** The mocked response's own usage, replayed so run-level token accounting works. */
const DEMO_EVALUATION_USAGE = { inputTokens: 296, outputTokens: 20, requests: 1, retries: 0 } as const;

export function createDemoDecisionProvider(): DecisionProvider {
  return {
    providerName: 'demo',
    modelVersion: 'jev-1.13.0',
    async evaluate(request: DecisionRequest) {
      const text = (request.state as { post?: { text?: unknown } } | null)?.post?.text;
      // Own-key check ONLY: the request text is untrusted state, never a prototype name.
      const outcome: RoastOutcome =
        typeof text === 'string' && Object.hasOwn(OUTCOME_BY_TEXT, text) ? OUTCOME_BY_TEXT[text] : 'pass';
      const verdict = BINARY_BY_FIXTURE_OUTCOME[outcome];
      if (verdict === null) {
        return {
          ok: false,
          kind: 'invalid_response',
          detail: 'demo fixture: provider failure is not a verdict',
          usage: { ...DEMO_EVALUATION_USAGE },
        };
      }
      return {
        ok: true,
        modelVersion: 'jev-1.13.0',
        answers: toDecisionAnswers(roastBinaryValidResponse(verdict).answers),
        usage: { ...DEMO_EVALUATION_USAGE },
      };
    },
  };
}

/** The full demo composition behind the gate when the live switch is off. */
export function createDemoPostAuditDeps(admin: SupabaseClient = createAdminSupabase()): PostAuditDeps {
  return {
    now: () => new Date(),
    admin,
    reader: createDemoReader(),
    provider: createDemoDecisionProvider(),
  };
}
