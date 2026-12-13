


import type { ComposerGif } from '@/lib/composer-drafts/contract';
import { KLIPY_API_ORIGIN, isKlipyMediaUrl } from '@/lib/klipy-hosts';

export const KLIPY_PAGE_SIZE = 24;

export type KlipyFeedError = 'missing_key' | 'rate_limited' | 'unavailable';
export type KlipyFeedState = {
  status: 'loading' | 'ready' | 'error';
  query: string;
  items: ComposerGif[];
  /** The last page applied to `items` (0 before the first answer). */
  page: number;
  hasNext: boolean;
  loadingMore: boolean;
  error: KlipyFeedError | null;
};
export type KlipyRequestTag = { mode: 'trending' | 'search'; query: string; generation: number; page: number };
export type KlipyFetch = (input: string, init: { signal: AbortSignal }) => Promise<Response>;

type Media = { url?: unknown; width?: unknown; height?: unknown };
type Item = { id?: unknown; slug?: unknown; type?: unknown; file?: Record<string, Record<string, Media> | undefined> };

const media = (item: Item, size: string, format: string): Media | undefined => item.file?.[size]?.[format];
const urlOf = (value: Media | undefined) => (typeof value?.url === 'string' ? value.url : null);

/** One KLIPY item as a `ComposerGif`, or null when it is not a GIF on an allowed media host. */
export function toComposerGif(raw: unknown): ComposerGif | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Item;
  if (item.type !== undefined && item.type !== 'gif') return null;
  const full = media(item, 'hd', 'gif') ?? media(item, 'md', 'gif');
  const url = urlOf(full);
  const previewUrl = urlOf(media(item, 'sm', 'webp')) ?? urlOf(media(item, 'sm', 'gif')) ?? url;
  const width = Number(full?.width);
  const height = Number(full?.height);
  const id = typeof item.slug === 'string' ? item.slug : typeof item.id === 'number' || typeof item.id === 'string' ? String(item.id) : null;
  if (!id || !url || !previewUrl || !isKlipyMediaUrl(url) || !isKlipyMediaUrl(previewUrl)) return null;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { provider: 'klipy', id, url, previewUrl, width, height };
}

export class KlipyFeed {
  private generation = 0;
  private controllers = new Set<AbortController>();
  private state: KlipyFeedState = { status: 'loading', query: '', items: [], page: 0, hasNext: false, loadingMore: false, error: null };

  constructor(
    private readonly apiKey: string | undefined,
    private readonly onChange: (state: KlipyFeedState) => void,
    private readonly fetchImpl: KlipyFetch = (input, init) => fetch(input, init),
  ) {}

  /**
   * A typed query invalidates everything at once: the generation moves, in-flight answers are
   * aborted and the old tiles leave, before the debounced network call for it starts.
   */
  reset(query: string): void {
    this.generation += 1;
    this.abortAll();
    this.set({ status: 'loading', query, items: [], page: 0, hasNext: false, loadingMore: false, error: null });
  }

  /** A new query (empty = trending): a new generation from page 1; everything older is dropped. */
  start(query: string): void {
    this.reset(query);
    void this.request({ mode: query.trim() ? 'search' : 'trending', query: query.trim(), generation: this.generation, page: 1 });
  }

  /** "Load more": the next page of the current generation, once. */
  loadMore(): void {
    const { status, hasNext, loadingMore, query, page } = this.state;
    if (status !== 'ready' || !hasNext || loadingMore) return;
    this.set({ ...this.state, loadingMore: true, error: null });
    void this.request({ mode: query.trim() ? 'search' : 'trending', query: query.trim(), generation: this.generation, page: page + 1 });
  }

  dispose(): void {
    this.generation += 1;
    this.abortAll();
  }

  private set(next: KlipyFeedState) {
    this.state = next;
    this.onChange(next);
  }

  private abortAll() {
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }

  private current(tag: KlipyRequestTag) {
    return tag.generation === this.generation && tag.page === this.state.page + 1;
  }

  private fail(tag: KlipyRequestTag, error: KlipyFeedError) {
    if (!this.current(tag)) return;
    // A failed "Load more" keeps the pages already shown; a failed first page shows the error alone.
    this.set(tag.page === 1
      ? { ...this.state, status: 'error', items: [], hasNext: false, loadingMore: false, error }
      : { ...this.state, loadingMore: false, error });
  }

  private async request(tag: KlipyRequestTag): Promise<void> {
    if (!this.apiKey) {
      this.fail(tag, 'missing_key');
      return;
    }
    const params = new URLSearchParams({ page: String(tag.page), per_page: String(KLIPY_PAGE_SIZE) });
    if (tag.mode === 'search') params.set('q', tag.query);
    const controller = new AbortController();
    this.controllers.add(controller);
    let response: Response;
    let body: unknown;
    try {
      response = await this.fetchImpl(`${KLIPY_API_ORIGIN}/api/v1/${encodeURIComponent(this.apiKey)}/gifs/${tag.mode}?${params}`, { signal: controller.signal });
      body = response.ok ? await response.json() : null;
    } catch {
      if (!controller.signal.aborted) this.fail(tag, 'unavailable');
      return;
    } finally {
      this.controllers.delete(controller);
    }
    if (!response.ok) {
      this.fail(tag, response.status === 429 ? 'rate_limited' : 'unavailable');
      return;
    }
    const envelope = body && typeof body === 'object' ? body as { result?: unknown; data?: { data?: unknown; has_next?: unknown } } : null;
    if (!envelope || envelope.result === false || !Array.isArray(envelope.data?.data)) {
      this.fail(tag, 'unavailable');
      return;
    }
    if (!this.current(tag)) return;
    const items = envelope.data.data.map(toComposerGif).filter((gif): gif is ComposerGif => gif !== null);
    const seen = new Set(this.state.items.map((gif) => gif.id));
    this.set({
      status: 'ready',
      query: this.state.query,
      items: [...this.state.items, ...items.filter((gif) => !seen.has(gif.id))],
      page: tag.page,
      hasNext: envelope.data.has_next === true,
      loadingMore: false,
      error: null,
    });
  }
}
