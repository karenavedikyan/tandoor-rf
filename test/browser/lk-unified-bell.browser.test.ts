import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createApp } from "../../src/server";
import {
  assertCabinetTheme,
  assertDarkPanelBackground,
  contrastRatio,
  parseRgb,
  primeCabinetTheme,
} from "./helpers/cabinet-theme";

const SCREENSHOT_DIR = process.env.TANDOOR_BROWSER_SCREENSHOT_DIR ?? "/opt/cursor/artifacts/lk-unified-bell";

function emptyFeed() {
  return {
    serverNow: new Date().toISOString(),
    counts: { act: 0, fresh: 0 },
    act: [],
    fresh: [],
    earlier: [],
    freshTotal: 0,
    earlierTotal: 0,
  };
}

async function mockEmployee(page: Page): Promise<void> {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          user: {
            id: "11111111-1111-4111-8111-111111111111",
            email: "mgr@test.local",
            fullName: "Mgr",
            role: "manager",
            status: "active",
          },
          preview: { active: false },
        }),
      });
      return;
    }
    if (url.pathname === "/api/notifications" || url.pathname === "/api/notifications/") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(emptyFeed()) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
}

async function mountBell(page: Page, baseUrl: string): Promise<void> {
  await page.addInitScript(() => {
    window.TandoorRf = {
      apiRequest: function (path) {
        return fetch(path, { credentials: "same-origin" }).then(function (response) {
          return response.json().then(function (data) {
            return { response: response, data: data };
          });
        });
      },
      extractErrorMessage: function () {
        return "err";
      },
    };
    window.ClientsShell = {
      getPreviewState: function () {
        return { active: false };
      },
    };
  });
  await page.goto(`${baseUrl}/ork.html`);
  await page.waitForSelector("#assignment-notifications-mount");
  await page.addStyleTag({ url: `${baseUrl}/lk-bell.css` });
  await page.addScriptTag({ url: `${baseUrl}/lk-bell.js` });
  await page.waitForFunction("typeof window.mountLkBell === 'function'");
  await page.evaluate("window.mountLkBell(document.getElementById('assignment-notifications-mount'))");
}

describe("lk unified bell browser", { concurrency: false }, () => {
  let server: http.Server;
  let baseUrl: string;
  let browser: Browser;

  before(async () => {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    server = http.createServer(createApp());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
    browser = await chromium.launch({ headless: true, channel: "chromium" });
  });

  after(async () => {
    await browser?.close();
    await new Promise<void>((r) => server.close(() => r()));
  });

  for (const theme of ["light", "dark"] as const) {
    it(`opens empty panel (${theme})`, async () => {
      const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
      await mockEmployee(page);
      await primeCabinetTheme(page, theme);
      await mountBell(page, baseUrl);
      await assertCabinetTheme(page, theme);
      assert.equal(await page.locator("#lk-bell-btn").count(), 1);
      await page.locator(".lk-bell-btn").click();
      await page.waitForSelector(".lk-bell-panel");
      const panel = page.locator(".lk-bell-panel");
      const panelBg = await panel.evaluate((el) => getComputedStyle(el).backgroundColor);
      if (theme === "dark") {
        assertDarkPanelBackground(panelBg);
        const emptyCss = await page.getByText("Новых уведомлений нет.", { exact: true }).evaluate((el) => getComputedStyle(el).color);
        const textRatio = contrastRatio(parseRgb(emptyCss), parseRgb(panelBg));
        assert.ok(textRatio >= 4.5, `empty text contrast ${textRatio}`);
      }
      const shot = path.join(SCREENSHOT_DIR, `lk-bell-empty-375-${theme}.png`);
      await panel.screenshot({ path: shot });
      await page.keyboard.press("Escape");
      await page.close();
      assert.ok(fs.existsSync(shot));
    });
  }
});