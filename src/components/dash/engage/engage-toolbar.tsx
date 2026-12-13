'use client';

import { Popover } from '@base-ui/react/popover';
import { EllipsisVertical, Settings2 } from 'lucide-react';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { SegmentedToggle } from '@/components/ui/segmented-toggle';
import type { ActionMenuItem } from '@/components/ui/dropdown-menu';
import { Switch } from '@/components/ui/switch';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import styles from '../feeds/feeds.module.css';
import shared from './engage-toolbar.module.css';
import { DashPageAction, DashPageMenu, DashPageSlot } from '../dash-app-shell';
import { MOBILE_QUERY } from '@/components/ui/modal';

export interface ToolbarSortOption { value: string; label: string }
const subscribePhone = (notify: () => void) => {
  const query = window.matchMedia(MOBILE_QUERY);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const readPhone = () => window.matchMedia(MOBILE_QUERY).matches;

export interface EngageToolbarProps {
  filterContent: ReactNode;
  filterClassName?: string;
  activeFilterCount: number;
  count: ReactNode;
  hideReplied?: boolean;
  onHideReplied?: (hide: boolean) => void;
  showHideReplied?: boolean;
  sort?: string;
  onSort?: (sort: string) => void;
  /** The sort choices; the default is Top / Latest (labels.top, labels.latest). */
  sortOptions?: readonly ToolbarSortOption[];
  menuItems?: readonly ActionMenuItem[];
  labels: { toolbar: string; filters: string; filterTitle: string; badge: string; hideReplied?: string; sort?: string; top?: string; latest?: string; menu?: string };
  beforeFilters?: ReactNode;
  afterToolbar?: ReactNode;
  filterOpen?: boolean;
  onFilterOpenChange?: (open: boolean) => void;
  filterDataAttribute?: 'data-feed-filters' | 'data-mentions-filters';
  /** Opens the surface's own filter sheet; the Filters button is then a plain button, not a popover trigger. */
  onFilterClick?: () => void;
  kind?: string;
}

/**
 * Shared toolbar standard. START (left): the Filters button; secondary filters live in its popover.
 * END (right): count, Hide replied, sort, then the ⋯ menu last. Phone: Hide replied moves into the Filters popover,
 * sort becomes a compact select, the ⋯ menu stays last. One rule here, not per page.
 */
export function EngageToolbar({ filterContent, filterClassName, activeFilterCount, count, hideReplied = false, onHideReplied, showHideReplied = true, sort, onSort, sortOptions, menuItems, labels, beforeFilters, afterToolbar, filterOpen, onFilterOpenChange, filterDataAttribute, onFilterClick, kind }: EngageToolbarProps) {
  const [open, setOpen] = useState(false);
  const phone = useSyncExternalStore(subscribePhone, readPhone, () => false);
  const options: readonly ToolbarSortOption[] = sortOptions ?? (labels.top && labels.latest ? [{ value: 'top', label: labels.top }, { value: 'latest', label: labels.latest }] : []);
  const hideToggle = showHideReplied && onHideReplied && labels.hideReplied ? { label: labels.hideReplied, onChange: onHideReplied } : null;
  return <section className={`${styles.toolbar} ${!beforeFilters ? shared.compact : ''}`} aria-label={labels.toolbar} data-kind={kind} data-feed-toolbar={kind ? '' : undefined} data-engage-toolbar>
    <div className={styles.toolbarNav}>
      <div className={styles.toolbarCompact}>
        {beforeFilters}
        {onFilterClick ? <Button type="button" variant="filter" badge={activeFilterCount > 0 ? activeFilterCount : null} aria-label={labels.filters} onClick={onFilterClick}>
          <Settings2 size={16} aria-hidden="true" />
        </Button> : null}
        {onFilterClick ? null : <Popover.Root open={filterOpen ?? open} onOpenChange={onFilterOpenChange ?? setOpen}>
          <Popover.Trigger render={<Button variant="filter" aria-label={labels.filters} />}>
            <Settings2 size={16} aria-hidden="true" />{activeFilterCount > 0 ? <span className="btn-filter-badge" role="img" aria-label={labels.badge}>{activeFilterCount}</span> : null}
          </Popover.Trigger>
          <Popover.Portal><Popover.Positioner align="start" sideOffset={8} collisionPadding={12} className={styles.headerPositioner}>
            <Popover.Popup className={`${styles.headerPopover} ${styles.filters} ${shared.filterPopup} ${filterClassName ?? ''}`} aria-label={labels.filterTitle} {...(filterDataAttribute ? { [filterDataAttribute]: '' } : {})}>
              {phone && hideToggle ? <Switch checked={hideReplied} label={hideToggle.label} onChange={hideToggle.onChange} /> : null}
              {filterContent}
            </Popover.Popup>
          </Popover.Positioner></Popover.Portal>
        </Popover.Root>}
      </div>
      <DashPageSlot name="toolbarEnd"><div className={styles.toolbarControls}>
        {count !== null ? <DashPageAction><span className={styles.count}>{count}</span></DashPageAction> : null}
        {!phone && hideToggle ? <DashPageAction overflow><Switch checked={hideReplied} label={hideToggle.label} onChange={hideToggle.onChange} /></DashPageAction> : null}
        {sort !== undefined && onSort && labels.sort && options.length > 0 ? <DashPageAction>{phone
          ? <select className={shared.sortSelect} aria-label={labels.sort} value={sort} onChange={(event) => onSort(event.currentTarget.value)}>
            {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          : <SegmentedToggle variant="accent" ariaLabel={labels.sort} value={sort} onChange={onSort} options={options} />}</DashPageAction> : null}
        {menuItems?.length ? <DashPageMenu items={menuItems} trigger={<Button type="button" variant="filter" aria-label={labels.menu}><EllipsisVertical size={16} aria-hidden="true" /></Button>} /> : null}
      </div></DashPageSlot>
    </div>
    {afterToolbar}
  </section>;
}

 
export function EngageToolbarCountSkeleton() {
  return <Skeleton className={shared.countSkeleton} />;
}
