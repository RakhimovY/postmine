'use client';




import { useTranslations } from 'next-intl';

export function BillingPolicyNotice() {
  const t = useTranslations('legal');
  return (
    <>
      {t('billingPolicy.text')}{' '}
      <a href={t('billingPolicy.linkHref')}>{t('billingPolicy.linkLabel')}</a>
    </>
  );
}
