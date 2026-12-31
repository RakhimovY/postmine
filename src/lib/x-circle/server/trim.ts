


import { z } from 'zod';

const nonEmpty = z.string().min(1);
const optionalText = nonEmpty.nullable().catch(null);
const numberPair = z.tuple([z.number(), z.number()]).nullable().catch(null);

const UserSchema = z.object({
  id: nonEmpty,
  userName: nonEmpty,
  name: optionalText,
  profilePicture: optionalText,
});
export type XCircleUser = z.infer<typeof UserSchema>;

const MentionSchema = z.object({
  id_str: nonEmpty,
  screen_name: nonEmpty,
  name: optionalText,
  indices: numberPair,
});


const NestedSchema = z.object({ author: UserSchema }).nullable().catch(null);

const TweetSchema = z.object({
  id: nonEmpty,
  createdAt: nonEmpty,
  text: z.string().catch(''),
  isReply: z.boolean().catch(false),
  inReplyToUsername: optionalText,
  inReplyToUserId: optionalText,
  displayTextRange: numberPair,
  author: UserSchema,
  entities: z
    .object({
      // A malformed mention entry is dropped; the rest of the row survives.
      user_mentions: z
        .array(z.unknown())
        .catch([])
        .transform((list) =>
          list.flatMap((entry) => {
            const mention = MentionSchema.safeParse(entry);
            return mention.success ? [mention.data] : [];
          }),
        ),
    })
    .catch({ user_mentions: [] }),
  quoted_tweet: NestedSchema,
  retweeted_tweet: NestedSchema,
});
export type XCircleTweet = z.infer<typeof TweetSchema>;

export interface XCircleOwner {
  userName: string;
  name: string | null;
  profilePicture: string | null;
  protected: boolean;
   
  coverPicture: string | null;
  description: string | null;
  location: string | null;
  createdAt: string | null;
  followers: number | null;
  following: number | null;
  isBlueVerified: boolean | null;
}

export interface XCircleResponse {
  /** Only pages opened before the server-first release read it. */
  part: 'all';
  owner: XCircleOwner;
  timeline: XCircleTweet[];
  mentions: XCircleTweet[];
  mentionsOk: boolean;
  users: XCircleUser[];
}

/** Provider rows -> trimmed tweets; rows without identity are dropped. */
export function trimTweets(rows: readonly unknown[]): XCircleTweet[] {
  return rows.flatMap((row) => {
    const tweet = TweetSchema.safeParse(row);
    return tweet.success ? [tweet.data] : [];
  });
}

/** Provider users -> trimmed users; users without identity are dropped. */
export function trimUsers(rows: readonly unknown[]): XCircleUser[] {
  return rows.flatMap((row) => {
    const user = UserSchema.safeParse(row);
    return user.success ? [user.data] : [];
  });
}
