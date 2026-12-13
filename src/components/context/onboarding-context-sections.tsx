'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { MessageSquare, RefreshCw, ScrollText, Tag, UserRound, WandSparkles, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PresetChip } from '@/components/ui/preset-chip';
import { Skeleton } from '@/components/ui/skeleton';
import { INTEREST_GROUPS } from '@/lib/context-interests/types';
import { AboutYouEditor } from './about-you-editor';
import { ContextRulesEditor } from './context-rules-editor';
import { StyleGuideEditor } from './style-guide-editor';
import { ReplySettingsForm } from '@/components/dash/feeds/reply-settings';
import type { ContextSectionsState } from './use-context-sections';
import { SectionIcon } from './section-icon';
import { ProductsBlock } from './products/products-block';
import { useProductsStatus } from './products/product-model';
import { takeProductsScroll } from './products/open-products-context';
import styles from './onboarding-context.module.css';

function SectionHeading({ icon, title, hint, className = styles.header }: { icon: LucideIcon; title: string; hint: string; className?: string }) {
  return <div className={className} data-ctx-header>
    <SectionIcon icon={icon} />
    <div><h3 className={styles.title}>{title}</h3><p className={styles.hint}>{hint}</p></div>
  </div>;
}

function Card({ label, id, children }: { label: string; id?: string; children: ReactNode }) {
  return <section id={id} className={styles.card} aria-label={label}>{children}</section>;
}

 
function FieldSkeleton({ height, footer }: { height: number; footer: ReactNode }) {
  return <div className={styles.field}>
    <Skeleton className={styles.fieldSkeleton} height={height} radius={8} />
    {footer}
  </div>;
}

/**
 * The five Context cards while `/api/context` loads: the loaded order and each card's real header, with
 * shimmer only where the user's own values render. Labels and interest chips are static copy and stay real.
 */
function ContextCardsSkeleton() {
  const t = useTranslations('dashboard.context');
  return <div className={styles.stack} aria-hidden="true" data-onboarding-context-skeleton>
    <Card label={t('aboutTitle')}>
      <div className={styles.cardStack}>
        <SectionHeading icon={UserRound} title={t('aboutTitle')} hint={t('aboutHint')} />
        <FieldSkeleton height={160} footer={<div className={styles.footer} style={{ height: 36 }} />} />
      </div>
    </Card>
    <Card label={t('styleGuideTitle')} id="style-guide">
      <div className={styles.cardStack}>
        <SectionHeading icon={WandSparkles} title={t('styleGuideTitle')} hint={t('styleGuideHint')} />
        {(['audienceLabel', 'styleLabel'] as const).map((key) => <div key={key} className={styles.field}>
          <div className={styles.fieldHead}>
            <span className={styles.label}>{t(key)}</span>
            <span className={styles.counterSlot} />
          </div>
          <Skeleton className={styles.fieldSkeleton} height={120} radius={8} />
        </div>)}
        <div className={styles.creatorsBlock}>
          <h4 className={styles.creatorsTitle}>{t('creatorsTitle')}</h4>
          <p className={styles.creatorsHint}>{t('creatorsHint')}</p>
          <Skeleton height={14} width={120} radius={6} />
        </div>
      </div>
    </Card>
    <Card label={t('rulesTitle')} id="rules">
      <div className={styles.cardStack}>
        <SectionHeading icon={ScrollText} title={t('rulesTitle')} hint={t('rulesHint')} />
        <FieldSkeleton height={160} footer={<div className={styles.footer} style={{ height: 36 }} />} />
      </div>
    </Card>
    <Card label={t('replyTitle')}>
      <div className={styles.cardStack}>
        <SectionHeading icon={MessageSquare} title={t('replyTitle')} hint={t('replyHint')} />
        <FieldSkeleton height={120} footer={<div className={styles.footer} style={{ height: 36 }} />} />
      </div>
    </Card>
    <Card label={t('products.title')} id="products">
      <Skeleton height={120} radius={8} />
    </Card>
    <Card label={t('interestsTitle')}>
      <div className={styles.interestsStack}>
        <div className={styles.interestsHead}>
          <SectionHeading icon={Tag} title={t('interestsTitle')} hint={t('interestsHint')} className={styles.headerBare} />
          <Button type="button" variant="pill" iconOnly="phone" disabled aria-busy="true" aria-label={t('refresh')}>
            <RefreshCw size={16} aria-hidden="true" /><span>{t('refresh')}</span>
          </Button>
        </div>
        <div className={styles.groupsWrap}>
          <div className={styles.groups}>
            {INTEREST_GROUPS.map((group) => <div key={group.name}>
              <h4 className={styles.groupTitle}>{t(`groups.${group.name}`)}</h4>
              <div className={styles.chips}>
                {group.labels.map((label) => <PresetChip key={label} variant="plain" label={label} selected={false} disabled />)}
              </div>
            </div>)}
          </div>
        </div>
        <div className={styles.interestsFoot}><p>{t('interestsFootnote')}</p></div>
      </div>
    </Card>
  </div>;
}

