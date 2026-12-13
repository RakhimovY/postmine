import { featureShot } from '@/lib/public-image-variants';
import { ResponsiveShot } from './responsive-shot';
import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { PublicContainer } from '@/components/ui/public-container';
import { Button } from '@/components/ui/button';
import { extensionInstallUrl } from '@/lib/extension-availability';

const accent = (chunks: ReactNode) => <span className="rbp-copy-accent">{chunks}</span>;

const FEATURES = ['home', 'mentions', 'myReplies', 'queue', 'analytics', 'feeds', 'composer', 'voice', 'products'] as const;



const SHOT_SLUG: Record<(typeof FEATURES)[number], string> = {
  home: 'home',
  feeds: 'feeds',
  mentions: 'mentions',
  myReplies: 'my-replies',
  queue: 'queue',
  analytics: 'analytics',
  composer: 'context',
  voice: 'voice',
  products: 'products',
};

export type FeatureItem = {
  key: string;
  /** Illustration slug, one per feature and the extension item. */
  slug: string;
  title: ReactNode;
  description: string;
  alt: string;
  cta: ReactNode;
};

/** The landing feature items (copy, screenshot slug, optional CTA); `withExtension` appends the extension item when a store URL exists. */
export function useFeatureItems(withExtension: boolean): FeatureItem[] {
  const t = useTranslations('landing.featureSections');
  const extensionUrl = withExtension ? extensionInstallUrl() : null;
  const items: FeatureItem[] = FEATURES.map((feature) => ({
    key: feature,
    slug: SHOT_SLUG[feature],
    title: t.rich(`items.${feature}.title`, { accent }),
    description: t(`items.${feature}.description`),
    alt: t.raw(`items.${feature}.title`).replace(/<\/?accent>/g, ''),
    cta: null,
  }));
  if (extensionUrl) {
    items.push({
      key: 'extension',
      slug: 'extension',
      title: t.rich('items.extension.title', { accent }),
      description: t('items.extension.description'),
      alt: t('items.extension.alt'),
      cta: (
        <Button asChild>
          <a href={extensionUrl} target="_blank" rel="noopener noreferrer">{t('items.extension.cta')}</a>
        </Button>
      ),
    });
  }
  return items;
}

/**
 * Feature sections in the Linear homepage rhythm: each feature is a block with a thin top rule,
 * a two-column header (title left, description right) and a zoomed illustration that overlaps the
 * header and dissolves into the page through CSS mask fades on all four sides. The section appears
 * once on first scroll-in (shared Reveal). Dark and light crops are both in the DOM; the CSS shows
 * the active one. The section carries the `features` anchor.
 *
 * The full landing appends the extension item when `extensionInstallUrl()` returns a store URL.
 * The compact pages show neither. The extension item's CTA is the optional slot under its description.
 */
export function FeatureSections({ density = 'default' }: { density?: 'default' | 'compact' }) {
  const items = useFeatureItems(density === 'default');
  return (
    <PublicContainer as="section" id="features" width={density === 'compact' ? 'flush' : 'wide'} className={`rbp-feature-sections${density === 'compact' ? ' rbp-feature-sections--compact' : ''}`}>
      {items.map((item) => (
        <article key={item.key} className="rbp-feature" data-reveal="up">
          <div className="rbp-feature__head">
            <div>
              <h3 className="rbp-feature__title">{item.title}</h3>
            </div>
            <p className="rbp-feature__copy">{item.description}</p>
            {item.cta && <div className="rbp-feature__cta">{item.cta}</div>}
          </div>
          <figure className="rbp-feature__media">
            <ResponsiveShot
              image={featureShot(item.slug, 'dark')}
              alt={item.alt}
              sizes="(max-width: 1040px) 100vw, 1344px"
              pictureClassName="rbp-feature__shot-dark"
              deferred
              afterFirstScreen
            />
            <ResponsiveShot
              image={featureShot(item.slug, 'light')}
              alt={item.alt}
              sizes="(max-width: 1040px) 100vw, 1344px"
              pictureClassName="rbp-feature__shot-light"
              deferred
              afterFirstScreen
            />
          </figure>
        </article>
      ))}
    </PublicContainer>
  );
}
