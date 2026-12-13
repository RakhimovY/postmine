'use client';

import { useState, useSyncExternalStore, type CSSProperties } from 'react';
import { Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { Input } from '@/components/ui/input';
import { BLOG_ALL_TOPICS, blogIndexQuery, blogPageCount, blogPageRange, pageItems, resolvePageSize } from '@/lib/blog/index-query';
import { PostCard, type BlogCard } from './post-card';
import { Reveal } from './motion/reveal';
import styles from './blog.module.css';

const noSubscribe = () => () => {};

/** Search, topic chips, the featured card, the grid and the pager over the full post list, all client-side. */
export function BlogCatalog({ cards, topics }: { cards: BlogCard[]; topics: string[] }) {
  // The static HTML is the unfiltered page 1. After hydration the catalog remounts once with the URL state (?topic, ?page,
  // ?pageSize). React commits that before the browser paints, so a deep link never shows page 1 and then jumps.
  const search = useSyncExternalStore(noSubscribe, () => window.location.search, () => '');
  return <Catalog key={search} cards={cards} topics={topics} search={search} />;
}

function Catalog({ cards, topics, search }: { cards: BlogCard[]; topics: string[]; search: string }) {
  const params = new URLSearchParams(search);
  const [query, setQuery] = useState('');
  const [topic, setTopic] = useState(params.get('topic') ?? BLOG_ALL_TOPICS);
  const [page, setPage] = useState(Math.max(1, Number(params.get('page')) || 1));
  const pageSize = resolvePageSize(params.get('pageSize') ?? undefined);

  const needle = query.trim().toLowerCase();
  const matches = cards.filter(
    (card) =>
      (topic === BLOG_ALL_TOPICS || card.topic === topic) &&
      (needle === '' || `${card.title} ${card.description}`.toLowerCase().includes(needle)),
  );
  const pageCount = blogPageCount(matches.length, pageSize);
  const current = Math.min(page, pageCount);
  const [from, to] = blogPageRange(current, pageSize);
  const pageCards = matches.slice(from, to);
  // The featured card is the first card of page 1; featured and grid count together toward the page size.
  const featured = current === 1 ? pageCards[0] : undefined;
  const grid = featured ? pageCards.slice(1) : pageCards;

  // Filters and pages live in the URL via replaceState (no navigation, no scroll jump); page 1 has no param.
  const go = (nextTopic: string, nextPage: number) => {
    setTopic(nextTopic);
    setPage(nextPage);
    window.history.replaceState(null, '', `${window.location.pathname}${blogIndexQuery(nextTopic, nextPage)}`);
  };
  const onQuery = (value: string) => {
    setQuery(value);
    go(topic, 1);
  };
  const reset = () => {
    setQuery('');
    go(BLOG_ALL_TOPICS, 1);
  };

  // A pager item is a real link to its page (the URL keeps the topic). A click pages on the client without navigating.
  const pagerLink = (target: number, label: string | number, className: string, ariaCurrent?: 'page') => (
    <Button key={target} asChild variant="ghost" size="S" className={className} aria-current={ariaCurrent}>
      <Link href={`/blog${blogIndexQuery(topic, target)}`} onClick={(event) => { event.preventDefault(); go(topic, target); }}>
        {label}
      </Link>
    </Button>
  );

  const runKey = `${topic}|${page}|${query}`;
  return (
    <>
      <section className={styles.searchCard} aria-label="Find articles">
        <Input
          type="search"
          className={styles.searchInput}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          placeholder={`Search ${cards.length} articles by title or keyword`}
          aria-label="Search articles"
          leadingIcon={<Search size={18} aria-hidden="true" />}
        />
        <div className={styles.topicChips} role="group" aria-label="Filter by topic">
          {[BLOG_ALL_TOPICS, ...topics].map((name, index) => (
            <Button
              key={name}
              type="button"
              variant="ghost"
              size="S"
              className={styles.topicChip}
              style={{ '--i': index } as CSSProperties}
              aria-pressed={name === topic}
              onClick={() => go(name, 1)}
            >
              {name === BLOG_ALL_TOPICS ? 'All topics' : name}
            </Button>
          ))}
        </div>
      </section>

      {matches.length === 0 ? (
        <p className={styles.emptyState} role="status">
          No articles match.{' '}
          <Button type="button" variant="link" onClick={reset}>
            Reset filters
          </Button>
        </p>
      ) : (
        <section key={runKey} className={`${styles.results} ${styles.resultsIn}`} aria-label="Articles">
          {featured ? <PostCard card={featured} featured /> : null}
          {grid.length > 0 ? (
            <div className={styles.grid}>
              {grid.map((card, index) => (
                <PostCard key={card.slug} card={card} column={index % 2} />
              ))}
            </div>
          ) : null}
        </section>
      )}

      {pageCount > 1 ? (
        <Reveal as="nav" aria-label="Pagination" className={styles.pager}>
          {current === 1 ? (
            <Button type="button" variant="ghost" size="S" className={`${styles.pagerItem} ${styles.pagerEnd}`} disabled>
              Newer
            </Button>
          ) : (
            pagerLink(current - 1, 'Newer', `${styles.pagerItem} ${styles.pagerEnd}`)
          )}
          {pageItems(current, pageCount).map((item, index) =>
            item === 'gap' ? (
              <span key={`gap-${index}`} className={styles.pagerGap} aria-hidden="true">
                …
              </span>
            ) : (
              pagerLink(item, item, styles.pagerItem, item === current ? 'page' : undefined)
            ),
          )}
          {current === pageCount ? (
            <Button type="button" variant="ghost" size="S" className={`${styles.pagerItem} ${styles.pagerEnd}`} disabled>
              Older
            </Button>
          ) : (
            pagerLink(current + 1, 'Older', `${styles.pagerItem} ${styles.pagerEnd}`)
          )}
        </Reveal>
      ) : null}
    </>
  );
}
