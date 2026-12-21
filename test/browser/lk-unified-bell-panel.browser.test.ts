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

const evidence =
  process.env.TANDOOR_BROWSER_SCREENSHOT_DIR ?? path.join("/opt/cursor/artifacts", "lk-unified-bell");

function buildRichFeed() {
  const fresh = Array.from({ length: 8 }, (_, i) => ({
    id: `assignment:lk:22222222-2222-4222-8222-2222222222${i}`,
    source: "assignment",
    kind: "assignment",
    title: `Новое уведомление ${i + 1}`,
    subtitle: `Назначение №abcd${i} · Ассистент`,
    at: new Date(Date.now() - i * 60_000).toISOString(),
    href: `/access?assignment=33333333-3333-4333-8333-3333333333${i}`,
    state: "new",
    done: false,
  }));
  const earlier = Array.from({ length: 6 }, (_, i) => ({
    id: `ork:done:11111111-1111-4111-8111-1111111111${i}`,
    source: "ork",
    kind: "approval",
    title: `Сделано ранее ${i + 1}`,
    subtitle: `Рекламация №${100 + i}`,
    at: new Date(Date.now() - i * 3600_000).toISOString(),
    href: `/ork/claims/11111111-1111-4111-8111-111111111111`,
    state: "earlier",
    done: true,
  }));
  return {
    serverNow: new Date().toISOString(),
    counts: { act: 2, fresh: fresh.length },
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
      {
        id: "tan_tracker:act:TT-DEMO-1",
        source: "tan_tracker",
        kind: "transfer",
        title: "Ожидает вашего получения",
        subtitle: "Тан-трекер · «Демо»",
        at: new Date().toISOString(),
        href: "/tan-tracker#?tt_screen=detail&tt_id=TT-DEMO-1",
        state: "act",
        done: false,
      },
    ],
    fresh,
    earlier,
    freshTotal: fresh.length,
    earlierTotal: earlier.length,
  };
}

async function mockApi(page: Page, feed: ReturnType<typeof buildRichFeed>, empty = false): Promise<void> {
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
    if (url.pathname === "/api/notifications/read") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
      return;
    }
    if (url.pathname === "/api/notifications" && url.searchParams.get("summary") === "1") {
      const counts = empty ? { act: 0, fresh: 0 } : feed.counts;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ serverNow: feed.serverNow, counts }),
      });
      return;
    }
    if (url.pathname === "/api/notifications" || url.pathname === "/api/notifications/") {
      const body = empty
        ? { serverNow: feed.serverNow, counts: { act: 0, fresh: 0 }, act: [], fresh: [], earlier: [], freshTotal: 0, earlierTotal: 0 }
        : feed;
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
}

async function mountBell(page: Page, baseUrl: string, pagePath = "/ork.html"): Promise<void> {
  await page.addInitScript(() => {
    window.TandoorRf = {
      apiRequest: function (path, opts) {
        return fetch(path, {
          credentials: "same-origin",
          method: (opts && opts.method) || "GET",
          headers: { "Content-Type": "application/json" },
          body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
        }).then(function (response) {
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
  await page.goto(`${baseUrl}${pagePath}`);
  await page.waitForSelector("#assignment-notifications-mount");
  await page.addStyleTag({ url: `${baseUrl}/ork.css` });
  await page.addStyleTag({ url: `${baseUrl}/lk-bell.css` });
  await page.addScriptTag({ url: `${baseUrl}/lk-bell.js` });
  await page.waitForFunction("typeof window.mountLkBell === 'function'");
  await page.evaluate("window.mountLkBell(document.getElementById('assignment-notifications-mount'))");
}

describe("lk unified bell panel screenshots (local)", { concurrency: false }, () => {
  let browser: Browser;
  let server: http.Server;
  let baseUrl: string;
  const richFeed = buildRichFeed();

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
      it(`panel three groups ${width}px ${theme}`, async () => {
        const page = await browser.newPage({
          viewport: { width, height: theme === "dark" ? 920 : 880 },
        });
        await mockApi(page, richFeed);
        await primeCabinetTheme(page, theme);
        await mountBell(page, baseUrl);
        await assertCabinetTheme(page, theme);
        assert.equal(await page.locator("#lk-bell-btn").count(), 1);
        await page.locator(".lk-bell-btn").click();
        await page.locator(".lk-bell-group__title--act").waitFor();
        await page.getByRole("button", { name: /Показать ещё/ }).first().click();
        await page.getByRole("button", { name: "Прочитано", exact: true }).click();
        const panel = page.locator(".lk-bell-panel");
        const shot = path.join(evidence, `lk-bell-panel-${width}-${theme}.png`);
        await panel.screenshot({ path: shot });
        assert.ok(fs.existsSync(shot));
        const accentCss = await page.locator(".lk-bell-group__title--act").evaluate((el) => getComputedStyle(el).color);
        const panelBg = await panel.evaluate((el) => getComputedStyle(el).backgroundColor);
        const panelBgRgb = parseRgb(panelBg);
        if (theme === "dark") {
          assertDarkPanelBackground(panelBg);
        }
        const accentRatio = contrastRatio(parseRgb(accentCss), panelBgRgb);
        assert.ok(accentRatio >= 4.5, `accent contrast ${accentRatio} accent=${accentCss} bg=${panelBg}`);
        const titleCss = await page.locator(".lk-bell-row__title").first().evaluate((el) => getComputedStyle(el).color);
        const textRatio = contrastRatio(parseRgb(titleCss), panelBgRgb);
        assert.ok(textRatio >= 4.5, `text contrast ${textRatio} text=${titleCss} bg=${panelBg}`);
        assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
        await page.keyboard.press("Escape");
        await page.waitForFunction(
          () => document.querySelector(".lk-bell-btn")?.getAttribute("aria-expanded") === "false",
        );
        assert.equal(
          await page.evaluate(() => document.activeElement?.id === "lk-bell-btn"),
          true,
        );
        await page.close();
      });
    }
  }

  for (const theme of ["light", "dark"] as const) {
    it(`empty panel 375px ${theme}`, async () => {
      const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
      await mockApi(page, richFeed, true);
      await primeCabinetTheme(page, theme);
      await mountBell(page, baseUrl);
      await assertCabinetTheme(page, theme);
      await page.locator(".lk-bell-btn").click();
      await page.getByText("Новых уведомлений нет.", { exact: true }).waitFor();
      const panel = page.locator(".lk-bell-panel");
      const panelBg = await panel.evaluate((el) => getComputedStyle(el).backgroundColor);
      if (theme === "dark") {
        assertDarkPanelBackground(panelBg);
        const emptyCss = await page.getByText("Новых уведомлений нет.", { exact: true }).evaluate((el) => getComputedStyle(el).color);
        const textRatio = contrastRatio(parseRgb(emptyCss), parseRgb(panelBg));
        assert.ok(textRatio >= 4.5, `empty text contrast ${textRatio}`);
      }
      await panel.screenshot({ path: path.join(evidence, `lk-bell-empty-375-${theme}.png`) });
      await page.close();
    });
  }

  it("tan-tracker page has a single bell control", async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
    await mockApi(page, richFeed);
    await mountBell(page, baseUrl, "/tan-tracker.html");
    assert.equal(await page.locator("#lk-bell-btn").count(), 1);
    await page.close();
  });
});