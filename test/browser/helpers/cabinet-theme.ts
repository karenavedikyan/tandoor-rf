import assert from "node:assert/strict";
import type { Page } from "playwright";

/** Same key as `public/brand/theme-init.js` and `clients-shell.js`. */
export const CABINET_THEME_STORAGE_KEY = "tandoor-rf-theme";

/** Run before navigation so `theme-init.js` on ork/tan-tracker pages picks up the theme. */
export async function primeCabinetTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  await page.addInitScript(({ t, key }: { t: "light" | "dark"; key: string }) => {
    try {
      localStorage.setItem(key, t);
    } catch (_err) {
      /* private mode */
    }
    document.documentElement.setAttribute("data-theme", t);
    document.documentElement.style.colorScheme = t;
  }, { t: theme, key: CABINET_THEME_STORAGE_KEY });
}

export async function assertCabinetTheme(page: Page, theme: "light" | "dark"): Promise<void> {
  assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
  const stored = await page.evaluate((key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }, CABINET_THEME_STORAGE_KEY);
  assert.equal(stored, theme);
}

export function relativeLuminance(rgb: { r: number; g: number; b: number }): number {
  const f = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(rgb.r) + 0.7152 * f(rgb.g) + 0.0722 * f(rgb.b);
}

export function parseRgb(css: string): { r: number; g: number; b: number } {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(css);
  assert.ok(m, `rgb parse: ${css}`);
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
}

export function contrastRatio(fg: { r: number; g: number; b: number }, bg: { r: number; g: number; b: number }): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function assertDarkPanelBackground(panelBgCss: string): void {
  const lum = relativeLuminance(parseRgb(panelBgCss));
  assert.ok(lum < 0.22, `dark theme: panel background too light (luminance ${lum.toFixed(3)}, ${panelBgCss})`);
}