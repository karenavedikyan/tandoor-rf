import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { createApp } from "../../src/server";

const evidence =
  process.env.TANDOOR_BROWSER_SCREENSHOT_DIR ?? path.join("/opt/cursor/artifacts", "lk-unified-bell");

const feed = {
  serverNow: new Date().toISOString(),
  counts: { act: 1, fresh: 1 },
  act: [
    {
      id: "ork:act:11111111-1111-4111-8111-111111111111:approval:1",
      source: "ork",
      kind: "approval",
      title: "Согласовать: сумма",
      subtitle:
        "Рекламация №100 · Клиент с очень длинным названием для проверки обрезки подстроки в одну строку",
      at: new Date().toISOString(),
      href: "/ork/claims/11111111-1111-4111-8111-111111111111",
      state: "act",
      done: false,
    },
  ],
  fresh: [
    {
      id: "assignment:lk:22222222-2222-4222-8222-222222222222",
      source: "assignment",
      kind: "assignment",
      title: "Заявка на согласовании у РОА",
      subtitle: "Назначение №abcd1234 · Ассистент",
      at: new Date().toISOString(),
      href: "/access?assignment=33333333-3333-4333-8333-333333333333",
      state: "new",
      done: false,
    },
  ],
  earlier: [],
  freshTotal: 1,
  earlierTotal: 0,
};

async function mockApi(page: Page): Promise<void> {
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/auth/me") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          user: {
            id: "11111111-1111-4111-8111-111111111111",
            role: "manager",
            fullName: "Bell QA",
            status: "active",
          },
          preview: { active: false },
        }),
      });
      return;
    }
    if (url.pathname === "/api/notifications" && url.searchParams.get("summary") === "1") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ serverNow: feed.serverNow, counts: feed.counts }),
      });
      return;
    }
    if (url.pathname === "/api/notifications" || url.pathname === "/api/notifications/") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(feed) });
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
  await page.goto(
    `${baseUrl}/ork.html`,
  );
  await page.waitForSelector("#assignment-notifications-mount");
  await page.addStyleTag({ url: `${baseUrl}/lk-bell.css` });
  await page.addScriptTag({ url: `${baseUrl}/lk-bell.js` });
  await page.waitForFunction("typeof window.mountLkBell === 'function'");
  await page.evaluate("window.mountLkBell(document.getElementById('assignment-notifications-mount'))");
}

describe("lk unified bell panel screenshots (local)", { concurrency: false }, () => {
  let browser: Browser;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    fs.mkdirSync(evidence, { recursive: true });
    browser = await chromium.launch({ headless: true, channel: "chromium" });
    server = http.createServer(createApp());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  });

  after(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  });

  for (const width of [375, 1366]) {
    for (const theme of ["light", "dark"] as const) {
      it(`panel ${width}px ${theme}`, async () => {
        const page = await browser.newPage({
          viewport: { width, height: theme === "dark" ? 900 : 860 },
        });
        await mockApi(page);
        await page.addInitScript((t) => {
          document.documentElement.setAttribute("data-theme", t);
        }, theme);
        await mountBell(page, baseUrl);
        assert.equal(await page.locator("#lk-bell-btn").count(), 1);
        await page.locator(".lk-bell-btn").click();
        await page.locator(".lk-bell-group__title--act").waitFor();
        const panel = page.locator(".lk-bell-panel");
        const shot = path.join(evidence, `lk-bell-panel-${width}-${theme}.png`);
        await panel.screenshot({ path: shot });
        assert.ok(fs.existsSync(shot));
        const accent = await page.locator(".lk-bell-group__title--act").evaluate((el) => getComputedStyle(el).color);
        assert.notEqual(accent, "rgb(149, 201, 59)");
        const overflow = await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
        assert.ok(overflow);
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => document.querySelector(".lk-bell-btn")?.getAttribute("aria-expanded") === "false");
        await page.close();
      });
    }
  }
});