/** The Context page while its data loads: the one page skeleton, from the first frame, shared by the website and the panel. */
export function ContextSkeleton() {
  return <div className={styles.page} aria-busy="true">
    <ContextCardsSkeleton />
  </div>;
}

export function OnboardingContextSections({ activeProjectId, context }: {
  activeProjectId: string; context: ContextSectionsState;
}) {
  // A project change starts its own load: the previous project's settled flags never carry over.
  return <ContextSections key={activeProjectId} activeProjectId={activeProjectId} context={context} />;
}

/** The Context sections settle as one: the page keeps its one skeleton until About You, the Style Guide, reply settings and products have each loaded or failed, so no field resolves on its own. The real cards stay mounted, hidden, while they load. */
function ContextSections({ activeProjectId, context }: {
  activeProjectId: string; context: ContextSectionsState;
}) {
  const t = useTranslations('dashboard.context');
  const { sections, failed, inferring, saving, refresh, retry, toggleInterest } = context;
  const productsStatus = useProductsStatus();
  const [settled, setSettled] = useState({ about: false, guide: false, reply: false });
  const markSettled = useCallback((part: 'about' | 'guide' | 'reply') => setSettled((current) => current[part] ? current : { ...current, [part]: true }), []);
  const ready = settled.about && settled.guide && settled.reply && productsStatus !== 'loading';
  // Post Studio's "Open Context" asks for the products card: it exists only once the page is shown.
  useEffect(() => {
    if (ready && takeProductsScroll()) document.getElementById('products')?.scrollIntoView({ block: 'start' });
  }, [ready]);
  if (!sections) return failed ? <div className={styles.page} /> : <ContextSkeleton />;
  const selection = sections.interests.selection;
  const analysing = Boolean(selection && !selection.initialized && (inferring || selection.status === 'active'));
  return <div className={styles.page} data-onboarding-context aria-busy={!ready || undefined}>
    {ready ? null : <ContextCardsSkeleton />}
    <div hidden={!ready}>
      <div className={styles.stack}>
        <Card label={t('aboutTitle')}>
          <div className={styles.cardStack}>
            <SectionHeading icon={UserRound} title={t('aboutTitle')} hint={t('aboutHint')} />
            <AboutYouEditor key={activeProjectId} activeProjectId={activeProjectId} onSettled={() => markSettled('about')} />
          </div>
        </Card>
        <Card label={t('styleGuideTitle')} id="style-guide">
          <StyleGuideEditor key={activeProjectId} activeProjectId={activeProjectId} creators={sections.creators}
            onCreatorsChanged={() => void retry()} onSettled={() => markSettled('guide')} />
        </Card>
        <Card label={t('rulesTitle')} id="rules">
          <div className={styles.cardStack}>
            <SectionHeading icon={ScrollText} title={t('rulesTitle')} hint={t('rulesHint')} />
            <ContextRulesEditor key={activeProjectId} activeProjectId={activeProjectId} customRules={sections.customRules} />
          </div>
        </Card>
        <Card label={t('replyTitle')}>
          <div className={styles.cardStack}>
            <SectionHeading icon={MessageSquare} title={t('replyTitle')} hint={t('replyHint')} />
            <ReplySettingsForm presentation="context" onSettled={() => markSettled('reply')} />
          </div>
        </Card>
        <Card label={t('products.title')} id="products">
          <ProductsBlock />
        </Card>
        <Card label={t('interestsTitle')}>
          <div className={styles.interestsStack}>
            <div className={styles.interestsHead} data-ctx-interests-head>
              <SectionHeading icon={Tag} title={t('interestsTitle')} hint={t('interestsHint')} className={styles.headerBare} />
              <Button type="button" variant="pill" iconOnly="phone" disabled={inferring || saving || !selection}
                aria-busy={inferring} aria-label={t('refresh')} onClick={() => void refresh()}>
                <RefreshCw size={16} aria-hidden="true" /><span>{t('refresh')}</span>
              </Button>
            </div>
            <div className={styles.groupsWrap} data-ctx-groups>
              <div className={styles.groups} aria-busy={saving || analysing}>
                {INTEREST_GROUPS.map((group) => <div key={group.name}>
                  <h4 className={styles.groupTitle}>{t(`groups.${group.name}`)}</h4>
                  <div className={styles.chips}>
                    {group.labels.map((label) => {
                      const selected = selection?.labels.includes(label) ?? false;
                      return <PresetChip key={label} variant="plain" label={label} selected={selected}
                        disabled={saving || !selection} onClick={() => void toggleInterest(label)} />;
                    })}
                  </div>
                </div>)}
              </div>
            </div>
            <div className={styles.interestsFoot} data-ctx-interests-foot><p>{t('interestsFootnote')}</p></div>
          </div>
        </Card>
      </div>
    </div>
  </div>;
}
