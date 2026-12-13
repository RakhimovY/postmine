'use client';

import * as React from 'react';
import { Popover as BasePopover } from '@base-ui/react/popover';
import styles from './popover.module.css';
import aiStyles from './ai-popover.module.css';
import { OVERLAY_EDGE_PADDING } from './overlay-edge';
import { useModalScope } from './modal';



type PositionerProps = React.ComponentProps<typeof BasePopover.Positioner>;
type PortalContainer = React.ComponentProps<typeof BasePopover.Portal>['container'];
type PopupProps = React.ComponentProps<typeof BasePopover.Popup>;

export type PopoverLayer = 'default' | 'workspace' | 'sidebar';
 
export type PopoverSurface = 'card' | 'ai-generate' | 'ai-menu';

export interface PopoverPanelProps extends Omit<PopupProps, 'className'> {
  anchor?: PositionerProps['anchor'];
  side?: PositionerProps['side'];
  align?: PositionerProps['align'];
  sideOffset?: PositionerProps['sideOffset'];
  collisionPadding?: PositionerProps['collisionPadding'];
  sticky?: PositionerProps['sticky'];
  layer?: PopoverLayer;
  /** Portal target. Omitted: the popup portals to `document.body` (the default for every caller). The extension passes its isolated shadow layer. */
  container?: PortalContainer;
  /** Card width: `compact` (credit balance, 240px on phone) or `wide` (duration picker, 340px). Ignored by the AI surfaces. */
  width?: 'compact' | 'wide';
  /** Default `card`. The AI surfaces take their size and look from the shared AI popup module. */
  surface?: PopoverSurface;
  /** Hit testing: the Positioner and Popup take pointer events inside a click-through layer (default: none, the dashboard). */
  receivesPointer?: boolean;
  /** Placement only (margin, position); the card itself is the shared surface. */
  className?: string;
}

function Panel({ layer = 'default', width, surface = 'card', receivesPointer = false, anchor, side, align, sideOffset, collisionPadding = OVERLAY_EDGE_PADDING, sticky, className, container, ...popup }: PopoverPanelProps) {
  const chrome = surface === 'card'
    ? [styles.surface, width ? styles[width] : null]
    : [aiStyles.aiPopover, surface === 'ai-generate' ? aiStyles.generate : aiStyles.menu];
  const inModal = useModalScope();
  const positioner = [layer === 'sidebar' ? styles.sidebar : layer === 'workspace' ? styles.workspace : null,
    inModal ? styles.modal : null, receivesPointer ? styles.receivesPointer : null].filter(Boolean).join(' ');
  const popupClass = [...chrome, className, receivesPointer ? styles.receivesPointer : null].filter(Boolean).join(' ');
  return <BasePopover.Portal container={container}>
    <BasePopover.Positioner anchor={anchor} side={side} align={align} sideOffset={sideOffset} collisionPadding={collisionPadding} sticky={sticky} className={positioner || undefined}>
      <BasePopover.Popup {...popup} className={popupClass} />
    </BasePopover.Positioner>
  </BasePopover.Portal>;
}

export const Popover = { Root: BasePopover.Root, Trigger: BasePopover.Trigger, Panel };
