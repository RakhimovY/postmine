import type { FixtureKey, RoastFixture, RoastOutcome, RoastPost, RoastProfile } from './types';

/** A fictional demo persona. Keep the existing export name for the demo reader. */
export const REAL_PROFILE: RoastProfile = {
  name: 'Paper Moon Workshop',
  handle: 'paper.moon.demo',
  verified: false,
  bio: 'Fictional workshop building a shared calendar for tiny theaters. Sample posts only.',
  bioUrlEntities: null,
  bioLink: null,
  profileUrl: null,
  metaLines: ['Lantern Island', 'Joined May 2025'],
  following: 26,
  followers: 84,
  postsCount: '126 posts',
  avatarUrl: '/avatar-silhouette.svg',
  coverUrl: null,
};

type PostSeed = Omit<RoastPost, 'outcome'>;

const PLACEHOLDER_VIDEO = (alt: string, duration: string) =>
  ({ kind: 'video', previewSrc: null, alt, duration }) as const;

const BASE_POSTS: PostSeed[] = [
  { id: 'demo-stage-curtain', pinned: true, timeLabel: '· 1h', text: 'The curtain is about to rise on the future of scheduling. Watch this space. Your rehearsal calendar will never be the same.', replies: 1, reposts: 0, likes: 3, views: 64, media: PLACEHOLDER_VIDEO('Sample calendar reveal', '0:18'), permalink: null },
  { id: 'demo-stage-door', timeLabel: '· 3h', text: 'We printed the room name twice on each call sheet. Fold it in half and you can still read the room from either side of the door.', replies: 2, reposts: 1, likes: 8, views: 93, permalink: null },
  { id: 'demo-stage-cue', timeLabel: '· 6h', text: 'Every great idea needs a cue. This is yours. Take the stage.', replies: 0, reposts: 0, likes: 1, views: 17, permalink: null },
  { id: 'demo-stage-spotlight', timeLabel: '· 9h', text: 'Something brilliant is waiting in the wings. Who wants a sneak peek?', replies: 0, reposts: 0, likes: 1, views: 23, permalink: null },
  { id: 'demo-stage-reset', timeLabel: '· 12h', text: 'Two crews booked the same stage back to back. Moving the scenery took 20 minutes. Now the calendar shows a striped block for reset time before anyone can book the next slot.', replies: 3, reposts: 2, likes: 11, views: 142, media: PLACEHOLDER_VIDEO('Sample stage reset on the calendar', '0:24'), permalink: null },
  { id: 'demo-syn-01', timeLabel: '· 15h', text: 'Day 47 of building in public: the queue processor finally survived a full weekend without a restart. Small win, real win.', replies: 0, reposts: 1, likes: 5, views: 89, permalink: null },
  { id: 'demo-syn-02', timeLabel: '· 16h', text: '🚀🚀 BIG things coming. Keep your eyes peeled. You are NOT ready for what we are cooking.', replies: 0, reposts: 0, likes: 1, views: 12, permalink: null },
  { id: 'demo-syn-03', timeLabel: '· 17h', text: 'Consistency is the only hack. Post every day. Engage every day. The algorithm rewards those who show up. Believe.', replies: 0, reposts: 0, likes: 2, views: 33, permalink: null },
  { id: 'demo-syn-04', timeLabel: '· 18h', text: '', replies: 0, reposts: 0, likes: 0, views: 8, media: PLACEHOLDER_VIDEO('Demo video placeholder', '0:12'), permalink: null },
  { id: 'demo-syn-05', timeLabel: '· 21h', text: 'Spent 3 hours debugging a race condition that turned out to be a stale closure. Lesson: reproduce it small, then fix it small.', replies: 1, reposts: 2, likes: 9, views: 120, permalink: null },
  { id: 'demo-syn-06', timeLabel: '· 22h', text: 'Your network is your net worth. Engage with 10 accounts daily and watch the magic happen. Thread below 👇', replies: 0, reposts: 0, likes: 1, views: 26, permalink: null },
  { id: 'demo-syn-07', timeLabel: '· 23h', text: 'The rebuild is live. Migration notes: what changed, what broke, and why we kept the old exporter for another quarter.', replies: 2, reposts: 0, likes: 6, views: 74, permalink: null },
  { id: 'demo-syn-08', timeLabel: '· 1d', text: 'Success leaves clues. Model the winners. Mirror their habits. The blueprint is already written.', replies: 0, reposts: 1, likes: 3, views: 41, permalink: null },
  { id: 'demo-syn-09', timeLabel: '· 1d', text: 'Unpopular opinion: most dashboards measure what is easy, not what matters. We removed six vanity metrics last sprint and nobody noticed.', replies: 3, reposts: 2, likes: 11, views: 156, permalink: null },
  { id: 'demo-syn-10', timeLabel: '· 1d', text: 'Mindset is everything. Act as if. The universe conspires.', replies: 0, reposts: 0, likes: 0, views: 9, permalink: null },
  { id: 'demo-syn-11', timeLabel: '· 2d', text: 'Watch this before you launch', replies: 0, reposts: 0, likes: 1, views: 19, media: PLACEHOLDER_VIDEO('Launch hype video placeholder', '0:31'), permalink: null },
  { id: 'demo-syn-12', timeLabel: '· 2d', text: 'We polled 40 users before shipping the redesign. The result surprised us: the feature everyone asked for went unused. Full data in the post.', replies: 4, reposts: 3, likes: 14, views: 210, permalink: null },
  { id: 'demo-syn-13', timeLabel: '· 2d', text: 'Nobody talks about this enough: the real secret is showing up daily with energy. That is it. That is the secret.', replies: 0, reposts: 0, likes: 1, views: 15, permalink: null },
  { id: 'demo-syn-14', timeLabel: '· 3d', text: 'Refactored the publisher queue today. Half the code, same behavior. Deleting code is the best feeling in engineering.', replies: 1, reposts: 0, likes: 7, views: 95, permalink: null },
  { id: 'demo-syn-15', timeLabel: '· 3d', text: 'Dream big. Start now. Figure it out along the way.', replies: 0, reposts: 0, likes: 2, views: 18, permalink: null },
  { id: 'demo-syn-16', timeLabel: '· 3d', text: 'Cold email teardown: subject lines that got 40% open rates in a B2B niche. Three patterns, real numbers, no guru fluff.', replies: 2, reposts: 4, likes: 12, views: 187, permalink: null },
  { id: 'demo-syn-17', timeLabel: '· 4d', text: 'Growth secret: comment "great post" on 50 posts daily. Engagement is a numbers game.', replies: 0, reposts: 0, likes: 0, views: 11, permalink: null },
  { id: 'demo-syn-18', timeLabel: '· 4d', text: '', replies: 0, reposts: 0, likes: 0, views: 6, media: PLACEHOLDER_VIDEO('Silent clip placeholder', '1:45'), permalink: null },
  { id: 'demo-syn-19', timeLabel: '· 4d', text: 'Top 5 AI tools that will 10x your productivity. Number 4 will shock you. Link in bio.', replies: 0, reposts: 1, likes: 2, views: 30, permalink: null },
  { id: 'demo-syn-20', timeLabel: '· 5d', text: 'I failed my first launch. 12 signups, 11 were friends. What I changed for the second one, with receipts.', replies: 5, reposts: 3, likes: 16, views: 240, permalink: null },
  { id: 'demo-syn-21', timeLabel: '· 5d', text: 'Vibration. Frequency. Abundance. The rest is noise.', replies: 0, reposts: 0, likes: 1, views: 13, permalink: null },
  { id: 'demo-syn-22', timeLabel: '· 6d', text: 'Support inbox hit zero for the first time this quarter. The fix was boring: better error messages. Worth every hour.', replies: 1, reposts: 1, likes: 8, views: 102, permalink: null },
  { id: 'demo-syn-23', timeLabel: '· 6d', text: 'Stop scrolling. You have everything you need. The only thing between you and success is action. GO.', replies: 0, reposts: 0, likes: 1, views: 17, permalink: null },
  { id: 'demo-syn-24', timeLabel: '· 7d', text: 'Benchmarked three vector stores under real load. Surprises: the boring one won on p99, and the expensive one fell over at 2k rps. Data attached.', replies: 3, reposts: 5, likes: 18, views: 265, permalink: null },
  { id: 'demo-syn-25', timeLabel: '· 7d', text: 'They said it could not be done. We did it. More soon. 👀', replies: 0, reposts: 0, likes: 1, views: 21, permalink: null },
  { id: 'demo-syn-26', timeLabel: '· 8d', text: 'Pricing page experiment: removed the enterprise tier. Conversion up 9%. Support tickets down. Counterintuitive but the data is the data.', replies: 2, reposts: 2, likes: 10, views: 148, permalink: null },
  { id: 'demo-syn-27', timeLabel: '· 8d', text: 'Rise and grind. Winners win. Losers make excuses.', replies: 0, reposts: 0, likes: 0, views: 7, permalink: null },
  { id: 'demo-syn-28', timeLabel: '· 9d', text: 'Rewrote onboarding copy using only customer quotes. Activation up 14%. Voice of the user beats clever copywriting.', replies: 1, reposts: 2, likes: 9, views: 133, permalink: null },
  { id: 'demo-syn-29', timeLabel: '· 9d', text: 'Lesson from the outage: runbooks nobody rehearsed are just wishful documents. We now run fire drills monthly.', replies: 2, reposts: 1, likes: 6, views: 88, permalink: null },
  { id: 'demo-syn-30', timeLabel: '· 10d', text: 'We just had our biggest week ever. That is the post. That is the tweet. Imagine being here.', replies: 0, reposts: 0, likes: 2, views: 24, permalink: null },
  { id: 'demo-syn-31', timeLabel: '· 10d', text: '', replies: 0, reposts: 0, likes: 0, views: 5, media: PLACEHOLDER_VIDEO('Story reel placeholder', '0:22'), permalink: null },
  { id: 'demo-syn-32', timeLabel: '· 11d', text: 'Migrated 1.2M rows with zero downtime using dual writes and a backfill script. Gotchas (and the rollback plan) documented.', replies: 4, reposts: 6, likes: 21, views: 302, permalink: null },
  { id: 'demo-syn-33', timeLabel: '· 11d', text: 'Big announcement soon. This changes EVERYTHING.', replies: 0, reposts: 0, likes: 0, views: 10, permalink: null },
  { id: 'demo-syn-34', timeLabel: '· 12d', text: 'Stop waiting for permission. The tool you need is discipline. Everything else is procrastination in disguise.', replies: 0, reposts: 0, likes: 1, views: 14, permalink: null },
  { id: 'demo-syn-35', timeLabel: '· 12d', text: 'Content is king. Consistency is queen. Engagement is the kingdom. Checkmate.', replies: 0, reposts: 0, likes: 1, views: 16, permalink: null },
];

