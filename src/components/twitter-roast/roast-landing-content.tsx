import type { ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { FaqAccordion } from '@/components/landing/landing-sections';
import { ToolGuide, ToolGuideSection } from '@/components/landing/tool-guide';
import { ROAST_FAQ_NAMESPACE } from './roast-faq';
import styles from './roast.module.css';

type Example = { post: string; verdict: string; why: string };



export function RoastLandingContent() {
  const t = useTranslations('postAudit.guide');
  const home = `/${useLocale()}`;
  const links = {
    home: (chunks: ReactNode) => <a href={home}>{chunks}</a>,
    docs: (chunks: ReactNode) => <a href={`${home}/docs`}>{chunks}</a>,
    pricing: (chunks: ReactNode) => <a href={`${home}#pricing`}>{chunks}</a>,
    privacy: (chunks: ReactNode) => <a href={`${home}/privacy`}>{chunks}</a>,
    circle: (chunks: ReactNode) => <a href={`${home}/x-circle`}>{chunks}</a>,
  };
  const examples = t.raw('examples.items') as Example[];

  return (
    <>
      <ToolGuide label={t('label')} kicker={t('kicker')} title={t('title')} lead={t('lead')}>
        <ToolGuideSection title={t('how.title')}>
          <ol>
            {(t.raw('how.steps') as string[]).map((step) => <li key={step}>{step}</li>)}
          </ol>
        </ToolGuideSection>
        <ToolGuideSection title={t('score.title')}>
          <p><strong>{t('score.formula')}</strong></p>
          {(t.raw('score.paragraphs') as string[]).map((text) => <p key={text}>{text}</p>)}
        </ToolGuideSection>
        <ToolGuideSection title={t('examples.title')} wide>
          <p>{t('examples.note')}</p>
          <div className={styles.guideExamples}>
            {examples.map((example) => (
              <figure key={example.post} className={styles.guideExample}>
                <span className={styles.guideExampleLabel}>{t('examples.postLabel')}</span>
                <blockquote>{example.post}</blockquote>
                <figcaption>
                  <span className={styles.guideExampleVerdict} data-verdict={example.verdict}>
                    {t('examples.verdictLabel')}: <strong>{example.verdict}</strong>
                  </span>{' '}
                  {example.why}
                </figcaption>
              </figure>
            ))}
          </div>
        </ToolGuideSection>
        <ToolGuideSection title={t('limits.title')}>
          <h4>{t('limits.canTitle')}</h4>
          <ul>
            {(t.raw('limits.can') as string[]).map((item) => <li key={item}>{item}</li>)}
          </ul>
          <h4>{t('limits.cannotTitle')}</h4>
          <ul>
            {(t.raw('limits.cannot') as string[]).map((item) => <li key={item}>{item}</li>)}
          </ul>
        </ToolGuideSection>
        <ToolGuideSection title={t('next.title')}>
          <p>{t.rich('next.body', links)}</p>
          <p>{t.rich('privacy', links)}</p>
        </ToolGuideSection>
        <ToolGuideSection title={t('more.title')}>
          <p>{t.rich('more.body', links)}</p>
        </ToolGuideSection>
      </ToolGuide>
      <FaqAccordion namespace={ROAST_FAQ_NAMESPACE} id="faq" width="flush" />
    </>
  );
}
