import type { ReactNode } from 'react';
import { PublicContainer } from '@/components/ui/public-container';
import styles from './tool-guide.module.css';



export function ToolGuide({
  label,
  kicker,
  title,
  lead,
  children,
}: {
  label: string;
  kicker: string;
  title: string;
  lead: ReactNode;
  children: ReactNode;
}) {
  return (
    <PublicContainer as="section" width="flush" className={styles.guide} aria-label={label}>
      <p className={styles.kicker}>{kicker}</p>
      <h2 className={styles.title}>{title}</h2>
      <p className={styles.lead}>{lead}</p>
      <div className={styles.sections}>{children}</div>
    </PublicContainer>
  );
}

/** One titled section of a ToolGuide: an H3 and its body (paragraphs, lists, figures). `wide` spans both columns. */
export function ToolGuideSection({ title, wide = false, children }: { title: string; wide?: boolean; children: ReactNode }) {
  return (
    <section className={wide ? `${styles.section} ${styles.wide}` : styles.section}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      {children}
    </section>
  );
}
