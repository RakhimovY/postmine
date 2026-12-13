/** Public MCP client guide. Copy lives in the docs.agents message namespace. */

import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations, setRequestLocale } from 'next-intl/server';
import { AUTHORIZATION, claudeCodeCommand, claudeDesktopConfig } from '@/components/docs/mcp-examples';
import { PublicFrame } from '@/components/public/public-frame';
import { AuditNavProvider } from '@/components/twitter-roast/audit-nav';
import { CHAT_CONFIRMED_ACTIONS, CHAT_CONFIRM_TOOL_OF, CHAT_CONFIRM_TOOLS } from '@/lib/chat/catalog';
import { isSelfHostOriginPair } from '@/lib/csp';
import { seoAlternates } from '@/lib/seo-alternates';
import styles from './agents.module.css';

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: 'docs.agents' });
  return { title: t('title'), description: t(isSelfHostOriginPair() ? 'localIntro' : 'intro'), alternates: seoAlternates('/docs/agents') };
}

// Render the public names without loading the server handlers. The render test checks each group against mcpRegistry.
const toolGroups = (selfHost: boolean) => [
  {
    title: 'readTitle', body: 'readBody',
    names: ['credits_get', 'limits_get', 'billing_get', 'context_get', 'context_history', 'posts_list', 'post_get',
      'queue_get', 'writers_list', 'studio_posts_list', 'run_get', 'feeds_list', 'mentions_list', 'mentions_unreplied',
      'my_replies_list', 'reply_targets_find', 'analytics_overview', 'analytics_series', 'analytics_posts',
      'author_analysis', 'bangers_search', 'memory_list', 'media_list'],
  },
  {
    title: 'directTitle', body: 'directBody',
    names: ['draft_create', 'thread_create', ...(selfHost ? [] : ['schedule_one']), 'studio_posts_create', 'post_remix', 'feeds_refresh',
      'mentions_sync', ...CHAT_CONFIRMED_ACTIONS],
  },
  { title: 'previewTitle', body: selfHost ? 'localPreviewBody' : 'previewBody', names: Object.keys(CHAT_CONFIRM_TOOL_OF) },
  { title: 'confirmTitle', body: selfHost ? 'localConfirmBody' : 'confirmBody',
    names: CHAT_CONFIRM_TOOLS.filter((name) => !selfHost || name !== 'schedule_confirm') },
] as const;

export default async function AgentsDocsPage({ params }: Props) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations('docs.agents');
  const tMcp = await getTranslations('dashboard.account.mcp');
  const selfHost = isSelfHostOriginPair();
  const server = selfHost ? 'http://localhost:3004/api/mcp' : 'https://postmine.tech/api/mcp';
  const cursor = `{
  "mcpServers": {
    "postmine": {
      "url": "${server}",
      "headers": { "Authorization": "${AUTHORIZATION}" }
    }
  }
}`;

  return (
    <AuditNavProvider href={`/${locale}/twitter-roast`} circleHref={`/${locale}/x-circle`}>
      <PublicFrame label={t('title')} home={`/${locale}`}>
        <main className={`doc-main ${styles.article}`} id="top">
          <div className="doc-kicker">{t('kicker')}</div>
          <h1>{t('title')}</h1>
          <p className="doc-intro">{t(selfHost ? 'localIntro' : 'intro')}</p>

          <section className="doc-sec">
            <h2>{t('serverTitle')}</h2>
            <p>{selfHost ? tMcp('localAccessDescription') : t('serverHint')}</p>
            <pre><code>{server}</code></pre>
          </section>

          <section className="doc-sec">
            <h2>{t('keyTitle')}</h2>
            <p>{t.rich('keyBody', {
              account: (label) => <Link href={`/${locale}/dashboard?view=profile&pane=mcp`}>{label}</Link>,
            })}</p>
            <p>{t(selfHost ? 'localKeyScope' : 'keyScope')}</p>
            <p>{t('keyCopy')}</p>
          </section>

          <section className="doc-sec">
            <h2>{t('connectTitle')}</h2>
            <p>{t('replaceKey')}</p>

            <h3>{t('claudeCodeTitle')}</h3>
            <p>{t('claudeCodeBody')}</p>
            <pre><code>{claudeCodeCommand(server)}</code></pre>

            <h3>{t('cursorTitle')}</h3>
            <p>{t('cursorBody')}</p>
            <pre><code>{cursor}</code></pre>

            <h3>{t('claudeDesktopTitle')}</h3>
            <p>{t('claudeDesktopBody')}</p>
            <pre><code>{claudeDesktopConfig(server)}</code></pre>

            <h3>{t('chatgptTitle')}</h3>
            <p>{selfHost ? tMcp('clients.chatgpt.localHint') : t('chatgptBody')}</p>
            {!selfHost && <ul>{(t.raw('chatgptSteps') as string[]).map((step) => <li key={step}>{step}</li>)}</ul>}
          </section>

          <section className="doc-sec">
            <h2>{t('accessTitle')}</h2>
            <p>{t('readAccess')}</p>
            <p>{t(selfHost ? 'localWriteAccess' : 'writeAccess')}</p>
            <p>{t(selfHost ? 'localLimits' : 'restrictions')}</p>
            <p>{t(selfHost ? 'localActivity' : 'activity')}</p>
          </section>

          <section className="doc-sec">
            <h2>{t('costTitle')}</h2>
            <p>{t('costBody')}</p>
            <p>{t('writerCost')}</p>
            <p>{t('usageLimits')}</p>
            <p>{t('retryBody')}</p>
          </section>

          <section className="doc-sec">
            <h2>{t('toolsTitle')}</h2>
            {toolGroups(selfHost).map(({ title, body, names }) => (
              <div key={title}>
                <h3 id={title}>{t(title)}</h3>
                <p>{t(body)}</p>
                <ul className={styles.tools} aria-labelledby={title}>
                  {names.map((name) => <li key={name}><code>{name}</code></li>)}
                </ul>
              </div>
            ))}
          </section>

          <p className={styles.back}><Link href={`/${locale}/docs`}>{t('back')}</Link></p>
        </main>
      </PublicFrame>
    </AuditNavProvider>
  );
}
