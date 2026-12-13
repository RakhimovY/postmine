import { Link } from '@/i18n/navigation';
import { LinkPendingSpinner } from '@/components/public/link-pending';
import type { CSSProperties, ReactElement } from 'react';
import { ChevronRight, House } from 'lucide-react';
import { PublicContainer } from '@/components/ui/public-container';
import { headingId } from '@/lib/blog/headings';
import type { BlogArticle, BlogPost } from '@/lib/blog/posts';
import { FinalCta } from '@/components/landing/landing-sections';
import { Cover, PostCard, formatDate, toBlogCard } from './post-card';
import { FAQ } from './mdx-blocks';
import { ScrambleLabel } from './motion/hypertext';
import { DekWords } from './motion/text-motion';
import { TypedText } from './motion/typed-text';
import { Toc } from './toc';
import styles from './blog.module.css';
import { displaySerif, handNote, headingFont } from './blog-fonts';

/** One blog article: breadcrumb, header, cover, TOC, body with the rail (takeaways and author), end CTA, related posts. */
export function ArticleView({ post, related }: { post: BlogArticle; related: BlogPost[] }) {
  const { meta, author, readingTime, headings, content } = post;
  const toc = headings.map((text) => ({ id: headingId(text), text }));
  return (
    <PublicContainer as="main" className={`${styles.article} ${headingFont.variable} ${displaySerif.variable} ${handNote.variable}`}>
      <nav aria-label="Breadcrumb" className={styles.breadcrumb}>
        <ol className={styles.breadcrumbList}>
          <li>
            <Link className={styles.breadcrumbLink} href="/blog">
              <span className={styles.breadcrumbIcon}>
                <House size={16} aria-hidden="true" />
                <LinkPendingSpinner />
              </span>
              <TypedText text="Blog" as="span" className={styles.breadcrumbText} />
            </Link>
          </li>
          <li className={styles.breadcrumbSep} aria-hidden="true">
            <ChevronRight size={16} />
          </li>
          <li className={styles.breadcrumbCurrent} aria-current="page">
            <TypedText text={meta.topic} as="span" />
          </li>
        </ol>
      </nav>

      <header className={styles.articleHead}>
        <h1 className={`${styles.h1} ${styles.shinyTitle}`}>{meta.title}</h1>
        <p className={styles.dek}><DekWords text={meta.description} /></p>
        <p className={styles.byline}>
          <a className={styles.authorIdentity} href={author.url} target="_blank" rel="noopener noreferrer" aria-label={`${author.name} on X`}>
            <img className={styles.authorMark} src={author.avatar} alt="" />
            <TypedText text={author.name} as="span" className={styles.authorIdentityName} />
          </a>
          <TypedText text={`Published ${formatDate(meta.publishedAt)}`} as="span" />
          <TypedText text={`Updated ${formatDate(meta.updatedAt)}`} as="span" />
          <TypedText text={`${readingTime} min read`} as="span" />
        </p>
      </header>

      <div className={styles.articleCover}>
        <Cover title={meta.title} topic={meta.topic} src={post.cover} size={post.coverSize} priority />
      </div>

      <div className={styles.layout}>
        <details className={styles.mobileToc}>
          <summary>Jump to a section</summary>
          <Toc items={toc} label="Jump to a section" />
        </details>
        <div className={styles.side}>
          <section className={styles.takeaways} aria-labelledby="key-takeaways">
            <ScrambleLabel id="key-takeaways" className={styles.blockLabel} text="Key takeaways" />
            <ul>
              {meta.takeaways.map((takeaway, index) => (
                <li key={takeaway} style={{ '--i': index } as CSSProperties}>{takeaway}</li>
              ))}
            </ul>
          </section>
          <aside className={styles.desktopToc} aria-label="On this page">
            <ScrambleLabel className={styles.blockLabel} text="On this page" />
            <Toc items={toc} label="On this page sections" />
          </aside>
        </div>
        <div className={styles.body}>
          {content as ReactElement}
          {meta.faq.length > 0 ? (
            <section aria-labelledby="faq-heading">
              <h2 id="faq-heading" className={styles.h2}>Frequently asked questions</h2>
              <FAQ items={meta.faq} />
            </section>
          ) : null}
        </div>
      </div>
      <section className={styles.authorCard} aria-label="About the author">
        <div className={styles.authorHead}>
          <a className={styles.authorIdentity} href={author.url} target="_blank" rel="noopener noreferrer" aria-label={`${author.name} on X`}>
            <img className={styles.authorMark} src={author.avatar} alt="" />
            <span className={styles.authorIdentityName}>{author.name}</span>
          </a>
        </div>
        <p className={styles.authorBio}>{author.bio}</p>
        <a className={styles.authorLink} href={author.url} target="_blank" rel="noopener noreferrer">
          {author.handle} on X
        </a>
      </section>

      <div data-blog-block="end-cta" className={styles.endCta}>
        <FinalCta title="Write the next reply in your own voice" sub="Draft in PostMine, add the one thing only you would say, then post." />
      </div>

      {related.length > 0 ? (
        <section className={styles.related} aria-labelledby="related-posts">
          <h2 id="related-posts" className={styles.h2}>Related posts</h2>
          <div className={styles.grid}>
            {related.map((item) => (
              <PostCard key={item.meta.slug} card={toBlogCard(item)} />
            ))}
          </div>
        </section>
      ) : null}
    </PublicContainer>
  );
}
