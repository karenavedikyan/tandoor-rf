import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

const ARTIFACTS = "/opt/cursor/artifacts";

describe("agent chat screen (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let adminCookie = "";

  before(async () => {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-agent-chat",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: "ork-agent-api-key-32-chars-minimum-xx",
        KB_AGENT_API_KEY: "kb-agent-api-key-32-chars-minimum-xx",
      },
    });
    await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ac-browser-admin@test.local",
      password: fx.password,
      fullName: "Админ Чат",
      role: "admin",
    });
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ac-browser-admin@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    adminCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function withPage(theme: "light" | "dark", width: number, fn: (page: import("playwright").Page) => Promise<void>) {
    const context = await fx.browser.newContext({
      viewport: { width, height: 900 },
      colorScheme: theme,
    });
    await context.addCookies([
      { name: adminCookie.split("=")[0]!, value: adminCookie.split("=")[1]!, url: fx.baseUrl },
    ]);
    const page = await context.newPage();
    try {
      await fn(page);
    } finally {
      await context.close();
    }
  }

  it("renders messenger shell for admin at 1366 and 375", async () => {
    for (const theme of ["light", "dark"] as const) {
      await withPage(theme, 1366, async (page) => {
        await page.goto(`${fx.baseUrl}/admin/agent-chat`, { waitUntil: "load", timeout: 60_000 });
        await page.waitForSelector("[data-testid=ac-root]:not(.clients-hidden)", { timeout: 20_000 });
        await page.waitForSelector(".ac-shell", { timeout: 10_000 });
        await page.waitForSelector(".ac-row", { timeout: 10_000 });
        const shot = path.join(ARTIFACTS, `agent-chat-1366-${theme}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        assert.ok(fs.statSync(shot).size > 10_000);
      });
      await withPage(theme, 375, async (page) => {
        await page.goto(`${fx.baseUrl}/admin/agent-chat`, { waitUntil: "load", timeout: 60_000 });
        await page.waitForSelector(".ac-shell.is-list", { timeout: 20_000 });
        const shot = path.join(ARTIFACTS, `agent-chat-375-${theme}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        assert.ok(fs.statSync(shot).size > 8_000);
      });
    }
  });

  it("opens add-agent modal from list", async () => {
    await withPage("light", 1366, async (page) => {
      await page.goto(`${fx.baseUrl}/admin/agent-chat`, { waitUntil: "load", timeout: 60_000 });
      await page.click("[data-ac-add]");
      await page.waitForSelector(".ac-win", { timeout: 5000 });
      await page.fill("#ac-name", "");
      await page.click('.ac-win button[type="submit"]');
      await page.waitForSelector(".ac-err", { timeout: 3000 });
      const err = await page.locator(".ac-err").innerText();
      assert.match(err, /имя агента/i);
    });
  });
});