const OUTCOMES_DEFAULT: RoastOutcome[] = [
  'slop', 'pass', 'slop', 'slop', 'pass',
  'pass', 'slop', 'slop', 'context', 'pass',
  'slop', 'mixed', 'slop', 'pass', 'slop',
  'slop', 'pass', 'context', 'mixed', 'slop',
  'pass', 'slop', 'context', 'slop', 'pass',
  'slop', 'mixed', 'slop', 'pass', 'slop',
  'slop', 'context', 'pass', 'slop', 'slop',
  'slop', 'pass', 'context', 'mixed', 'slop',
];

/** Media-dependent / short / missing-context fixture: 16 of 40 need context. */
const OUTCOMES_MIXED_CONTEXT: RoastOutcome[] = [
  'context', 'pass', 'context', 'context', 'pass',
  'pass', 'slop', 'slop', 'context', 'pass',
  'slop', 'mixed', 'slop', 'slop', 'slop',
  'context', 'pass', 'context', 'mixed', 'slop',
  'pass', 'context', 'context', 'slop', 'pass',
  'context', 'mixed', 'context', 'pass', 'slop',
  'pass', 'context', 'context', 'pass', 'mixed',
  'context', 'pass', 'context', 'context', 'context',
];

function withOutcomes(seeds: PostSeed[], outcomes: RoastOutcome[]): RoastPost[] {
  return seeds.map((seed, i) => ({ ...seed, outcome: outcomes[i] }));
}

