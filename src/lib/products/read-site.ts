


import 'server-only';

import { z } from 'zod';
import { generateObjectWithLadderVerbose } from '@/lib/adapt/generate-with-ladder';
import { logEvent, logWarn } from '@/lib/log';
import { MAX_PROJECT_PARSE_INPUT_CHARS, scrapeProjectSite } from '@/lib/projects/scrape-project-site';
import { createAdminSupabase } from '@/lib/services/supabase';
import { keywordsSchema } from '@/lib/feeds/store';
import { firecrawlScraper } from '@/lib/services/firecrawl';
import { jinaScraper } from '@/lib/services/jina';
import { scrapeWithChain } from '@/lib/services/scraper';
import type { SpendAttribution } from '@/lib/spend/features';
import { spendRequest } from '@/lib/spend/request';
import { TEXT_LIMITS, UPDATES_CHAR_LIMIT } from './shared';
import { recordProductMission } from './mission';

const JINA_READER_URL = 'https://r.jina.ai/';
const PREVIEW_TIMEOUT_MS = 15_000;
/** The project-parse rule plus the pages where updates live (linked from the read pages). */
const READ_SUBPAGE_RE = /\/(pricing|about|features?|product|changelog|updates|releases|whats-new|blog|news)\b/i;
/** A fetched page that is an updates page (its dated entries count as an updates source). */
const UPDATES_PAGE_RE = /\/(changelog|updates|releases|whats-new|news|blog)\b/i;
const READ_DEPS = {
  scrapers: [jinaScraper, firecrawlScraper],
  // The user's URL is fetched only through Jina/Firecrawl: no direct freshness fetch from this server.
  buildFreshnessGate: async () => null,
  subpageRe: READ_SUBPAGE_RE,
};
/** Common updates pages, probed on the site origin on every read (Jina follows redirects, e.g. /changelog -> /en/changelog). */
const UPDATES_PATHS = [
  '/changelog', '/en/changelog', '/updates', '/en/updates', '/releases', '/en/releases',
  '/whats-new', '/en/whats-new', '/news', '/en/news', '/blog', '/en/blog',
];
/** A page carries a dated entry when it contains a year: every human date format in any language has one. */
const YEAR_RE = /\b(?:19|20)\d{2}\b/;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** When no update falls in the last 7 days, this many most recent dated updates are shown. */
const RECENT_FALLBACK = 3;
const DAILY_CONCURRENCY = 10;
/** Rows per page when the daily job reads every product. */
const PAGE_SIZE = 1000;

const UpdatesSchema = z.array(z.object({ date: z.string(), text: z.string() }));
const CardSchema = z.object({
  name: z.string(),
  subtitle: z.string(),
  description: z.string(),
  audience: z.string(),
  problem: z.string(),
  updates: UpdatesSchema,
  feed_keywords: z.array(z.string()),
});
const UpdatesOnlySchema = z.object({ updates: UpdatesSchema });

/** The updates the model returns: only the window formatUpdates keeps (the 7 days up to today, else the 3 newest), so a long changelog yields a short output. */
function updatesRule(): string {
  const today = new Date().toISOString().slice(0, 10);
  return `updates: the dated updates the pages show (a release, a fix, a launch or a change), newest first, only those dated within the 7 days up to ${today}; when none is, the 3 newest dated on or before ${today}. Never a future-dated entry. date: normalized to YYYY-MM-DD from the date the page shows, whatever its format or language. text: a detailed retelling in 2-4 sentences of what changed and why it matters to a user. Empty list when the pages show no dated update.`;
}

export interface ReadTarget {
  productId: string;
  userId: string;
  workspaceId: string;
  url: string;
  host: string;
}

type UpdateRow = { id: string; workspace_id: string; url: string; host: string };
type UpdateOutcome = 'written' | 'kept' | 'failed';

async function readPreview(url: string, spend: SpendAttribution): Promise<{ title: string; description: string } | null> {
  const apiKey = process.env.JINA_API_KEY;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Return-Format': 'markdown',
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const response = await spendRequest({ provider: 'jina', operation: 'reader', attribution: spend, unitKind: 'request' }, () => fetch(JINA_READER_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
  }));
  if (!response.ok) return null;
  const body = (await response.json()) as { data?: { title?: string; description?: string } };
  return { title: body.data?.title?.trim() ?? '', description: body.data?.description?.trim() ?? '' };
}

