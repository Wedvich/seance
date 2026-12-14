export type MenuDirection = "down" | "up";

/** Gap between a menu and its anchor, px. */
export const MENU_OFFSET = 6;

export interface MenuPlacement {
  /** px from the viewport's top; null when pinned by `bottom`. */
  readonly top: number | null;
  /** px from the viewport's bottom; null when pinned by `top`. */
  readonly bottom: number | null;
  /** px from the viewport's right: the menu's right edge meets the anchor's. */
  readonly right: number;
}

/**
 * Where a fixed-position menu sits against its anchor's viewport rect. Pinned
 * on the anchor's side (`bottom` when opening up) so the menu's own height,
 * unknown before it lays out, never enters the sum.
 */
export function menuPlacement(
  direction: MenuDirection,
  anchor: { readonly top: number; readonly bottom: number; readonly right: number },
  viewport: { readonly width: number; readonly height: number },
): MenuPlacement {
  const right = viewport.width - anchor.right;
  if (direction === "up") return { top: null, bottom: viewport.height - anchor.top + MENU_OFFSET, right };
  return { top: anchor.bottom + MENU_OFFSET, bottom: null, right };
}

/**
 * Height the panel may take on `direction`'s side, the room `menuDirection` weighs.
 * A panel taller than both sides is capped to it and gives up the block it can
 * spare (`.menu-preview`) rather than run past the viewport, where it cannot be
 * scrolled to: a scroll closes the menu.
 */
export function menuRoom(
  direction: MenuDirection,
  anchor: { readonly top: number; readonly bottom: number },
  viewport: { readonly height: number },
): number {
  const room = direction === "up" ? anchor.top - MENU_OFFSET : viewport.height - anchor.bottom - MENU_OFFSET;
  return Math.max(0, room);
}

/**
 * The side a menu opens on. An `up` request is kept as is; a `down` one flips
 * up when the panel overruns the viewport below the anchor and fits above, or
 * when neither side fits and above has more room.
 */
export function menuDirection(
  requested: MenuDirection,
  anchor: { readonly top: number; readonly bottom: number },
  viewport: { readonly height: number },
  panelHeight: number,
): MenuDirection {
  if (requested === "up") return "up";
  const below = viewport.height - anchor.bottom - MENU_OFFSET;
  if (panelHeight <= below) return "down";
  const above = anchor.top - MENU_OFFSET;
  if (panelHeight <= above) return "up";
  return above > below ? "up" : "down";
}

/** Gap kept between an anchored panel and the viewport's edge, px. */
export const VIEWPORT_MARGIN = 8;

/**
 * px from the viewport's left for a panel that opens under (or over) its anchor, left edges aligned: a dropdown under
 * its field. A panel wider than the room right of the anchor slides left to stay on screen, never past the left margin.
 */
export function anchoredLeft(anchorLeft: number, panelWidth: number, viewportWidth: number): number {
  return Math.max(VIEWPORT_MARGIN, Math.min(anchorLeft, viewportWidth - panelWidth - VIEWPORT_MARGIN));
}
