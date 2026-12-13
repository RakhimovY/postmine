'use client';

/**
 * DocsContent - the Quickstart article body (Task 33).
 *
 * Copy is read from the `docs` i18n namespace so the public workflow stays
 * synchronized with the reachable Main Chat controls.
 */

import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';



export function DocsContent() {
  const t = useTranslations('docs');
  const s1Items = t.raw('s1.items') as { k: string; v: string }[];
  const s2Items = t.raw('s2.items') as string[];
  const limitsItems = t.raw('limits.items') as string[];
  const safetyItems = t.raw('safety.items') as string[];
  const freqHead = t.raw('freq.tableHead') as string[];
  const freqRows = t.raw('freq.rows') as string[][];
  const freqNotes = t.raw('freq.notes') as string[];
  const questions = t('questions');

  return (
    <main className="doc-main" id="top">
      <div className="doc-kicker">{t('kicker')}</div>
      <h1>{t('title')}</h1>
      <p className="doc-intro">{t('intro')}</p>

      {/* 1 · Connect X */}
      <section className="doc-sec">
        <h2>{t('s1.h')}</h2>
        <ul className="doc-defs">
          {s1Items.map((it) => (
            <li key={it.k}>
              <b>{it.k}</b>: {it.v}
            </li>
          ))}
        </ul>
      </section>


      {/* 2 · Create in Main Chat */}
      <section className="doc-sec">
        <h2>{t('s2.h')}</h2>
        <p>{t('s2.body')}</p>
        <ul className="limits" style={{ marginTop: 14 }}>
          {s2Items.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      </section>

      {/* 3 · Tone of voice */}
      <section className="doc-sec" data-screen-label="Docs: tone of voice">
        <h2>{t('tone.h')}</h2>
        <p>{t('tone.body')}</p>
        <p style={{ marginTop: 12 }}>{t('tone.override')}</p>
      </section>


      {/* Limits cheat-sheet */}
      <section className="doc-sec">
        <h2>{t('limits.h')}</h2>
        <ul className="limits">
          {limitsItems.map((it, i) => {
            const ci = it.indexOf(':');
            const head = ci > 0 ? it.slice(0, ci) : it;
            const tail = ci > 0 ? it.slice(ci) : '';
            return (
              <li key={i}>
                <b style={{ color: 'var(--text)' }}>{head}</b>
                {tail}
              </li>
            );
          })}
        </ul>
      </section>

      {/* Posting limits and frequency */}
      <section className="doc-sec" data-screen-label="Docs: posting limits">
        <h2>{t('freq.h')}</h2>
        <p>{t('freq.body')}</p>
        <table className="doc-table">
          <thead>
            <tr>
              {freqHead.map((h, i) => (
                <th key={i}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {freqRows.map((r, i) => (
              <tr key={i}>
                <td>
                  <b>{r[0]}</b>
                </td>
                <td className="mono">{r[1]}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <ul className="limits" style={{ marginTop: 16 }}>
          {freqNotes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      </section>

      {/* Account safety */}
      <section className="doc-sec" data-screen-label="Docs: account safety">
        <h2>{t('safety.h')}</h2>
        <ul className="limits">
          {safetyItems.map((it, i) => (
            <li key={i}>{it}</li>
          ))}
        </ul>
      </section>

      {/* Plans and billing */}
      <section className="doc-sec" data-screen-label="Docs: billing">
        <h2>{t('billing.h')}</h2>
        <p>{t('billing.body')}</p>
        <ul className="limits" style={{ marginTop: 14 }}>
          <li>{t('billing.allowances')}</li>
          <li>{t('billing.payment')}</li>
        </ul>
        <p style={{ marginTop: 12 }}>
          {t('billing.termsPre')}
          <Link href="/terms">{t('billing.termsLink')}</Link>
          {t('billing.termsPost')}
        </p>
      </section>

      { }
      <section className="doc-sec" data-screen-label="Docs: free tools">
        <h2>{t('tools.h')}</h2>
        <p>
          {t.rich('tools.body', {
            roast: (chunks) => <Link href="/twitter-roast">{chunks}</Link>,
            circle: (chunks) => <Link href="/x-circle">{chunks}</Link>,
          })}
        </p>
      </section>

      <p style={{ marginTop: 36, fontSize: 14, color: 'var(--muted)' }}>
        {questions.replace('support@postmine.tech', '')}
        <a href="mailto:support@postmine.tech">support@postmine.tech</a>
      </p>
    </main>
  );
}
