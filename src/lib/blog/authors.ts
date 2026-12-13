/** Blog authors. A post names one by key in its frontmatter (`author:`); the default is the founder. */
export type BlogAuthor = {
  name: string;
  handle: string;
  url: string;
  avatar: string;
  bio: string;
};

export const BLOG_AUTHORS: Record<string, BlogAuthor> = {
  'yerkebulan-rakhimov': {
    name: 'Yerkebulan Rakhimov',
    handle: '@buildwithyerke',
    url: 'https://x.com/buildwithyerke',
    avatar: '/blog/authors/yerkebulan-rakhimov.webp',
    bio: 'Founder of PostMine. I build it in public and write about growing on X.',
  },
};

export const DEFAULT_BLOG_AUTHOR = 'yerkebulan-rakhimov';
