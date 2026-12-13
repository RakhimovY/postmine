import type { RoastOutcome } from './types';




/** What the bird says before any run. */
export const IDLE_REMARK = 'Let\'s see what you\'ve been posting.';

/** What the bird says the moment a run starts. */
export const OPENING_REMARK = 'Helmet on. Let\'s inspect this timeline.';

 
export const FINAL_REMARK = 'Some gold. A suspicious amount of gravel. Inspection complete.';

const POOLS: Record<RoastOutcome, readonly string[]> = {
  pass: [
    'A real number! Finally, something to peck at.',
    'Keep this one. It has a pulse.',
    'Actual experience. My favourite rare mineral.',
    'A useful post? On this app?',
    'Now THAT belongs above ground.',
    'Specific beats inspirational. Every time.',
    'I would bookmark this. With my beak.',
    'More of this. Less motivational wallpaper.',
    'A lesson earned, not borrowed.',
    'You found gold. Please do not turn it into a thread.',
  ],
  mixed: [
    'There is gold here. Keep digging.',
    'Almost useful. One example away.',
    'Good seed. Needs a little less air.',
    'A decent thought wearing too many words.',
  ],
  slop: [
    'I dug here. Nothing but buzzwords.',
    'This post could have been a yawn.',
    'A fortune cookie called. It wants its job back.',
    'All helmet. No mining.',
    'Another growth hack. My canary insurance went up.',
    'The idea is still on the waitlist.',
    'You shipped a sentence. Where is the point?',
    'Even my clipboard fell asleep.',
    'This advice has more reposts than birthdays.',
    'The gold is apparently coming in part two.',
  ],
  context: [
    'The picture might explain it. I cannot read pixels yet.',
    'Too short for me to judge. Give me a paragraph.',
    'This one needs its thread. I only got the trailer.',
  ],
  error: ['My lamp blinked. This one stays unjudged.'],
};

/** The line for the post at `feedIndex` in the timeline, stamped `outcome`. */
export function roastRemark(outcome: RoastOutcome, feedIndex: number): string {
  const pool = POOLS[outcome];
  return pool[Math.floor(feedIndex / 2) % pool.length]!;
}
