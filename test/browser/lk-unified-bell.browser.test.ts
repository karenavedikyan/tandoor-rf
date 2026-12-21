import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createApp } from "../../src/server";

const SCREENSHOT_DIR = process.env.TANDOOR_BROWSER_SCREENSHOT_DIR ?? "/opt/cursor/artifacts";
const USER_ID = "11111111-1111-4111-8111-111111111111";

function startServer(): http.Server {
  const app = createApp();
  return http.createServer(app).listen(0, "127.0.0.1");
}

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
          user: { id: USER_ID, email: "mgr@test.local", fullName: "Mgr", role: "manager", status: "active" },
          preview: { active: false },
        }),
      });
      return;
    }
    if (url.pathname === "/api/notifications" || url.pathname === "/api/notifications/") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(emptyFeed()) });
      return;
    }
    if (url.pathname === "/api/access/notifications") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: [],
          total: 0,
          unread: 0,
          page: 1,
          pageSize: 30,
          serverNow: new Date().toISOString(),
          reviewPendingCount: 0,
          reviewPendingAssignmentId: null,
          nextScopeChangeAt: null,
          scopeRevision: null,
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
}

describe("lk unified bell browser", { concurrency: false }, () => {
  let server: http.Server;
  let baseUrl: string;
  let browser: Browser;

  before(async () => {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    server = startServer();
    await new Promise<void>((r) => server.once("listening", r));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
    browser = await chromium.launch();
  });

  after(async () => {
    await browser?.close();
    await new Promise<void>((r) => server.close(() => r()));
  });

  for (const theme of ["light", "dark"] as const) {
    it(`opens panel (${theme})`, async () => {
      const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
      await mockEmployee(page);
      await page.addInitScript((t) => {
        document.documentElement.dataset.theme = t;
      }, theme);
      await page.goto(baseUrl + "/clients-shell-stub.html");
      await page.addScriptTag({ url: baseUrl + "/clients-shell.js" });
      await page.addScriptTag({ url: baseUrl + "/lk-bell.js?v=1" });
      await page.addScriptTag({ url: baseUrl + "/assignment-notifications.js?v=unified-bell1" });
      await page.evaluate(() => {
        document.body.innerHTML = '<div id="assignment-notifications-mount"></div>';
        window.TandoorRf = {
          apiRequest: (path: string) =>
            fetch(path, { credentials: "same-origin" }).then(async (response) => ({
              response,
              data: await response.json(),
            })),
          extractErrorMessage: () => "err",
        };
        window.ClientsShell = { getPreviewState: () => ({ active: false }) };
        window.mountLkBell(document.getElementById("assignment-notifications-mount"));
      });
      await page.locator(".lk-bell-btn").click();
      await page.waitForSelector(".lk-bell-panel");
      const shot = path.join(SCREENSHOT_DIR, `lk-bell-empty-375-${theme}.png`);
      await page.screenshot({ path: shot, fullPage: false });
      await page.keyboard.press("Escape");
      await page.close();
      assert.ok(fs.existsSync(shot));
    });
  }
});