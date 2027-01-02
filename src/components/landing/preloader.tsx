'use client';

import { useEffect } from 'react';
import { useTranslations } from 'next-intl';

const BOXES = 10;

/**
 * Preloader - the branded curtain of the dashboard route's loading.tsx. It paints at once, the boxes sweep as an
 * honest indeterminate "working" signal, and it stays until React unmounts loading.tsx when the real page streams in.
 */
export function Preloader() {
  const t = useTranslations('landing.preloader');

  // Lock the page scroll while the curtain is on screen.
  useEffect(() => {
    const prev = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    return () => {
      document.documentElement.style.overflow = prev;
    };
  }, []);

  return (
    <div className="pm-preloader" aria-hidden="true" data-click-spark="off">
      <div className="pm-note pm-note-tr mono">
        {t('madePre')} <span className="pm-heart">&#9829;</span> {t('madePost')}
      </div>
      <div className="pm-note pm-note-bl mono">
        {t('copilot')}
        <br />
        <br />
        PostMine &middot; 2027
      </div>
      <div className="pm-note pm-note-br">
        <div className="pm-note-h mono">{t('waitHead')}</div>
        <p>{t('waitBody')}</p>
      </div>
      <div className="pm-loader-card">
        <div className="pm-loader-head mono">
          <span>{t('loader')}</span>
          <span className="pm-loader-chrome">
            <i />
            <i />
          </span>
        </div>
        <div className="pm-loader-boxes">
          {Array.from({ length: BOXES }).map((_, i) => (
            <span key={i} className="pm-loader-box" style={{ animationDelay: `${i * 90}ms` }} />
          ))}
        </div>
        <div className="pm-loader-foot mono">
          <span className="pm-loader-status">{t('status.workspace')}</span>
        </div>
      </div>
    </div>
  );
}
