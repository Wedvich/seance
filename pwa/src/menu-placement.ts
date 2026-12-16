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

export interface ViewportRect {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

/** An element's own 2D transform, as `DOMMatrix` reads it, with its origin in px from the border box's top-left. */
export interface OwnTransform {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
  readonly originX: number;
  readonly originY: number;
}

/**
 * The viewport rect an anchor has at rest, its own transform undone. A press-scaled opener (`.tile:active`'s
 * scale(0.98), still easing back when its click mounts the panel) would otherwise place the panel a few px in, and
 * the next re-place, on any render up to the close, snaps it out. Inverts scale and translate only; a rotated or
 * skewed box is returned as measured.
 */
export function restingRect(
  rect: { readonly top: number; readonly left: number; readonly width: number; readonly height: number },
  transform: OwnTransform,
): ViewportRect {
  const { a, b, c, d, e, f, originX, originY } = transform;
  if (b !== 0 || c !== 0 || a <= 0 || d <= 0) return boxAt(rect.left, rect.top, rect.width, rect.height);
  return boxAt(rect.left - e - originX * (1 - a), rect.top - f - originY * (1 - d), rect.width / a, rect.height / d);
}

function boxAt(left: number, top: number, width: number, height: number): ViewportRect {
  return { top, bottom: top + height, left, right: left + width, width, height };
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
