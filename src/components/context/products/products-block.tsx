'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Package, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import feedStyles from '@/components/dash/feeds/feeds.module.css';
import { PackageIcon } from '@/components/ui/package-icon';
import { Skeleton } from '@/components/ui/skeleton';
import { PRODUCT_LIMIT } from '@/lib/products/shared';
import { SectionIcon } from '../section-icon';
import contextStyles from '../onboarding-context.module.css';
import { addProduct, useProducts, useProductsStatus } from './product-model';
import { ProductRow } from './product-row';
import { ProductUrlInput, useProductUrl } from './product-url';
import styles from './products.module.css';

/** The "Your products" block of Context: the header with the count and Add new product, then every product always open. */
export function ProductsBlock() {
  const t = useTranslations('dashboard.context.products');
  const products = useProducts();
  const status = useProductsStatus();
  const [adding, setAdding] = useState(false);
  const url = useProductUrl();
  const full = products.length >= PRODUCT_LIMIT;

  const submit = async () => {
    const site = url.check();
    if (!site) return;
    if (!(await addProduct(site))) return;
    url.reset();
    setAdding(false);
  };

  return <div className={styles.block}>
    {products.length === 0 ? null : <div className={contextStyles.header}>
      <SectionIcon icon={Package} />
      <div className={contextStyles.headerText}>
        <h3 className={contextStyles.title}>{t('headerTitle', { count: products.length, limit: PRODUCT_LIMIT })}</h3>
        <p className={contextStyles.hint}>{t('hint')}</p>
      </div>
      <Hint label={t('addLimit')} disabled={!full}>
        <span className={styles.addSlot}>
          <Button variant="cta" size="S" disabled={full} onClick={() => setAdding(true)}><Plus size={14} aria-hidden="true" /><span>{t('addNew')}</span></Button>
        </span>
      </Hint>
    </div>}
    <div className={styles.body}>
      {status === 'loading' ? <Skeleton height={120} radius={8} /> : null}
      {status === 'ready' && products.length === 0 ? <div className={styles.emptyBlock}>
        <div className={feedStyles.chooserIcon}><PackageIcon size={32} /></div>
        <h3 className={feedStyles.chooserTitle}>{t('empty.title')}</h3>
        <p className={feedStyles.chooserDescription}>{t('empty.body')}</p>
        <div className={feedStyles.chooserForm}>
          <ProductUrlInput url={url} onSubmit={() => void submit()} chooser />
          <Button variant="cta" className={feedStyles.chooserPrimary} onClick={() => void submit()}><span>{t('add')}</span></Button>
        </div>
      </div> : null}
      {adding ? <div className={styles.addRow}>
        <ProductUrlInput url={url} onSubmit={() => void submit()} />
        <Button variant="primary" size="S" onClick={() => void submit()}><span>{t('addItem')}</span></Button>
        <Button variant="ghost" size="S" onClick={() => { url.reset(); setAdding(false); }}><span>{t('cancel')}</span></Button>
      </div> : null}
      {products.map((product) => <ProductRow key={product.id} product={product} />)}
    </div>
  </div>;
}
