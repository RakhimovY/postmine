import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import { splitHeading } from '@/lib/blog/headings';
import { Link } from '@/i18n/navigation';
import { Callout, Chart, Loop, Note, ProductCta, ProsCons, Sources, Steps, Table, XPost } from './mdx-blocks';
import { Figure, Video } from './mdx-client';
import { RateCalculator } from './rate-calculator';
import { Stats, Timeline } from './stats-timeline';
import { PullQuote, RevealHeading } from './motion/text-motion';
import { Highlight } from './motion/highlight';
import { Typed } from './motion/typed-text';
import { Compare } from './motion/compare';
import styles from './blog.module.css';

/** Article H2s carry the id the table of contents links to (an explicit "[#slug]" wins); plain-text H2s get the word reveal. */
function H2({ children }: { children?: ReactNode }) {
  const { label, id } = splitHeading(String(children));
  if (typeof children === 'string') return <RevealHeading id={id} text={label} />;
  return (
    <h2 id={id} className={styles.h2}>
      {children}
    </h2>
  );
}

/** H3: an explicit "[#slug]" id becomes the anchor; the visible text is the label. */
function H3({ children }: { children?: ReactNode }) {
  if (typeof children !== 'string') return <h3 className={styles.h3}>{children}</h3>;
  const { label, id } = splitHeading(children);
  return (
    <h3 id={id} className={styles.h3}>
      {label}
    </h3>
  );
}

/** An in-article link to another post (`/en/blog/<slug>`) opens through the i18n Link (prefetch on). Other links stay plain anchors. */
const ARTICLE_HREF = /^\/en(\/blog\/[a-z0-9-]+)$/;

function ArticleAnchor({ href = '', ...props }: ComponentPropsWithoutRef<'a'>) {
  const article = ARTICLE_HREF.exec(href);
  if (!article) return <a href={href} {...props} />;
  return <Link href={article[1]} {...props} />;
}

/** `<Mark type="underline">` (hand-drawn underline) or `<Mark type="marker">`. `**text**` is the marker. */
function Mark({ type = 'underline', children }: { type?: 'marker' | 'underline'; children: ReactNode }) {
  return <Highlight type={type}>{children}</Highlight>;
}

/** Components available to every blog MDX file. */
export const blogComponents = {
  h2: H2,
  h3: H3,
  a: ArticleAnchor,
  blockquote: PullQuote,
  strong: Highlight,
  Mark,
  Table,
  Callout,
  Chart,
  XPost,
  Steps,
  Loop,
  Stats,
  Timeline,
  Typed,
  Compare,
  ProsCons,
  Sources,
  ProductCta,
  Figure,
  Video,
  RateCalculator,
  Note,
};
