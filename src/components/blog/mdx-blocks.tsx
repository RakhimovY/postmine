import type { ReactNode } from 'react';
import Link from 'next/link';
import { ArrowDown, ArrowRight, CornerDownLeft, Lightbulb, TriangleAlert } from 'lucide-react';
import { ProsConsSlider } from './mdx-client';
import { IconArrowR, IconXLogo } from '@/components/app/icons';
import { FaqRows } from '@/components/landing/landing-sections';
import { LinkPendingSpinner } from '@/components/public/link-pending';
import { formatDate } from './post-card';
import { ChartBars, type ChartDatum } from './chart-bars';
import styles from './blog.module.css';
import { Reveal } from './motion/reveal';
import { ScrambleLabel } from './motion/hypertext';
import { TypedText } from './motion/typed-text';
import { TypeGroup } from './motion/typed';
import { MOTION } from './motion/tokens';

/** Start times inside the table's TypeGroup: the caption first, then the header cells, then each body row (120ms apart). */
function tableTiming(caption: string | undefined, head: string[], rows: string[][]) {
  const cellMs = (text: string) => Math.min([...text].length * MOTION.cellCharMs, MOTION.cellCapMs);
  const headStart = caption ? Math.min([...caption].length * MOTION.typeCharMs, MOTION.typeCapMs) : 0;
  const headEnd = headStart + Math.max(0, ...head.map(cellMs));
  return { headStart, rowStart: rows.map((_, index) => headEnd + index * MOTION.tableRowGapMs) };
}

/** `[label](url)` inside a table cell string; the URL may hold one level of parentheses. http(s) becomes an anchor, any other URL keeps only its label. */
const CELL_LINK = /\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g;

