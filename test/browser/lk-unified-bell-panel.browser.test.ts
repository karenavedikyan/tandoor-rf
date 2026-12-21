import assert from "node:assert/strict";
import http from "node:http";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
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
      subtitle: "Рекламация №100 · Клиент длинного названия для проверки обрезки подстроки в одну строку",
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

describe("lk unified bell panel screenshots (local)", { concurrency: false }, () => {
  let browser: Browser;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    await mkdir(evidence, { recursive: true });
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
      it(`captures panel at ${width}px ${theme}`, async () => {
        const page = await browser.newPage({ viewport: { width, height: theme === "dark" ? 900 : 860 } });
        await page.route("**/api/**", async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname === "/api/auth/me") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                user: { id: "11111111-1111-4111-8111-111111111111", role: "manager", fullName: "Bell QA" },
                preview: { active: false },
              }),
            });
            return;
          }
          if (url.pathname === "/api/notifications" && !url.searchParams.has("summary")) {
            await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(feed) });
            return;
          }
          if (url.pathname === "/api/notifications") {
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({ serverNow: feed.serverNow, counts: feed.counts }),
            });
            return;
          }
          await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
        });
        await page.goto(baseUrl + "/ork.html");
        await page.evaluate((t) => {
          document.documentElement.setAttribute("data-theme", t);
        }, theme);
        await page.addScriptTag({ url: baseUrl + "/lk-bell.js" });
        await page.evaluate(() => {
          const host = document.createElement("div");
          document.body.append(host);
          window.mountLkBell(host);
        });
        await page.locator("#lk-bell-btn").click();
        await page.locator(".lk-bell-group__title--act").waitFor();
        const panel = page.locator(".lk-bell-panel");
        await panel.screenshot({
          path: path.join(evidence, `lk-bell-panel-${width}-${theme}.png`),
        });
        const accentColor = await page.locator(".lk-bell-group__title--act").evaluate((el) =>
          getComputedStyle(el).color,
        );
        assert.notEqual(accentColor, "rgb(149, 201, 59)");
        await page.close();
      });
    }
  }
});