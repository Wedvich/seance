/**
 * Runtime half of the theme. The inline boot script in index.html has already
 * resolved and applied one before first paint; this only handles changes.
 */

import { THEME_COLOR, underScrim } from "./theme-color.ts";

export const THEME_PREFS = ["system", "dark", "light"] as const;

export type ThemePref = (typeof THEME_PREFS)[number];

const STORAGE_KEY = "seance:theme";

let dims = 0;

const darkMedia = (): MediaQueryList => window.matchMedia("(prefers-color-scheme: dark)");

function isThemePref(value: string | null): value is ThemePref {
  return value !== null && (THEME_PREFS as readonly string[]).includes(value);
}

export function readPref(): ThemePref {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return isThemePref(stored) ? stored : "system";
  } catch {
    return "system";
  }
}

export function applyPref(pref: ThemePref): void {
  const resolved = pref === "system" ? (darkMedia().matches ? "dark" : "light") : pref;
  const root = document.documentElement;
  root.dataset["themePref"] = pref;
  root.dataset["theme"] = resolved;
  root.style.colorScheme = resolved;
  paintSystemBars();
}

function paintSystemBars(): void {
  const resolved = document.documentElement.dataset["theme"] === "dark" ? "dark" : "light";
  const color = dims > 0 ? underScrim(THEME_COLOR[resolved]) : THEME_COLOR[resolved];
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
}

/**
 * Dims the system bars, painted from theme-color outside the page, while a scrim dims the page. Left lit, they
 * frame the dimmed page in its undimmed header colour, which reads as the page shrinking. Counted, so overlapping
 * scrims release in any order; returns the release.
 */
export function dimSystemBars(): () => void {
  dims += 1;
  paintSystemBars();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    dims -= 1;
    paintSystemBars();
  };
}

export function setPref(pref: ThemePref): void {
  try {
    localStorage.setItem(STORAGE_KEY, pref);
  } catch {
    // Storage may be blocked; the attributes on <html> still hold for this session.
  }
  applyPref(pref);
}

/** Live OS changes only matter while the pref is `system`, but the listener stays attached. */
export function watchSystemTheme(): () => void {
  const media = darkMedia();
  const onChange = (): void => {
    if (readPref() === "system") applyPref("system");
  };
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}
