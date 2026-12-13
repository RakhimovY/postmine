


import 'server-only';

import { safeFetch } from './ssrf';
import type {
  TechnicalBlock,
  GeoBlock,
  GeoSignal,
  SiteFile,
  SocialTag,
  HeadingCounts,
  AuditStage,
} from '@/lib/projects/audit-types';

const FETCH_TIMEOUT_MS = 12_000;
/** Browser-like UA so bot-walls do not serve us an interstitial. */
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 PostMineAudit/1.0';

/** Word counts above these thresholds satisfy the GEO content signals (heuristics). */
const CONTENT_DEPTH_MIN_WORDS = 300;
const READABILITY_MIN_WORDS = 200;

// ─── pure parsers ────────────────────────────────────────────────────────────────

export interface HeadInfo {
  metaDescription: string | null;
  canonical: string | null;
  htmlLang: string | null;
  socialTags: SocialTag[];
  hasJsonLd: boolean;
}



function contentAttr(tag: string): string | null {
  return /\bcontent=(["'])(.*?)\1/i.exec(tag)?.[2] ?? null;
}

/** Find the `content` of the FIRST <meta> tag whose `attr` equals `value` (attr order-agnostic). */
function metaContent(html: string, attr: 'name' | 'property', value: string): string | null {
  const re = new RegExp(`<meta\\b[^>]*\\b${attr}=["']${value}["'][^>]*>`, 'i');
  const tag = re.exec(html)?.[0];
  if (!tag) return null;
  return contentAttr(tag);
}

/** Parse the <head> signals we need from raw SSR HTML (regex - no DOM in the runtime). */
export function parseHead(html: string): HeadInfo {
  const htmlLang = /<html\b[^>]*\blang=["']([^"']+)["']/i.exec(html)?.[1] ?? null;
  const metaDescription = metaContent(html, 'name', 'description');
  const canonical =
    /<link\b[^>]*\brel=["']canonical["'][^>]*>/i
      .exec(html)?.[0]
      ?.match(/\bhref=["']([^"']*)["']/i)?.[1] ?? null;
  const hasJsonLd = /<script\b[^>]*type=["']application\/ld\+json["']/i.test(html);

  // OG (property="og:*") + Twitter (name="twitter:*") tags.
  const socialTags: SocialTag[] = [];
  const tagRe = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    const tag = m[0];
    const og = /\bproperty=["'](og:[^"']+)["']/i.exec(tag)?.[1];
    const tw = /\bname=["'](twitter:[^"']+)["']/i.exec(tag)?.[1];
    const property = og ?? tw;
    if (!property) continue;
    const content = contentAttr(tag);
    socialTags.push({ kind: og ? 'og' : 'twitter', property, content });
  }

  return { metaDescription, canonical, htmlLang, socialTags, hasJsonLd };
}

/** Count markdown H1..H4 (line-start `#`..`####`, up to 3 leading spaces). */
export function countHeadings(markdown: string): HeadingCounts {
  const counts: HeadingCounts = { h1: 0, h2: 0, h3: 0, h4: 0 };
  for (const line of markdown.split('\n')) {
    const hashes = /^\s{0,3}(#{1,4})\s+\S/.exec(line)?.[1];
    if (!hashes) continue;
    const key = (['h1', 'h2', 'h3', 'h4'] as const)[hashes.length - 1];
    counts[key] += 1;
  }
  return counts;
}

/** Whitespace-delimited word count of markdown prose. */
export function wordCount(markdown: string): number {
  const trimmed = markdown.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

// ─── fetch helpers ───────────────────────────────────────────────────────────────

interface MainFetch {
  status: number | null;
  server: string | null;
  encoding: string | null;
  cacheable: boolean | null;
  html: string;
}

/** GET the page; never throws. fetch transparently decompresses (and usually strips
 *  content-encoding), so Encoding prefers the content-encoding header, else the
 *  charset from content-type. Cacheable = a cache-control that is not no-store/private. */
async function fetchMain(url: string): Promise<MainFetch> {
  try {
    // safeFetch (SSRF guard) validates the resolved host + re-validates every redirect
    // hop, so a malicious project URL can never make us fetch an internal address. A
    // block throws -> caught here -> graceful (status null, the SEO/Technical tab shows
    // "unavailable"), exactly like any other fetch failure.
    const res = await safeFetch(url, {
      headers: { 'user-agent': UA },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const html = await res.text().catch(() => '');
    const contentType = res.headers.get('content-type') ?? '';
    const charset = /charset=([^;]+)/i.exec(contentType)?.[1]?.trim() ?? null;
    const cc = res.headers.get('cache-control');
    return {
      status: res.status,
      server: res.headers.get('server'),
      encoding: res.headers.get('content-encoding') ?? charset,
      cacheable: cc === null ? null : !/no-store|no-cache|private/i.test(cc),
      html,
    };
  } catch {
    return { status: null, server: null, encoding: null, cacheable: null, html: '' };
  }
}

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/** A 200 that is not an HTML doc (SPA catch-alls return 200 HTML for missing files). */
function looksLikeHtml(body: string): boolean {
  return /^\s*<(!doctype|html)\b/i.test(body);
}

/** Probe one GEO site file at the origin root; never throws. */
async function checkFile(origin: string, path: string): Promise<{ found: boolean; sizeBytes: number | null }> {
  try {
    const res = await safeFetch(new URL(path, origin).toString(), {
      headers: { 'user-agent': UA },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const body = await res.text().catch(() => '');
    const found = res.status === 200 && !looksLikeHtml(body);
    return { found, sizeBytes: found ? byteLength(body) : null };
  } catch {
    return { found: false, sizeBytes: null };
  }
}

// ─── collector ───────────────────────────────────────────────────────────────────

/**
 * Collect the on-page (Technical) + GEO blocks for a URL. `markdown` (scrape-chain
 * output) powers the heading/word/readability signals; pass it from the Column-1 parse
 * when available. PSI-derived Technical fields are left null for the route to merge.
 */
export async function collectOnPageAndGeo(
  url: string,
  markdown?: string,
  /** Persist the real on-page and site-file milestones for server-side status consumers. */
  onStage?: (stage: AuditStage) => void | Promise<void>,
): Promise<{
  technical: TechnicalBlock;
  geo: GeoBlock;
}> {
  const origin = (() => {
    try {
      return new URL(url).origin;
    } catch {
      return url;
    }
  })();

  // Keep the main-page and site-file probe groups sequential so server-side status consumers can
  // observe both honest milestones. This costs one serialized network leg versus one Promise.all.
  await onStage?.('onpage');
  const main = await fetchMain(url);

  await onStage?.('site_files');
  const [robots, llms, sitemap] = await Promise.all([
    checkFile(origin, '/robots.txt'),
    checkFile(origin, '/llms.txt'),
    checkFile(origin, '/sitemap.xml'),
  ]);

  const head = parseHead(main.html);
  const headings = countHeadings(markdown ?? '');
  const words = wordCount(markdown ?? '');
   
  // scrape failed the caller passes md='' - the content was never OBSERVED, so those signals are
  // "not measured" (neutral in the UI), not a failing "Fix" that implies a real content deficiency.
  const contentMeasured = (markdown ?? '').trim().length > 0;

  const technical: TechnicalBlock = {
    onPageScore: null, // PSI-derived; merged by the route.
    server: {
      server: main.server,
      status: main.status,
      encoding: main.encoding,
      pageSizeBytes: null, // PSI-derived
      pageSizeText: null,
      domSize: null, // PSI-derived
      domSizeText: null,
      cacheable: main.cacheable,
    },
    headings,
    socialTags: head.socialTags,
  };

  const files: SiteFile[] = [
    { kind: 'robots', found: robots.found, sizeBytes: robots.sizeBytes },
    { kind: 'llms', found: llms.found, sizeBytes: llms.sizeBytes },
    { kind: 'sitemap', found: sitemap.found, sizeBytes: sitemap.sizeBytes },
  ];

  const checklist: GeoSignal[] = [
    { key: 'structured_data', passed: head.hasJsonLd },
    { key: 'meta_description', passed: !!head.metaDescription?.trim() },
    { key: 'heading_structure', passed: headings.h1 === 1, measured: contentMeasured },
    { key: 'content_depth', passed: words >= CONTENT_DEPTH_MIN_WORDS, measured: contentMeasured },
    { key: 'canonical_url', passed: !!head.canonical },
    { key: 'robots_txt', passed: robots.found },
    { key: 'llms_txt', passed: llms.found },
    { key: 'sitemap_xml', passed: sitemap.found },
    { key: 'language_attribute', passed: !!head.htmlLang },
    { key: 'content_readability', passed: words >= READABILITY_MIN_WORDS, measured: contentMeasured },
  ];

  return { technical, geo: { checklist, files } };
}