function buildPrompt(url: string, content: string): string {
  return [
    'Describe this product for a founder who will post about it. Use only facts the pages state.',
    'Never invent features, prices, numbers, customers or dates.',
    'name: the product name. subtitle: one line, at most 140 characters.',
    'description: 3-5 sentences on what the product is, its main capabilities (the concrete features the pages state) and what it does.',
    'audience: 2-3 sentences on who it is for. problem: 2-3 sentences on the concrete user problems its main features solve: who has the problem and what they struggle with.',
    'feed_keywords: exactly 5 short English X search phrases (1-3 words each) that people write when they have the problem this product solves or are looking for this kind of tool: the specific pain, need or category. Not the product name, not marketing copy. Never generic hype or industry terms that match broad chatter (e.g. "AI agents", "AI", "startups", "productivity") unless the product is literally that category.',
    updatesRule(),
    `Site: ${url}`,
    '--- PAGES ---',
    content,
  ].join('\n');
}

function buildUpdatesPrompt(url: string, content: string): string {
  return [
    'Extract the product updates the site publishes. Use only facts the pages state. Never invent dates or changes.',
    updatesRule(),
    `Site: ${url}`,
    '--- PAGES ---',
    content,
  ].join('\n');
}

/** The first common updates page of the site that carries a dated entry; null when none does or each probe failed. */
async function findUpdatesPage(url: string, spend: SpendAttribution): Promise<string | null> {
  const origin = new URL(url).origin;
  const pages = await Promise.all(UPDATES_PATHS.map((path) =>
    scrapeWithChain(`${origin}${path}`, [jinaScraper], spend).then((page) => page.content, () => '')));
  return pages.find((content) => YEAR_RE.test(content)) ?? null;
}

/** The site text the LLM reads: the project-parse pages plus the updates page, which keeps its own cap. `hasUpdatesSource` is true only when an updates page was actually read. */
async function readSiteText(url: string, spend: SpendAttribution): Promise<{ content: string; sources: number; hasUpdatesSource: boolean }> {
  const [site, updatesPage] = await Promise.all([scrapeProjectSite(url, spend, READ_DEPS), findUpdatesPage(url, spend)]);
  const hasUpdatesSource = updatesPage !== null || site.sourceUrls.some((source) => UPDATES_PAGE_RE.test(source));
  if (!updatesPage) return { content: site.content, sources: site.sourceUrls.length, hasUpdatesSource };
  return {
    content: `${site.content}\n\n---\n\n=== UPDATES PAGE ===\n${updatesPage.slice(0, MAX_PROJECT_PARSE_INPUT_CHARS)}`,
    sources: site.sourceUrls.length + 1,
    hasUpdatesSource,
  };
}

/** Updates as lines "Mon D - text", newest first: every dated update of the last 7 days (not future-dated), else the 3 most recent. An update without a valid date is dropped. Whole lines only, within UPDATES_CHAR_LIMIT. */
function formatUpdates(updates: z.infer<typeof UpdatesSchema>, now = Date.now()): string {
  const dated = updates
    .map((update) => ({ at: Date.parse(update.date), text: update.text.trim() }))
    .filter((update) => Number.isFinite(update.at) && update.at <= now && update.text)
    .sort((a, b) => b.at - a.at);
  const recent = dated.filter((update) => now - update.at <= WEEK_MS);
  let text = '';
  for (const update of recent.length > 0 ? recent : dated.slice(0, RECENT_FALLBACK)) {
    const line = `${new Date(update.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} - ${update.text}`;
    const next = text ? `${text}\n${line}` : line;
    if (next.length > UPDATES_CHAR_LIMIT) break;
    text = next;
  }
  return text;
}

/** The feeds keyword rules (store.ts keywordsSchema), each phrase cut to 60 code points; at most 5. Invalid input saves none. */
function parseFeedKeywords(raw: string[]): string[] {
  const cut = raw.slice(0, 5).map((keyword) => Array.from(keyword.trim()).slice(0, 60).join(''));
  const parsed = keywordsSchema.safeParse(cut);
  return parsed.success ? parsed.data : [];
}

