/**
 * The one collision padding for every overlay (tooltip, popover, menu): the least gap, in px, between an overlay and the
 * viewport edge. Collision-aware positioners move an overlay back inside this gap when its anchor sits near an edge, so no
 * overlay leaves the screen. Without a collision the position is unchanged.
 */
export const OVERLAY_EDGE_PADDING = 8;
