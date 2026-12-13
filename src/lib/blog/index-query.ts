/** Blog index URL state and paging rules, shared by the client catalog (the static index HTML is page 1). */
export const BLOG_ALL_TOPICS = 'all';
export const BLOG_PAGE_SIZE = 10;

/** `?pageSize=N` simulates pagination on the stand only: production always uses BLOG_PAGE_SIZE. */
export function resolvePageSize(raw: string | undefined): number {
  if (process.env.NODE_ENV === 'production') return BLOG_PAGE_SIZE;
  const size = Number(raw);
  return Number.isInteger(size) && size >= 1 && size <= 50 ? size : BLOG_PAGE_SIZE;
}

/** Query string for an index state: topic and page only; "all" and page 1 have no param. */
export function blogIndexQuery(topic: string, page: number): string {
  const query = new URLSearchParams();
  if (topic !== BLOG_ALL_TOPICS) query.set('topic', topic);
  if (page > 1) query.set('page', String(page));
  const search = query.toString();
  return search ? `?${search}` : '';
}

/** Page numbers to show: first, last and the current page with one neighbour each side; gaps become ellipses. */
export function pageItems(current: number, total: number): Array<number | 'gap'> {
  const pages = [...new Set([1, total, current - 1, current, current + 1])]
    .filter((p) => p >= 1 && p <= total)
    .sort((a, b) => a - b);
  const items: Array<number | 'gap'> = [];
  pages.forEach((p, index) => {
    if (index > 0 && p - pages[index - 1] > 1) items.push('gap');
    items.push(p);
  });
  return items;
}

/** Page 1 holds the featured card plus one page of grid cards; every later page holds one page of grid cards. */
export function blogPageCount(total: number, pageSize: number): number {
  const first = pageSize + 1;
  return total <= first ? 1 : 1 + Math.ceil((total - first) / pageSize);
}

/** The index range of one page's cards in the filtered list (end exclusive). */
export function blogPageRange(page: number, pageSize: number): [number, number] {
  if (page === 1) return [0, pageSize + 1];
  const start = pageSize + 1 + (page - 2) * pageSize;
  return [start, start + pageSize];
}
