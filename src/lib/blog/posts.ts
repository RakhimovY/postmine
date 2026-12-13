import type { ReactElement } from 'react';
import { open, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { compileMDX } from 'next-mdx-remote/rsc';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { blogComponents } from '@/components/blog/mdx-components';
import { BLOG_AUTHORS, DEFAULT_BLOG_AUTHOR, type BlogAuthor } from './authors';

/** Blog articles are MDX files in the repo: `content/blog/<slug>.mdx`. */
const BLOG_DIR = path.join(process.cwd(), 'content', 'blog');
const PUBLIC_DIR = path.join(process.cwd(), 'public');
const WORDS_PER_MINUTE = 238;
const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/;

export const blogFrontmatterSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9-]+$/),
  topic: z.string().min(1),
  publishedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  updatedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Key into BLOG_AUTHORS (src/lib/blog/authors.ts). */
  author: z.string().default(DEFAULT_BLOG_AUTHOR),
  /** The Key takeaways box. */
  takeaways: z.array(z.string().min(1)).min(1),
  /** The FAQ block: rendered by the article template after the body, never written in MDX. */
  faq: z.array(z.object({ q: z.string().min(1), a: z.string().min(1) })).default([]),
  draft: z.boolean().default(false),
});

export type BlogFrontmatter = z.infer<typeof blogFrontmatterSchema>;

export type BlogPost = {
  meta: BlogFrontmatter;
  author: BlogAuthor;
  /** `/blog/<slug>/cover.webp` when that file exists; otherwise undefined and the cover is the code template. */
  cover?: string;
  /** Pixel size of the cover file, so the img reserves its box before it loads. */
  coverSize?: { width: number; height: number };
  readingTime: number;
  /** Text of each H2, in order: the table of contents. */
  headings: string[];
  /** Slugs of the published posts this body links to (`/en/blog/<slug>`), in order of appearance, without repeats. */
  links: string[];
};

/** Pixel size from a WebP header (lossy VP8, lossless VP8L or extended VP8X): the first 30 bytes only. Undefined if missing or not WebP. */
async function webpSize(file: string): Promise<{ width: number; height: number } | undefined> {
  const handle = await open(file, 'r').catch(() => undefined);
  if (!handle) return undefined;
  try {
    const head = Buffer.alloc(30);
    await handle.read(head, 0, 30, 0);
    const kind = head.toString('ascii', 12, 16);
    if (kind === 'VP8 ') return { width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const bits = head.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8X') return { width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1 };
    return undefined;
  } finally {
    await handle.close();
  }
}

/** A published post with its MDX compiled: only the article route pays for compileMDX. */
export type BlogArticle = BlogPost & { content: ReactElement };

type Entry = { post: BlogPost; source: string; content?: Promise<ReactElement> };

let entries: Promise<Entry[]> | undefined;

/** Published entries, newest first, from frontmatter and body text only (no MDX compile). Memoised per process. */
function readEntries(): Promise<Entry[]> {
  entries ??= readAllEntries();
  return entries;
}

/** Drafts never reach the index or the article route. */
async function readAllEntries(): Promise<Entry[]> {
  const files = (await readdir(BLOG_DIR)).filter((file) => file.endsWith('.mdx'));
  const all = await Promise.all(
    files.map(async (file) => {
      const source = await readFile(path.join(BLOG_DIR, file), 'utf8');
      // Blog MDX is repo-authored: the body keeps the {…} props (data arrays) that next-mdx-remote strips by default.
      const meta = blogFrontmatterSchema.parse(parseYaml(source.match(FRONTMATTER)?.[1] ?? ''));
      const author = BLOG_AUTHORS[meta.author];
      if (!author) throw new Error(`blog post ${meta.slug}: unknown author ${meta.author}`);
      const coverFile = `/blog/${meta.slug}/cover.webp`;
      const coverSize = await webpSize(path.join(PUBLIC_DIR, coverFile));
      const body = source.replace(FRONTMATTER, '');
      const words = body.split(/\s+/).filter(Boolean).length;
      const headings = [...body.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim());
      const links = [...new Set([...body.matchAll(/\/en\/blog\/([a-z0-9-]+)/g)].map((match) => match[1]))];
      return {
        post: {
          meta,
          author,
          cover: coverSize ? coverFile : undefined,
          coverSize,
          readingTime: Math.max(1, Math.ceil(words / WORDS_PER_MINUTE)),
          headings,
          links,
        },
        source,
      };
    }),
  );
  return all
    .filter((entry) => !entry.post.meta.draft)
    .sort((a, b) => b.post.meta.publishedAt.localeCompare(a.post.meta.publishedAt));
}

/** Published posts, newest first, without compiled bodies: the index, related lists and sitemap. */
export async function loadBlogPosts(): Promise<BlogPost[]> {
  return (await readEntries()).map((entry) => entry.post);
}

/** One published article with its own MDX compiled once per process; undefined for an unknown slug or a draft. */
export async function loadBlogArticle(slug: string): Promise<BlogArticle | undefined> {
  const entry = (await readEntries()).find((item) => item.post.meta.slug === slug);
  if (!entry) return undefined;
  entry.content ??= compileMDX({
    source: entry.source,
    components: blogComponents,
    options: { parseFrontmatter: true, blockJS: false },
  }).then((result) => result.content);
  return { ...entry.post, content: await entry.content };
}
