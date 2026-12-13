import { Link } from '@/i18n/navigation';
import { LinkPendingSpinner } from '@/components/public/link-pending';
import type { BlogPost } from '@/lib/blog/posts';
import styles from './blog.module.css';
import type { CSSProperties } from 'react';
import { Reveal } from './motion/reveal';
import { TypedText } from './motion/typed-text';

/** The plain fields a card needs, so the client catalog can filter and render cards without MDX content. */
export type BlogCard = {
  slug: string;
  title: string;
  description: string;
  topic: string;
  cover?: string;
  coverSize?: BlogPost['coverSize'];
  authorName: string;
  authorAvatar: string;
  publishedAt: string;
  readingTime: number;
};

export function toBlogCard(post: BlogPost): BlogCard {
  return {
    slug: post.meta.slug,
    title: post.meta.title,
    description: post.meta.description,
    topic: post.meta.topic,
    cover: post.cover,
    coverSize: post.coverSize,
    authorName: post.author.name,
    authorAvatar: post.author.avatar,
    publishedAt: post.meta.publishedAt,
    readingTime: post.readingTime,
  };
}

export function Cover({ title, topic, src, size, priority = false }: { title: string; topic: string; src?: string; size?: BlogPost['coverSize']; priority?: boolean }) {
  if (src) {
    return <img className={styles.cover} src={src} alt={title} width={size?.width} height={size?.height} loading={priority ? 'eager' : 'lazy'} fetchPriority={priority ? 'high' : undefined} />;
  }
  return (
    <div className={styles.coverTemplate} aria-hidden="true">
      <span className={styles.coverTopic}>{topic}</span>
      <span className={styles.coverTitle}>{title}</span>
    </div>
  );
}

export function formatDate(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

export function PostCard({ card, featured = false, column = 0 }: { card: BlogCard; featured?: boolean; column?: number }) {
  const link = (
    <Link className={styles.cardLink} href={`/blog/${card.slug}`}>
      <span className={styles.coverFrame}>
        <Cover title={card.title} topic={card.topic} src={card.cover} size={card.coverSize} priority={featured} />
        <LinkPendingSpinner />
      </span>
      <div className={styles.cardBody}>
        {featured ? <span className={styles.chip}>{card.topic}</span> : <TypedText text={card.topic} as="span" className={styles.chip} />}
        <h2 className={styles.cardTitle}>{card.title}</h2>
        <p className={styles.cardExcerpt}>{card.description}</p>
        <p className={styles.cardFooter}>
          <img className={styles.authorMark} src={card.authorAvatar} alt="" />
          <span>{card.authorName}</span>
          <span aria-hidden="true">·</span>
          <TypedText text={formatDate(card.publishedAt)} as="span" />
          <span aria-hidden="true">·</span>
          <TypedText text={`${card.readingTime} min read`} as="span" />
        </p>
      </div>
    </Link>
  );
  // The featured card animates on mount (its first screen is visible at paint); grid cards rise in on scroll.
  if (featured) {
    return (
      <article className={styles.cardFeatured} data-blog-block="post-card">
        {link}
      </article>
    );
  }
  return (
    <Reveal as="article" className={styles.card} data-blog-block="post-card" style={{ '--i': column } as CSSProperties}>
      {link}
    </Reveal>
  );
}
