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

  it("keeps focus in input and modal through background refresh at 375px", async () => {
    await withPage("light", 375, async (page) => {
      await page.goto(`${fx.baseUrl}/admin/agent-chat?acTestHooks=1`, { waitUntil: "load", timeout: 60_000 });
      await page.waitForSelector("[data-ac-sel]", { timeout: 20_000 });
      await page.click('[data-ac-sel^="dm:"]');
      await page.waitForSelector("#ac-in", { timeout: 10_000 });
      await page.click("#ac-in");
      await page.keyboard.type("тест фокуса");
      await page.evaluate(async () => {
        const hooks = (window as unknown as { __agentChatTestHooks?: { refreshBackground: () => Promise<void> } })
          .__agentChatTestHooks;
        if (!hooks) throw new Error("missing __agentChatTestHooks");
        await hooks.refreshBackground();
      });
      const ta = await page.evaluate(() => {
        const el = document.activeElement as HTMLTextAreaElement | null;
        return el && el.id === "ac-in"
          ? { id: el.id, value: el.value, start: el.selectionStart, end: el.selectionEnd }
          : null;
      });
      assert.ok(ta);
      assert.match(ta.value, /тест фокуса/);
      assert.equal(ta.start, ta.end);
      assert.ok(ta.start >= 4);

      await page.click('[data-ac-back="1"]');
      await page.waitForSelector(".ac-shell.is-list");
      await page.click("[data-ac-gnew]");
      await page.waitForSelector("#ac-gname");
      await page.click("#ac-gname");
      await page.keyboard.type("Группа X");
      await page.evaluate(async () => {
        const hooks = (window as Window & { __agentChatTestHooks?: { refreshBackground: () => Promise<void> } })
          .__agentChatTestHooks;
        await hooks!.refreshBackground();
      });
      const gname = await page.evaluate(() => {
        const el = document.activeElement as HTMLInputElement | null;
        return el && el.id === "ac-gname" ? { id: el.id, value: el.value } : null;
      });
      assert.ok(gname);
      assert.match(gname.value, /Группа X/);
    });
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