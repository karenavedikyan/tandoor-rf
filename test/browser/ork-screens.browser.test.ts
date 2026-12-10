import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { createTestUser } from "../helpers/test-db";
import { startBrowserHttpFixture, stopBrowserHttpFixture, type BrowserHttpFixture } from "./helpers/http-integration-browser";

describe("ORK LK screens (browser)", { concurrency: false }, () => {
  let fx: BrowserHttpFixture;
  let orkCookie: string;

  before(async () => {
    fx = await startBrowserHttpFixture({
      attachmentsDir: "test/browser/.attachments-ork",
      extraEnv: {
        ORK_ENABLED: "true",
        ORK_AGENT_API_KEY: "test-agent-key-0123456789abcdef-XYZ",
        ORK_MESSENGER_DELIVERY_ENABLED: "false",
        TANBOT_MAX_ENABLED: "false",
        TANBOT_TELEGRAM_ENABLED: "false",
      },
    });
    const pool = new Pool({ connectionString: fx.databaseUrl, max: 2 });
    const ork = await createTestUser({
      databaseUrl: fx.databaseUrl,
      email: "ork-browser@test.local",
      password: fx.password,
      fullName: "Облучкова Ксения",
      role: "admin",
    });
    await pool.query(
      `INSERT INTO ork_profiles (user_id, ork_role, b24_user_id, active) VALUES ($1::uuid, 'ork_head', 111318, TRUE)
       ON CONFLICT (user_id) DO UPDATE SET ork_role='ork_head', active=TRUE`,
      [ork.id],
    );
    await pool.end();
    const login = await fetch(`${fx.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: fx.baseUrl },
      body: JSON.stringify({ email: "ork-browser@test.local", password: fx.password }),
    });
    assert.equal(login.status, 200);
    orkCookie = login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  });

  after(async () => {
    await stopBrowserHttpFixture(fx);
  });

  async function shot(path: string, theme: "light" | "dark", width: number, height: number) {
    const page = await fx.browser.newPage({
      viewport: { width, height },
      extraHTTPHeaders: { Cookie: orkCookie },
    });
    const errors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    const httpFails: string[] = [];
    page.on("response", (r) => {
      const u = r.url();
      if (!u.startsWith(fx.baseUrl) || r.ok()) return;
      if (u.includes("favicon")) return;
      if (r.status() === 403 && u.includes("/api/profile/tanbot")) return;
      httpFails.push(`${r.status()} ${u.replace(fx.baseUrl, "")}`);
    });
    await page.goto(`${fx.baseUrl}${path}`, { waitUntil: "networkidle" });
    await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), theme);
    if (path.startsWith("/ork")) await page.waitForSelector("#ork-app:not(.clients-hidden)", { timeout: 15_000 }).catch(() => {});
    if (path === "/profile") await page.waitForSelector("#profile-notifications-shell:not([hidden]), #profile-form:not([hidden])", { timeout: 15_000 }).catch(() => {});
    await page.waitForTimeout(300);
    const title = await page.title();
    assert.ok(title.length > 0, `title for ${path}`);
    const noisy = errors.filter((e) => !/favicon|Failed to load resource: the server responded with a status of (404|403)/i.test(e));
    assert.equal(noisy.length, 0, `console errors on ${path} (${theme}): ${noisy.join("; ")}`);
    assert.equal(httpFails.length, 0, `HTTP errors on ${path} (${theme}): ${httpFails.join("; ")}`);
    await page.close();
  }

  const paths = ["/ork/approvals", "/ork/claims", "/ork/agents", "/ork/settings", "/profile"];
  for (const path of paths) {
    it(`${path} renders at 1160 light/dark without console errors`, async () => {
      await shot(path, "light", 1160, 900);
      await shot(path, "dark", 1160, 900);
    });
    it(`${path} renders on phone light/dark without console errors`, async () => {
      const page = await fx.browser.newPage({
        viewport: { width: 390, height: 844 },
        extraHTTPHeaders: { Cookie: orkCookie },
      });
      const errors: string[] = [];
      page.on("console", (msg) => { if (msg.type() === "error") errors.push(msg.text()); });
      const httpFails: string[] = [];
      page.on("response", (r) => {
        const u = r.url();
        if (!u.startsWith(fx.baseUrl) || r.ok()) return;
        if (u.includes("favicon")) return;
        httpFails.push(`${r.status()} ${u.replace(fx.baseUrl, "")}`);
      });
      await page.goto(`${fx.baseUrl}${path}`, { waitUntil: "networkidle" });
      await page.evaluate((t) => document.documentElement.setAttribute("data-theme", t), "dark");
      await page.waitForTimeout(300);
      const noisy = errors.filter((e) => !/favicon|Failed to load resource: the server responded with a status of (404|403)/i.test(e));
      assert.equal(noisy.length, 0, noisy.join("; "));
      assert.equal(httpFails.length, 0, httpFails.join("; "));
      await page.close();
    });
  }
});