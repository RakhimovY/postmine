'use client';

import { useEffect, useState } from 'react';
import Image from 'next/image';
import { useTranslations } from 'next-intl';
import { RefreshCw, Star, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';
import { Hint } from '@/components/ui/tooltip';
import { TruncatedText } from '@/components/ui/truncated-text';
import { notify } from '@/lib/toast';
import type { Product, ReadStatus } from '@/lib/products/shared';
import { removeProduct, setMainProduct, startRefresh } from './product-model';
import { ProductCard } from './product-card';
import styles from './products.module.css';

/** One read-failure toast per product and failure: the toast is the error, the card line keeps the state. */
export function useReadFailureToast(id: string, status: ReadStatus) {
  const t = useTranslations('dashboard.context.products');
  useEffect(() => {
    if (status === 'failed') notify({ type: 'error', title: t('readFailedToast'), id: `product-read-${id}` });
  }, [id, status, t]);
}

/** The product's logo (its site favicon, A1); the PostMine icon when there is none or the image fails to load. */
export function ProductLogo({ src, className }: { src: string | null; className: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const url = src && src !== failedSrc ? src : '/icons/icon-192.png';
  return <Image src={url} alt="" width={28} height={28} unoptimized className={className} onError={() => setFailedSrc(src)} />;
}

/**
 * An always-open product in its own inset container: the header (the app icon, the name, the one-line subtitle, the status
 * chip while reading or after a failed read, and at the right edge Refresh, Main and Delete as icon-only ghost buttons) above
 * the card. Delete asks for confirmation in a Modal.
 */
export function ProductRow({ product }: { product: Product }) {
  const t = useTranslations('dashboard.context.products');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const status = product.readStatus;
  useReadFailureToast(product.id, status);
  const name = product.name || product.host;
  const showStatus = status === 'reading' || status === 'failed';
  return <div className={styles.row}>
    <div className={styles.rowHead}>
      <ProductLogo src={product.logoUrl} className={styles.logoImage} />
      <div className={styles.rowText}>
        <TruncatedText text={name} className={styles.rowName}>{name}</TruncatedText>
        {status !== 'reading' && product.subtitle ? <TruncatedText text={product.subtitle} className={styles.rowLine}>{product.subtitle}</TruncatedText> : null}
      </div>
      {showStatus ? <span className={styles.status} data-phase={status}>{t(`status.${status}`)}</span> : null}
      <div className={styles.rowActions}>
        <Hint label={t('refresh')}>
          <Button variant="icon" iconOnly aria-label={t('refresh')} disabled={status === 'reading'} onClick={() => void startRefresh(product.id)}>
            <RefreshCw size={16} aria-hidden="true" />
          </Button>
        </Hint>
        <Hint label={product.main ? t('mainLabel') : t('makeMain')}>
          <Button variant="icon" iconOnly aria-label={product.main ? t('mainLabel') : t('makeMain')} aria-pressed={product.main}
            onClick={() => setMainProduct(product.id)}>
            <Star size={16} aria-hidden="true" className={product.main ? styles.mainStar : styles.idleStar} />
          </Button>
        </Hint>
        <Hint label={t('delete')}>
          <Button variant="icon" iconOnly aria-label={t('delete')} className={styles.removeButton} onClick={() => setConfirmDelete(true)}>
            <X size={16} aria-hidden="true" className={styles.removeIcon} />
          </Button>
        </Hint>
      </div>
    </div>
    <ProductCard product={product} />
    <Modal open={confirmDelete} title={t('deleteTitle')} onClose={() => setConfirmDelete(false)} closeLabel={t('cancel')}
      footer={<>
        <Button variant="ghostDanger" size="S" onClick={() => setConfirmDelete(false)}><span>{t('cancel')}</span></Button>
        <Button variant="danger" size="S" onClick={() => removeProduct(product.id)}><span>{t('deleteConfirm')}</span></Button>
      </>}>
      <p className={styles.hint}>{t('deleteBody')}</p>
    </Modal>
  </div>;
}
