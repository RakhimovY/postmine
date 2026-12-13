import type { ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { FaqAccordion } from '@/components/landing/landing-sections';
import { ToolGuide, ToolGuideSection } from '@/components/landing/tool-guide';
import { scoreCircle } from '@/lib/x-circle/score';
import type { Interaction } from '@/lib/x-circle/types';
import { LiveCircle } from './live-circle';
import { X_CIRCLE_FAQ_NAMESPACE } from './x-circle-faq';
import styles from './x-circle.module.css';

const DAY = 86_400;
/** A fixed clock for the synthetic example, so its ranking never drifts between renders. */
export const EXAMPLE_NOW = 1_800_000_000;

const times = (
  count: number,
  handle: string,
  direction: Interaction['direction'],
  kind: Interaction['kind'],
  daysAgo = 0,
): Interaction[] =>
  Array.from({ length: count }, (_, index) => ({
    tweetId: `${handle}-${direction}-${kind}-${daysAgo}-${index}`,
    other: { handle, name: handle, avatar: '' },
    direction,
    kind,
    at: EXAMPLE_NOW - daysAgo * DAY,
  }));

/**
 * Invented interactions (no real account) scored by the SAME `scoreCircle` the tool runs, so the
 * example ranking is exactly what the algorithm produces. person_a and person_b are the two
 * people of the worked example in the guide copy.
 */
export const EXAMPLE_INTERACTIONS: Interaction[] = [
  ...times(2, 'person_a', 'out', 'reply'),
  ...times(1, 'person_a', 'in', 'reply', 30),
  ...times(4, 'person_b', 'in', 'mention'),
  ...times(2, 'person_c', 'out', 'quote'),
  ...times(2, 'person_c', 'in', 'reply'),
  ...times(3, 'person_d', 'out', 'repost'),
  ...times(1, 'person_e', 'out', 'reply'),
  ...times(1, 'person_e', 'in', 'reply', 60),
  ...times(2, 'person_f', 'out', 'mention'),
  ...times(2, 'person_f', 'in', 'mention'),
  ...times(1, 'person_g', 'in', 'quote'),
  ...times(1, 'person_h', 'out', 'reply', 30),
];



export function XCircleLandingContent() {
  const t = useTranslations('xCircle.guide');
  const home = `/${useLocale()}`;
  const links = {
    home: (chunks: ReactNode) => <a href={home}>{chunks}</a>,
    docs: (chunks: ReactNode) => <a href={`${home}/docs`}>{chunks}</a>,
    pricing: (chunks: ReactNode) => <a href={`${home}#pricing`}>{chunks}</a>,
    privacy: (chunks: ReactNode) => <a href={`${home}/privacy`}>{chunks}</a>,
    roast: (chunks: ReactNode) => <a href={`${home}/twitter-roast`}>{chunks}</a>,
  };
  const members = scoreCircle(EXAMPLE_INTERACTIONS, EXAMPLE_NOW);
  const owner = { handle: t('example.owner'), name: t('example.owner'), avatar: '' };

  return (
    <>
      <ToolGuide label={t('label')} kicker={t('kicker')} title={t('title')} lead={t('lead')}>
        <ToolGuideSection title={t('how.title')}>
          <ol>
            {(t.raw('how.steps') as string[]).map((step) => <li key={step}>{step}</li>)}
          </ol>
        </ToolGuideSection>
        <ToolGuideSection title={t('ranking.title')}>
          <ul>
            {(t.raw('ranking.items') as string[]).map((item) => <li key={item}>{item}</li>)}
          </ul>
          <h4>{t('ranking.exampleTitle')}</h4>
          <p>{t('ranking.example')}</p>
        </ToolGuideSection>
        <ToolGuideSection title={t('example.title')} wide>
          <p>{t('example.note')}</p>
          <div className={styles.example}>
            <div className={`${styles.square} ${styles.exampleSquare}`}>
              <LiveCircle owner={owner} members={members} label={t('example.imageAlt')} />
            </div>
            <div>
              <h4>{t('example.rankingTitle')}</h4>
              <ol>
                {members.map((member) => (
                  <li key={member.handle}>
                    @{member.handle}: {member.score.toFixed(1)}
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </ToolGuideSection>
        <ToolGuideSection title={t('notShown.title')}>
          <ul>
            {(t.raw('notShown.items') as string[]).map((item) => <li key={item}>{item}</li>)}
          </ul>
        </ToolGuideSection>
        <ToolGuideSection title={t('oldCircle.title')}>
          <p>{t('oldCircle.body')}</p>
        </ToolGuideSection>
        <ToolGuideSection title={t('data.title')}>
          <p>{t.rich('data.body', links)}</p>
        </ToolGuideSection>
        <ToolGuideSection title={t('next.title')}>
          <p>{t.rich('next.body', links)}</p>
        </ToolGuideSection>
        <ToolGuideSection title={t('more.title')}>
          <p>{t.rich('more.body', links)}</p>
        </ToolGuideSection>
      </ToolGuide>
      <FaqAccordion namespace={X_CIRCLE_FAQ_NAMESPACE} id="faq" width="flush" />
    </>
  );
}