export function Table({ caption, head, rows }: { caption?: string; head: string[]; rows: string[][] }) {
  const timing = tableTiming(caption, head, rows);
  // A cell with links renders static text plus real anchors (typing would spell out the markup); plain cells keep typing.
  const cell = (text: string, delayMs: number) => {
    if (!text.includes('](')) {
      return <TypedText text={text} as="span" charMs={MOTION.cellCharMs} capMs={MOTION.cellCapMs} delayMs={delayMs} />;
    }
    const parts: ReactNode[] = [];
    let last = 0;
    for (const match of text.matchAll(CELL_LINK)) {
      if (match.index > last) parts.push(text.slice(last, match.index));
      const [whole, label, url] = match;
      parts.push(/^https?:\/\//.test(url) ? <a key={match.index} href={url}>{label}</a> : label);
      last = match.index + whole.length;
    }
    if (last < text.length) parts.push(text.slice(last));
    return <span>{parts}</span>;
  };
  return (
    <TypeGroup className={styles.tableScroll} data-blog-block="table">
      <table className={styles.table}>
        {caption ? (
          <caption>
            <TypedText text={caption} as="span" />
          </caption>
        ) : null}
        <thead>
          <tr>
            {head.map((text) => (
              <th key={text} scope="col">
                {cell(text, timing.headStart)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={row.join('|')}>
              {row.map((text, index) =>
                index === 0 ? (
                  <th key={`${index}-${text}`} scope="row">
                    {cell(text, timing.rowStart[rowIndex])}
                  </th>
                ) : (
                  <td key={`${index}-${text}`}>{cell(text, timing.rowStart[rowIndex])}</td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </TypeGroup>
  );
}

export function Callout({ type, children }: { type: 'tip' | 'warning'; children: ReactNode }) {
  const tip = type === 'tip';
  const Icon = tip ? Lightbulb : TriangleAlert;
  return (
    <Reveal as="aside" className={`${styles.callout} ${tip ? styles.calloutTip : styles.calloutWarning}`} data-blog-block="callout">
      <Icon size={20} aria-hidden="true" />
      <div className={styles.calloutBody}>
        <p className={styles.calloutTitle}>{tip ? 'Tip' : 'Warning'}</p>
        {children}
      </div>
    </Reveal>
  );
}

export function Chart({ title, data }: { title: string; data: ChartDatum[] }) {
  return <ChartBars title={title} data={data} />;
}

/** A post card from X: the author's avatar, name, handle, date, text and a link to the original. No X widget script. */
export function XPost({
  author,
  handle,
  avatar,
  date,
  url,
  children,
}: {
  author: string;
  handle: string;
  avatar: string;
  date?: string;
  url?: string;
  children: ReactNode;
}) {
  return (
    <article className={styles.xpost} data-blog-block="xpost" aria-label={`Post by ${author}`}>
      <header className={styles.xpostHead}>
        <img className={styles.authorMark} src={avatar} alt="" />
        <p className={styles.xpostIdentity}>
          <span className={styles.xpostName}>{author}</span> <span className={styles.xpostHandle}>{handle}</span>
          {date ? <span className={styles.xpostHandle}> · {formatDate(date)}</span> : null}
        </p>
        <IconXLogo size={18} className={styles.xpostLogo} />
      </header>
      <div className={styles.xpostText}>{children}</div>
      {url ? (
        <a className={styles.xpostLink} href={url} target="_blank" rel="noopener noreferrer">
          View the original post on X
        </a>
      ) : null}
    </article>
  );
}

/** Numbered timeline: wrap a markdown ordered list. */
export function Steps({ children }: { children: ReactNode }) {
  return (
    <div className={styles.steps} data-blog-block="steps">
      {children}
    </div>
  );
}

export function ProsCons({ pros, cons }: { pros: string[]; cons: string[] }) {
  return <ProsConsSlider pros={pros} cons={cons} />;
}

export type LoopStep = { title: string; text: string };

/** Loop: a short process of 3-5 steps, each a title and one line; one step highlighted; cards stack on phone. */
export function Loop({ label, steps, highlight, note }: { label: string; steps: LoopStep[]; highlight: number; note: string }) {
  return (
    <section className={styles.loop} data-blog-block="loop" aria-label={label}>
      <ScrambleLabel className={styles.loopLabel} text={label} />
      <ol className={styles.loopRow}>
        {steps.map((step, index) => (
          <li key={step.title} className={index + 1 === highlight ? styles.loopStepHot : styles.loopStep}>
            <span className={styles.loopNum}>{index + 1}</span>
            <p className={styles.loopTitle}>{step.title}</p>
            <p className={styles.loopText}>{step.text}</p>
            {index < steps.length - 1 ? (
              <>
                <ArrowRight size={18} aria-hidden="true" className={styles.loopArrowRight} />
                <ArrowDown size={18} aria-hidden="true" className={styles.loopArrowDown} />
              </>
            ) : null}
          </li>
        ))}
      </ol>
      <p className={styles.loopNote}>{note}</p>
    </section>
  );
}

export type FaqItem = { q: string; a: string };

/** FAQ: the landing's numbered question rows, fed by the article's own questions (no landing heading, no reveal). */
export function FAQ({ items }: { items: FaqItem[] }) {
  return (
    <Reveal as="section" className={styles.faq} data-blog-block="faq">
      <FaqRows items={items} reveal={false} />
    </Reveal>
  );
}

/** Sources: a quiet footer list under a hairline, muted and small. */
export function Sources({ checked, children }: { checked: string; children: ReactNode }) {
  return (
    <Reveal as="section" className={styles.sources} data-blog-block="sources">
      <ScrambleLabel className={styles.sourcesLabel} text={`Sources, checked ${checked}`} />
      <div>{children}</div>
    </Reveal>
  );
}

/** The landing hero button (same classes, arrow and shimmer as LandingCta), used by every blog CTA. */
export function BlogCtaButton({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link className="btn btn-primary hero-url-busy-icon" href={href}>
      {children}
      <IconArrowR size={16} />
      <LinkPendingSpinner />
    </Link>
  );
}

/** Inline product CTA: a compact row, logo and one line of text, the landing button on the right (stacks on phone). */
export function ProductCta({ children }: { children: ReactNode }) {
  return (
    <aside className={styles.productCta} data-blog-block="product-cta">
      <p className={styles.productCtaText}>
        <img className={styles.authorMark} src="/brand/tunnel-light/mark-128.webp" alt="" />
        {children}
      </p>
      <BlogCtaButton href="/en">Try PostMine</BlogCtaButton>
    </aside>
  );
}

/** A founder margin note: one short aside in the handwritten accent font, with an arrow. The arrow draws and the text types in at the same moment. Never for body text. */
export function Note({ children }: { children: ReactNode }) {
  return (
    <TypeGroup as="aside" className={styles.note} data-blog-block="note">
      <CornerDownLeft size={24} aria-hidden="true" className={styles.noteArrow} />
      {typeof children === 'string' ? (
        <TypedText text={children} as="p" className={styles.noteText} capMs={MOTION.typeNoteCapMs} />
      ) : (
        <p className={styles.noteText}>{children}</p>
      )}
    </TypeGroup>
  );
}
