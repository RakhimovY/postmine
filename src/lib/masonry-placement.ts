/** One masonry item as measured at layout time. `onScreen`: its box is in the viewport now (its column is kept while the reader sees it). */
export type MasonryItem = { element: object; height: number; onScreen: boolean };

/**
 * The last placement, kept between layouts. `settled[i]` is true once item i has been placed with a real (non-zero) height;
 * only an unsettled item can change column.
 */
export type MasonryCache = {
  columns: 1 | 2;
  elements: readonly object[];
  columnOf: readonly number[];
  settled: readonly boolean[];
  top: readonly number[];
  height: number;
};

/**
 * Shortest-column placement with a fixed contract, so a card never jumps columns under the reader:
 * - a new item goes to the shorter column after accounting for ALL kept items, including those later in DOM order (ties left);
 * - an item placed with a real measured height keeps its column for good, however much it grows; items below it move only in Y;
 * - an item placed while unmeasured (height 0: its content not drawn yet) gets its column re-chosen once, when its first real
 *   height arrives, and only if it is not on screen; an item on screen keeps its column.
 * Tops are recomputed on every call from the columns.
 */
export function placeMasonry(items: readonly MasonryItem[], columns: 1 | 2, rowGap: number, cache: MasonryCache | null): MasonryCache {
  const reusable = cache !== null && cache.columns === columns;
  const previous = new Map<object, number>();
  if (reusable) cache.elements.forEach((element, index) => previous.set(element, index));
  const sums: [number, number] = [0, 0];
  const shorter = (): 0 | 1 => (columns === 2 && sums[1] < sums[0] ? 1 : 0);
  const columnOf: number[] = [];
  const settled: boolean[] = [];
  const top: number[] = [];
  // First seed the full kept load; a head insertion must not pretend the existing columns are empty.
  for (const item of items) {
    const index = previous.get(item.element);
    const keep = index !== undefined && (cache!.settled[index] || item.height === 0 || item.onScreen);
    const column = keep ? cache!.columnOf[index!]! : -1;
    columnOf.push(column);
    settled.push(item.height > 0 || index !== undefined && cache!.settled[index]!);
    if (keep) sums[column as 0 | 1] += item.height + rowGap;
  }
  for (let index = 0; index < items.length; index += 1) {
    if (columnOf[index] !== -1) continue;
    const column = shorter();
    columnOf[index] = column;
    sums[column] += items[index]!.height + rowGap;
  }
  // Placement totals are not DOM tops: recompute Y in source order without changing a kept column.
  sums[0] = 0;
  sums[1] = 0;
  for (let index = 0; index < items.length; index += 1) {
    const column = columnOf[index]! as 0 | 1;
    top.push(sums[column]);
    sums[column] += items[index]!.height + rowGap;
  }
  return {
    columns,
    elements: items.map((item) => item.element),
    columnOf,
    settled,
    top,
    height: Math.max(0, Math.max(sums[0], sums[1]) - rowGap),
  };
}
