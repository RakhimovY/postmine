import type { Interaction, Member } from './types';

const WEIGHTS: Record<Interaction['kind'], number> = { reply: 3, quote: 2.5, mention: 1.5, repost: 1 };

export function scoreCircle(interactions: Interaction[], now = Date.now() / 1000): Member[] {
  const scores = new Map<string, { member: Member; out: number; in: number }>();
  for (const item of interactions) {
    const key = item.other.handle.toLowerCase();
    let entry = scores.get(key);
    if (!entry) {
      entry = {
        member: { ...item.other, score: 0, counts: { reply: 0, quote: 0, mention: 0, repost: 0 }, fromYou: 0, fromThem: 0 },
        out: 0,
        in: 0,
      };
      scores.set(key, entry);
    }
    if (item.other.avatar) entry.member.avatar = item.other.avatar;
    if (item.other.id) entry.member.id = item.other.id;
    if (item.other.name !== item.other.handle) entry.member.name = item.other.name;
    entry.member.counts[item.kind]++;
    if (item.direction === 'out') entry.member.fromYou++;
    else entry.member.fromThem++;
    const weight = WEIGHTS[item.kind] * 0.5 ** (Math.max(0, now - item.at) / 86_400 / 30);
    if (item.direction === 'out') entry.out += weight;
    else entry.in += weight;
  }
  return Array.from(scores.values(), ({ member, out, in: inbound }) => {
    member.score = out + inbound + 2 * Math.sqrt(out * inbound);
    return member;
  }).filter((member) => member.score > 0 && Number.isFinite(member.score))
    .sort((a, b) => b.score - a.score || a.handle.toLowerCase().localeCompare(b.handle.toLowerCase(), 'en'))
    .slice(0, 50);
}
