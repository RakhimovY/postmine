'use client';

/**
 * PublicFooter - shared landing/public footer.
 *
 * reactbits footer-8 donor rebuilt on our tokens: brand column (tagline +
 * socials + language switch) on the left, three thin-ruled link columns on the
 * right (Product anchors / Resources routes / Contact), a giant outlined
 * POSTMINE wordmark across the full width, then the legal strip (rights +
 * entity left, Privacy / Terms / License right). Reused by landing + docs /
 * legal / changelog pages; in-page product anchors resolve against `home` so
 * they jump back to the landing route from a sub-page.
 *
 * Reveal attributes only ever HIDE content on the landing (html.pm-anim is
 * added by the landing's <Reveal/>); on sub-pages the footer renders static.
 */

import type { ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Logo } from '@/components/brand/logo';
import { IconGithub, IconLinkedin, IconReddit, IconX } from '@/components/app/icons';
import { FOUNDER_SITE_MARK, variantSrc } from '@/lib/public-image-variants';
import { SELF_HOST_URL, SOCIALS } from './socials';
import { useAuditNavHref, useCircleNavHref } from '@/components/twitter-roast/audit-nav';

const SOCIAL_MARKS = { github: IconGithub, x: IconX, linkedin: IconLinkedin, reddit: IconReddit };



const FREE_BADGE_STYLE: React.CSSProperties = {
  display: 'inline-block',
  marginLeft: 6,
  padding: '1px 6px',
  fontSize: 'var(--footer-badge-size, 9.5px)',
  letterSpacing: '0.06em',
  textTransform: 'uppercase',
  color: 'var(--accent)',
  border: '1px solid var(--accent)',
  background: 'var(--accent-dim)',
  borderRadius: 'var(--r-pill)',
  transform: 'translateY(-1px)',
};

export function PublicFooter({ home, bottom }: { home?: string; bottom?: ReactNode }) {
  const locale = useLocale();
  const t = useTranslations('landing.footer');
  const tNav = useTranslations('landing.nav');
  const base = home ?? `/${locale}`;
  // Handed down by the server page through AuditNavProvider; null (no
  // provider) renders no tool item.
  const auditHref = useAuditNavHref();
  const circleHref = useCircleNavHref();

  return (
    <footer className="footer" data-screen-label="Footer">
      <div className="wrap">
        <div className="ft-grid" data-reveal-group>
          <div className="ft-brand" data-reveal="up">
            <a className="logo" href={`${base}#top`} aria-label="PostMine home">
              <Logo />
            </a>
            <p className="ft-tagline">{t('tagline')}</p>
            <div className="social-row">
              {SOCIALS.map((s) => {
                const Mark = SOCIAL_MARKS[s.id];
                return (
                  <a key={s.id} href={s.url} target="_blank" rel="noopener noreferrer" aria-label={s.label} title={s.label}>
                    <Mark size={18} />
                  </a>
                );
              })}
              {/* Founder site: plain dofollow backlink at the end of the social row, same target/rel
                  as the social links. Never add nofollow, ugc or sponsored here (backlink intent). */}
              <a
                href="https://buildwithyerke.com"
                target="_blank"
                rel="noopener noreferrer"
                aria-label={t('founderSite')}
                title={t('founderSite')}
              >
                <img src={variantSrc(FOUNDER_SITE_MARK, 'webp')} width={20} height={20} alt="" loading="lazy" decoding="async" />
              </a>
            </div>
          </div>

          <div className="ft-col" data-reveal="up">
            <h4>{t('product')}</h4>
            <div className="footer-col">
              <a href={`${base}#features`}>{tNav('features')}</a>
              <a href={`/${locale}/pricing`}>{t('links.pricing')}</a>
              <a href={`${base}#faq`}>{t('links.faq')}</a>
              {
}
              {auditHref && (
                <a href={auditHref}>
                  {t('links.audit')}
                  <span style={FREE_BADGE_STYLE}>{t('links.auditFree')}</span>
                </a>
              )}
              {circleHref && (
                <a href={circleHref}>
                  {t('links.circle')}
                  <span style={FREE_BADGE_STYLE}>{t('links.auditFree')}</span>
                </a>
              )}
            </div>
          </div>

          <div className="ft-col" data-reveal="up">
            <h4>{t('resources')}</h4>
            <div className="footer-col">
              <a href={`/${locale}/docs`}>{t('links.docs')}</a>
              <a href={`/${locale}/changelog`}>{t('links.changelog')}</a>
              <a href={`/${locale}/blog`}>{tNav('blog')}</a>
              <a href={SELF_HOST_URL} target="_blank" rel="noopener noreferrer">{t('links.selfHost')}</a>
            </div>
          </div>

          <div className="ft-col" data-reveal="up">
            <h4>{t('contact')}</h4>
            <div className="footer-col">
              <a href="mailto:support@postmine.tech">support@postmine.tech</a>
            </div>
          </div>
        </div>
      </div>

      {/* giant outlined wordmark (footer-8 signature) */}
      <div className="ft-word" aria-hidden="true" data-reveal="up">
        <span>POSTMINE</span>
      </div>

      <div className="wrap">
        <div className="footer-legal">
          <span>
            {t('rights')} · {t('legal.entity')}
          </span>
          <span className="ft-legal-links">
            <a href={`/${locale}/privacy`}>{t('legal.privacy')}</a>
            <a href={`/${locale}/terms`}>{t('legal.terms')}</a>
            <a href={`/${locale}/legal`}>{t('legal.license')}</a>
            {
}
            <a href="https://postmine.uptimepage.dev" target="_blank" rel="noopener">
              {t('legal.status')}
            </a>
          </span>
        </div>
      </div>
      {bottom && <div className="ft-launches">{bottom}</div>}
    </footer>
  );
}
