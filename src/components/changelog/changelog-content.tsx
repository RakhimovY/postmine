'use client';

/**
 * ChangelogContent - the public changelog (Task 33).
 *
 * Ported from mockup/Changelog.html <ChangelogPage> + the CHANGELOG_COPY block in
 * mockup/assets/docs-copy.js. Copy is read verbatim from the `changelog` i18n
 * namespace. Code tokens (/api/mcp, publish_post, adapt_text) are wrapped in
 * <code>, matching the mockup `codeify`.
 */

import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { isSelfHostOriginPair } from '@/lib/csp';

interface ChangelogEntry {
  ver: string;
  date: string;
  h: string;
  items: string[];
  selfHostItem?: string;
}

function codeify(s: string): ReactNode[] {
  return s
    .split(/(\/api\/mcp|publish_post|adapt_text)/)
    .map((part, i) =>
      /^(\/api\/mcp|publish_post|adapt_text)$/.test(part) ? <code key={i}>{part}</code> : part,
    );
}

export function ChangelogContent() {
  const t = useTranslations('changelog');
  const entries = t.raw('entries') as ChangelogEntry[];

  return (
    <main className="doc-main cl-main" id="top">
      <div className="doc-kicker">{t('kicker')}</div>
      <h1>{t('title')}</h1>
      <div style={{ marginTop: 24 }}>
        {entries.map((e, i) => (
          <div className="cl-entry" key={i} data-screen-label={`Changelog: ${e.ver}`}>
            <span className="cl-ver">
              {e.ver}
              <small>{e.date}</small>
            </span>
            <div>
              <h3>{e.h}</h3>
              <ul>
                {(e.selfHostItem && isSelfHostOriginPair() ? [e.selfHostItem, ...e.items] : e.items).map((it, j) => (
                  <li key={j}>
                    <span className="cl-text">{codeify(it)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ))}
      </div>
    </main>
  );
}
