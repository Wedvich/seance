/** The system bars' colours, kept apart from theme.ts's DOM so tests can hold them to tokens.css. */

/** Matches `sur`, so the status bar continues the header rather than cutting it off. */
export const THEME_COLOR = { dark: "#1c1a22", light: "#ffffff" } as const;

/** `--scrim`'s alpha over black (tokens.css). */
export const SCRIM_ALPHA = 0.45;

/** `hex` (#rrggbb) as it shows under the scrim. */
export function underScrim(hex: string): string {
  const channels = [1, 3, 5].map((at) => Math.round(Number.parseInt(hex.slice(at, at + 2), 16) * (1 - SCRIM_ALPHA)));
  return `#${channels.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}