const ALT_PROFILE: RoastProfile = {
  name: 'Sample Canary',
  handle: 'sample.canary',
  verified: false,
  bio: 'Demo persona for the Jev Post Audit preview. This profile is not a real account.',
  bioUrlEntities: null,
  bioLink: null,
  profileUrl: null,
  metaLines: ['Demo content', 'Joined recently'],
  following: 12,
  followers: 34,
  postsCount: '58 posts',
  avatarUrl: '/twitter-roast/paper-canary-320.webp',
  coverUrl: null,
};

const ALT_POSTS: RoastPost[] = [
  { id: 'demo-alt-01', timeLabel: '· 3h', text: 'First post from the demo persona. Short and harmless.', replies: 0, reposts: 0, likes: 1, views: 9, permalink: null, outcome: 'pass' },
  { id: 'demo-alt-02', timeLabel: '· 5h', text: 'Hustle until the hustle hustles back. Grind mode activated.', replies: 0, reposts: 0, likes: 0, views: 6, permalink: null, outcome: 'slop' },
  { id: 'demo-alt-03', timeLabel: '· 8h', text: 'Swapped our cron for a queue with leases. Duplicate sends dropped to zero and the dashboard finally tells the truth.', replies: 1, reposts: 1, likes: 4, views: 51, permalink: null, outcome: 'pass' },
  { id: 'demo-alt-04', timeLabel: '· 1d', text: '', replies: 0, reposts: 0, likes: 0, views: 4, media: PLACEHOLDER_VIDEO('Alt demo clip placeholder', '0:15'), permalink: null, outcome: 'context' },
  { id: 'demo-alt-05', timeLabel: '· 2d', text: 'The refactor is done. Some parts got simpler, two parts got louder. Net positive.', replies: 0, reposts: 0, likes: 2, views: 28, permalink: null, outcome: 'mixed' },
  { id: 'demo-alt-06', timeLabel: '· 3d', text: 'Unlock your inner CEO. Manifest the roadmap. The SaaS gods provide.', replies: 0, reposts: 0, likes: 0, views: 8, permalink: null, outcome: 'slop' },
  { id: 'demo-alt-07', timeLabel: '· 4d', text: 'Cut onboarding from nine steps to four. Activation moved from 31% to 44%. Fewer fields, more users.', replies: 2, reposts: 1, likes: 7, views: 96, permalink: null, outcome: 'pass' },
  { id: 'demo-alt-08', timeLabel: '· 5d', text: 'Synergy. Leverage. Disruption. Pillars of the new economy.', replies: 0, reposts: 0, likes: 0, views: 5, permalink: null, outcome: 'slop' },
  { id: 'demo-alt-09', timeLabel: '· 6d', text: 'Shipped the export fix. CSVs no longer mangle Cyrillic. Small thing, big complaints gone.', replies: 0, reposts: 0, likes: 3, views: 37, permalink: null, outcome: 'pass' },
  { id: 'demo-alt-10', timeLabel: '· 1w', text: 'Thoughts on pricing? Currently vibes-based.', replies: 1, reposts: 0, likes: 2, views: 22, permalink: null, outcome: 'mixed' },
  { id: 'demo-alt-11', timeLabel: '· 1w', text: 'Your future self is watching. Do not disappoint the timeline.', replies: 0, reposts: 0, likes: 0, views: 6, permalink: null, outcome: 'slop' },
  { id: 'demo-alt-12', timeLabel: '· 2w', text: '', replies: 0, reposts: 0, likes: 0, views: 3, media: PLACEHOLDER_VIDEO('Alt reel placeholder', '0:31'), permalink: null, outcome: 'context' },
];

