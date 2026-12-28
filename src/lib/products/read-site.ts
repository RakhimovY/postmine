


import 'server-only';

import { z } from 'zod';
import { generateObjectWithLadderVerbose } from '@/lib/adapt/generate-with-ladder';
import { logEvent, logWarn } from '@/lib/log';
import { MAX_PROJECT_PARSE_INPUT_CHARS, scrapeProjectSite } from '@/lib/projects/scrape-project-site';
import { createAdminSupabase } from '@/lib/services/supabase';
import { keywordsSchema } from '@/lib/feeds/store';
import { firecrawlMainPageScraper, firecrawlScraper } from '@/lib/services/firecrawl';
import { ScrapeFailed, scrapeWithChain, type ScrapeResult } from '@/lib/services/scraper';
import type { SpendAttribution } from '@/lib/spend/features';
import { TEXT_LIMITS, UPDATES_CHAR_LIMIT } from './shared';
import { recordProductMission } from './mission';
import { pickUpdatesPage } from './updates-link';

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

/** Provider and HTTP status or reason of a failed page read; never the message, which can name the page. */
function readFailure(error: unknown): Record<string, unknown> {
  if (!(error instanceof ScrapeFailed)) return { error: error instanceof Error ? error.name : 'unknown' };
  const [{ scraper, reason, error: detail }] = error.attempts;
  return { error: error.name, provider: scraper, reason, status: /\((\d{3})\)/.exec(detail)?.[1] };
}

function readMainPage(url: string, spend: SpendAttribution): Promise<ScrapeResult> {
  return scrapeWithChain(url, [firecrawlMainPageScraper], spend);
}

/** The updates page linked from the main page, read. `hasUpdatesSource` is true only when an updates page was actually read (the site URL may be one itself). */
async function readUpdatesPage(url: string, main: ScrapeResult, spend: SpendAttribution, host: string): Promise<{ section: string; sources: number; hasUpdatesSource: boolean }> {
  const own = pickUpdatesPage(url, [url]);
  const link = pickUpdatesPage(url, main.links ?? []);
  const none = { section: '', sources: 0, hasUpdatesSource: own !== null };
  if (!link || link === own) return none;
  try {
    const page = await scrapeWithChain(link, [firecrawlScraper], spend);
    return {
      section: `\n\n---\n\n=== UPDATES PAGE ===\n${page.content.slice(0, MAX_PROJECT_PARSE_INPUT_CHARS)}`,
      sources: 1,
      hasUpdatesSource: true,
    };
  } catch (error) {
    logWarn('products', 'updates_page_failed', { host, ...readFailure(error) });
    return none;
  }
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
    const main = await readMainPage(target.url, spend);
    await saveFields(target.productId, {
      name: main.title?.slice(0, 80) || target.host,
      subtitle: main.description?.slice(0, 140) ?? '',
      logo_url: `https://www.google.com/s2/favicons?domain=${encodeURIComponent(target.host)}&sz=128`,
    });
    const [site, updatesPage] = await Promise.all([
      scrapeProjectSite(target.url, spend, { scrapers: [firecrawlScraper], buildFreshnessGate: async () => null, landing: main }),
      readUpdatesPage(target.url, main, spend, target.host),
    ]);
    const { object } = await generateObjectWithLadderVerbose({
      schema: CardSchema,
      spend,
      prompt: buildPrompt(target.url, `${site.content}${updatesPage.section}`),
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
    logEvent('products', 'read_ready', { product_id: target.productId, host: target.host, sources: site.sourceUrls.length + updatesPage.sources });
  } catch (error) {
    logWarn('products', 'read_failed', { product_id: target.productId, host: target.host, ...readFailure(error) });
    await saveFields(target.productId, { read_status: 'failed' }).catch(() => undefined);
  }
}

/** One product's daily updates re-read. It writes only when an updates page was read and produced dated updates; otherwise the stored value stays. */
async function refreshUpdates(row: UpdateRow): Promise<UpdateOutcome> {
  const spend: SpendAttribution = { feature: 'product_read', userId: null, workspaceId: row.workspace_id };
  try {
    const main = await readMainPage(row.url, spend);
    const updatesPage = await readUpdatesPage(row.url, main, spend, row.host);
    if (!updatesPage.hasUpdatesSource) return 'kept';
    const content = `=== SOURCE PAGE ${row.url} ===\n${main.content}`.slice(0, MAX_PROJECT_PARSE_INPUT_CHARS);
    const { object } = await generateObjectWithLadderVerbose({
      schema: UpdatesOnlySchema,
      spend,
      prompt: buildUpdatesPrompt(row.url, `${content}${updatesPage.section}`),
    });
    const updates = formatUpdates(object.updates);
    if (!updates) return 'kept';
    await saveFields(row.id, { updates });
    logEvent('products', 'updates_refreshed', { product_id: row.id, host: row.host, sources: 1 + updatesPage.sources });
    return 'written';
  } catch (error) {
    logWarn('products', 'updates_failed', { product_id: row.id, host: row.host, ...readFailure(error) });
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