async function saveFields(productId: string, fields: Record<string, unknown>): Promise<void> {
  const { error } = await createAdminSupabase().from('products').update(fields).eq('id', productId);
  if (error) throw new Error(`products save: ${error.message}`);
}

export async function readProductSite(target: ReadTarget): Promise<void> {
  const spend: SpendAttribution = { feature: 'product_read', userId: target.userId, workspaceId: target.workspaceId };
  try {
    const preview = await readPreview(target.url, spend).catch(() => null);
    if (preview) {
      await saveFields(target.productId, {
        name: preview.title.slice(0, 80) || target.host,
        subtitle: preview.description.slice(0, 140),
        logo_url: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(target.host)}&sz=128`,
      });
    }
    const site = await readSiteText(target.url, spend);
    const { object } = await generateObjectWithLadderVerbose({
      schema: CardSchema,
      spend,
      prompt: buildPrompt(target.url, site.content),
    });
    await saveFields(target.productId, {
      name: object.name.slice(0, 80) || target.host,
      subtitle: object.subtitle.slice(0, 140),
      description: object.description.slice(0, TEXT_LIMITS.description),
      audience: object.audience.slice(0, TEXT_LIMITS.audience),
      problem: object.problem.slice(0, TEXT_LIMITS.problem),
      updates: formatUpdates(object.updates),
      feed_keywords: parseFeedKeywords(object.feed_keywords),
      read_status: 'ready',
      read_at: new Date().toISOString(),
    });
    await recordProductMission(target.userId);
    logEvent('products', 'read_ready', { product_id: target.productId, host: target.host, sources: site.sources });
  } catch (error) {
    logWarn('products', 'read_failed', { product_id: target.productId, host: target.host, error: error instanceof Error ? error.name : 'unknown' });
    await saveFields(target.productId, { read_status: 'failed' }).catch(() => undefined);
  }
}

/** One product's daily updates re-read. It writes only when an updates page was read and produced dated updates; otherwise the stored value stays. */
async function refreshUpdates(row: UpdateRow): Promise<UpdateOutcome> {
  const spend: SpendAttribution = { feature: 'product_read', userId: null, workspaceId: row.workspace_id };
  try {
    const site = await readSiteText(row.url, spend);
    if (!site.hasUpdatesSource) return 'kept';
    const { object } = await generateObjectWithLadderVerbose({
      schema: UpdatesOnlySchema,
      spend,
      prompt: buildUpdatesPrompt(row.url, site.content),
    });
    const updates = formatUpdates(object.updates);
    if (!updates) return 'kept';
    await saveFields(row.id, { updates });
    logEvent('products', 'updates_refreshed', { product_id: row.id, host: row.host, sources: site.sources });
    return 'written';
  } catch (error) {
    logWarn('products', 'updates_failed', { product_id: row.id, host: row.host, error: error instanceof Error ? error.name : 'unknown' });
    return 'failed';
  }
}

 
export async function refreshAllProductUpdates(deadline: number): Promise<{ written: number; kept: number; failed: number; deferred: number }> {
  const admin = createAdminSupabase();
  const rows: UpdateRow[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await admin.from('products').select('id, workspace_id, url, host')
      .order('id', { ascending: true }).range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`products updates list: ${error.message}`);
    const page = (data ?? []) as UpdateRow[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  for (let index = rows.length - 1; index > 0; index -= 1) {
    const other = Math.floor(Math.random() * (index + 1));
    [rows[index], rows[other]] = [rows[other], rows[index]];
  }
  const outcomes: UpdateOutcome[] = [];
  for (let index = 0; index < rows.length && Date.now() < deadline; index += DAILY_CONCURRENCY) {
    outcomes.push(...await Promise.all(rows.slice(index, index + DAILY_CONCURRENCY).map(refreshUpdates)));
  }
  const deferred = rows.length - outcomes.length;
  if (deferred > 0) logWarn('products', 'updates_deferred', { count: deferred });
  return {
    written: outcomes.filter((outcome) => outcome === 'written').length,
    kept: outcomes.filter((outcome) => outcome === 'kept').length,
    failed: outcomes.filter((outcome) => outcome === 'failed').length,
    deferred,
  };
}
