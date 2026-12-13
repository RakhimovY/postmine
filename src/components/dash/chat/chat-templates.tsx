'use client';

import { useId, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { glassTemplateIconPath } from '@/design-system/glass-icons';
import { GlassIcon } from './glass-icon';
import styles from './chat.module.css';

/**
 * The first release: the 12 core scenarios, one template each. Every other template is hidden (the empty state and the library)
 * until it is enabled here. Keys are `category/id`.
 */
const RELEASE: readonly string[] = ['Context/37', 'Create/1', 'Plan/11', 'Plan/15', 'Engage/19', 'Engage/18', 'Learn/25', 'Learn/27',
  'Create/4', 'Create/6', 'Context/38', 'Grow/36'];

/** The eight cards of the empty chat: the release's first picks, one per scenario group. */
const FEATURED = [
  ['Create', '1'], ['Plan', '11'], ['Engage', '18'], ['Engage', '19'],
  ['Learn', '25'], ['Create', '4'], ['Create', '6'], ['Context', '38'],
] as const;

type Template = { title: string; prompt: string; image: string };

/**
 * The first placeholder of a template prompt, such as "[handle]", as a range of the prompt; the "@" before it stays, so the user
 * types the handle alone. Null when the prompt has none. A template with a placeholder is put in the input for the user to fill in.
 */
export function placeholderOf(prompt: string): { start: number; end: number } | null {
  const match = /\[[^\]\n]+\]/.exec(prompt);
  return match ? { start: match.index, end: match.index + match[0].length } : null;
}

/** The empty-state starters and the "More templates" library of the release's templates, grouped by category. */
export function ChatTemplates({ onPick }: { onPick: (prompt: string) => void }) {
  const t = useTranslations('chatTemplates');
  const [open, setOpen] = useState(false);
  const libraryId = useId();
  const all = t.raw('categories') as Record<string, Record<string, Template>>;
  const groups = Object.fromEntries(Object.entries(all).map(([category, templates]) => [category,
    Object.fromEntries(Object.entries(templates).filter(([id]) => RELEASE.includes(`${category}/${id}`)))]));

  function card(id: string, template: Template) {
    return <Button key={id} type="button" variant="secondary" className={styles.templateCard} onClick={() => onPick(template.prompt)}>
      <GlassIcon src={glassTemplateIconPath(template.image)} size={20} />
      <span>{template.title}</span>
    </Button>;
  }

  return <div className={styles.starters}>
    <div className={styles.templateGrid} data-chat-templates>
      {FEATURED.map(([category, id]) => card(id, groups[category][id]))}
    </div>
    <Button type="button" variant="link" size="S" aria-expanded={open} aria-controls={libraryId} onClick={() => setOpen(!open)}>
      {t(open ? 'less' : 'more')}
      {open ? <ChevronUp size={15} aria-hidden="true" /> : <ChevronDown size={15} aria-hidden="true" />}
    </Button>
    <div className={styles.templateExpansion} id={libraryId} data-open={open || undefined} inert={!open}>
      <div className={styles.templateClip}>
        <div className={styles.templateGroups} data-chat-template-library>
          {Object.entries(groups).map(([category, templates]) => <section key={category} className={styles.templateGroup}>
            <h3>{category}<span className={styles.templateCount}>{Object.keys(templates).length}</span></h3>
            <div className={styles.templateGrid}>{Object.entries(templates).map(([id, template]) => card(id, template))}</div>
          </section>)}
        </div>
      </div>
    </div>
  </div>;
}
