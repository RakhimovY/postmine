import { createContext } from 'react';

/**
 * The one scroll container of a dashboard page: the `.dash-page` element DashPage renders.
 * Null outside DashPage (unit tests that render a section alone); callers treat null as "no page scroller".
 */
export const DashPageScrollerContext = createContext<HTMLElement | null>(null);
