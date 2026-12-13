import { PublicContainer } from '@/components/ui/public-container';
import type { BlogPost } from '@/lib/blog/posts';
import { BlogCatalog } from './blog-catalog';
import { toBlogCard } from './post-card';
import styles from './blog.module.css';
import { displaySerif, handNote, headingFont } from './blog-fonts';
import { DekWords } from './motion/text-motion';

/** The blog index: title and dek, then the client catalog (search and topic card, featured card, grid, pager). */
export function BlogIndex({ posts }: { posts: BlogPost[] }) {
  const cards = posts.map(toBlogCard);
  const topics = [...new Set(cards.map((card) => card.topic))].sort();

  return (
    <PublicContainer as="main" className={`${styles.index} ${headingFont.variable} ${displaySerif.variable} ${handNote.variable}`}>
      <header className={styles.indexHead}>
        <h1 className={`${styles.h1} ${styles.shinyTitle}`}>PostMine blog</h1>
        <p className={styles.lead}>
          <DekWords text="Practical notes on growing on X as a solo founder, with the numbers and sources behind them." />
        </p>
      </header>

      <BlogCatalog cards={cards} topics={topics} />
    </PublicContainer>
  );
}