export const FIXTURES: Record<FixtureKey, RoastFixture> = {
  default: { key: 'default', profile: REAL_PROFILE, posts: withOutcomes(BASE_POSTS, OUTCOMES_DEFAULT) },
  empty: { key: 'empty', profile: REAL_PROFILE, posts: [] },
  'mixed-context': { key: 'mixed-context', profile: REAL_PROFILE, posts: withOutcomes(BASE_POSTS, OUTCOMES_MIXED_CONTEXT) },
  failing: { key: 'failing', profile: REAL_PROFILE, posts: withOutcomes(BASE_POSTS, OUTCOMES_DEFAULT), failureAfter: 13 },
  alt: { key: 'alt', profile: ALT_PROFILE, posts: ALT_POSTS },
};

/** Whitelist parse of the `?demo=` query parameter; anything else falls back to the default set. */
export function parseFixtureKey(search: string): FixtureKey {
  const value = new URLSearchParams(search).get('demo');
  // Own-key check ONLY: prototype names (constructor, toString, ...) must not
  // pass the whitelist and crash the run.
  return value && Object.hasOwn(FIXTURES, value) ? (value as FixtureKey) : 'default';
}

/**
 * The sample profile handed to the page for the IDLE skeleton state: the card
 * renders this content hidden (donor skeleton technique - real geometry under
 * the skeleton overlay) so idle and loaded bounding boxes match at every
 * viewport width. Presentation stays fixture-agnostic; the page is the only
 * place that imports this.
 */
export const DEMO_SAMPLE_PROFILE: RoastProfile = REAL_PROFILE;
